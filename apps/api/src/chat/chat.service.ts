import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ChatRole, Prisma, Priority, TicketSource } from '@prisma/client';
import { AiAdapterService } from '../ai/ai-adapter.service';
import { AuthenticatedUser } from '../auth/auth.types';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { TicketsService } from '../tickets/tickets.service';
import { AgentUnavailableError, ChatAgentService, PendingAction } from './chat-agent.service';
import { SendMessageDto } from './dto/send-message.dto';

// Regex to detect confirmation words in the user message
const CONFIRMATION_RE =
  /\b(yes|yeah|yep|ya|ok|okay|sure|please|create|created|go ahead|do it|proceed|confirm|sounds good|submit)\b/i;

// The user explicitly wants a ticket raised (any phrasing): "raise a ticket",
// "create/open/log/file a ticket", "have you created the ticket", etc.
const WANTS_TICKET_RE =
  /\b(raise|create|created|creating|open|log|logged|make|file|submit|register|new)\b[\s\S]{0,20}\bticket\b|\bticket\b[\s\S]{0,20}\b(please|now|created|create|raise|raised|open)\b/i;

// Regex to detect that the previous AI message was offering to create a ticket
const DRAFT_OFFERED_RE = /\bticket\b/i;

// Public base URL used in the ticket-creation confirmation link (matches CORS/main.ts default)
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiAdapterService,
    private readonly ticketsService: TicketsService,
    private readonly agent: ChatAgentService,
    private readonly audit: AuditService,
  ) {}

  // ── Create session ────────────────────────────────────────────────────────

  async createSession(actor: AuthenticatedUser) {
    return this.prisma.chatSession.create({
      data: { userId: actor.id },
      select: { id: true, createdAt: true, userId: true, ticketId: true },
    });
  }

  // ── Get messages ──────────────────────────────────────────────────────────

  async getMessages(sessionId: string, actor: AuthenticatedUser) {
    const session = await this.assertSession(sessionId, actor);
    void session; // just for the ownership check
    return this.prisma.chatMessage.findMany({
      where:   { sessionId },
      orderBy: { createdAt: 'asc' },
      select:  { id: true, role: true, content: true, createdAt: true },
    });
  }

  // ── Send message ──────────────────────────────────────────────────────────

  async sendMessage(sessionId: string, dto: SendMessageDto, actor: AuthenticatedUser) {
    const session = await this.assertSession(sessionId, actor);

    // 1. Load history BEFORE saving new message (so AI receives prior turns only)
    const priorMessages = await this.prisma.chatMessage.findMany({
      where:   { sessionId },
      orderBy: { createdAt: 'asc' },
      select:  { role: true, content: true },
    });

    // 2. Save the user's message
    await this.prisma.chatMessage.create({
      data: { sessionId, role: ChatRole.USER, content: dto.content },
    });

    // A new message supersedes any proposal still waiting for confirmation.
    const dropped = await this.discardPending(sessionId, actor, 'superseded');

    // 3a. Tool-calling agent (default). Falls back to the classic path if the AI service
    //     is down or has no LLM key, so the chat keeps working either way.
    if (this.agent.enabled) {
      try {
        const result = await this.agent.run(
          sessionId,
          priorMessages.map(m => ({
            role: m.role === ChatRole.USER ? ('user' as const) : ('assistant' as const),
            content: m.content,
          })),
          dto.content,
          actor,
        );
        if (result.pendingAction) {
          await this.prisma.chatSession.update({
            where: { id: sessionId },
            data: { pendingAction: result.pendingAction as unknown as Prisma.InputJsonValue },
          });
        }
        const assistantMsg = await this.saveAssistant(sessionId, result.reply);
        return {
          message: assistantMsg,
          deflected: false,
          ticketId: null as string | null,
          kbArticles: result.kbArticles,
          sources: result.sources,
          pendingAction: result.pendingAction ? this.publicAction(result.pendingAction) : null,
          cancelledAction: dropped,
        };
      } catch (err) {
        if (!(err instanceof AgentUnavailableError)) throw err;
        this.logger.warn(`Agent unavailable (${err.message}) — using classic chat path`);
      }
    }

    // 3b. Classic path (CHAT_AGENT_ENABLED=false, or agent unavailable)
    const legacy = await this.sendLegacy(session, sessionId, dto, priorMessages, actor);
    return { ...legacy, sources: [], pendingAction: null, cancelledAction: dropped };
  }

  // ── Confirm / cancel an action proposed by the agent ──────────────────────

  async resolveAction(
    sessionId: string,
    actionId: string,
    approve: boolean,
    actor: AuthenticatedUser,
  ) {
    const session = await this.assertSession(sessionId, actor);
    const action = await this.loadPending(sessionId);
    if (!action || action.id !== actionId) {
      throw new NotFoundException('That action is no longer pending');
    }

    // Claim it atomically so a double-click can't create two tickets.
    const claimed = await this.prisma.chatSession.updateMany({
      where: { id: sessionId, pendingAction: { path: ['id'], equals: actionId } },
      data: { pendingAction: Prisma.DbNull },
    });
    if (claimed.count !== 1) throw new NotFoundException('That action is no longer pending');

    if (!approve) {
      await this.audit.log({
        actorId: actor.id, entity: 'ChatAgent', entityId: sessionId, action: 'ACTION_CANCELLED',
        after: { actionId, type: action.type },
      });
      const msg = await this.saveAssistant(sessionId, 'No problem, I haven\'t created anything. Let me know if you need anything else.');
      return { message: msg, ticketId: null, deviceRequestId: null };
    }

    try {
      const out = await this.agent.executePending(action, sessionId, session.ticketId !== null, actor);
      // The confirmation text is built here from the real IDs, never from model output.
      const text = out.ticketId
        ? `✓ Ticket ${out.ticketId} has been created. You can track it here: ${FRONTEND_URL}/tickets/${out.ticketId}`
        : `✓ Your device request has been submitted for approval (reference ${out.deviceRequestId}). You can follow it under My Devices.`;
      const msg = await this.saveAssistant(sessionId, text);
      return { message: msg, ticketId: out.ticketId ?? null, deviceRequestId: out.deviceRequestId ?? null };
    } catch (err) {
      this.logger.error(`Confirmed action failed: ${(err as Error).message}`);
      await this.audit.log({
        actorId: actor.id, entity: 'ChatAgent', entityId: sessionId, action: 'ACTION_FAILED',
        after: { actionId, type: action.type, error: (err as Error).message },
      });
      const msg = await this.saveAssistant(sessionId, "Sorry, I couldn't complete that. Nothing was created, so please try again or use the form in the portal.");
      return { message: msg, ticketId: null, deviceRequestId: null };
    }
  }

  // ── Classic regex-driven path (kept behind CHAT_AGENT_ENABLED=false) ──────

  private async sendLegacy(
    session: { id: string; userId: string; ticketId: string | null },
    sessionId: string,
    dto: SendMessageDto,
    priorMessages: { role: ChatRole; content: string }[],
    actor: AuthenticatedUser,
  ) {
    // 3. Call AI service with history + current message
    const aiHistory = priorMessages.map(m => ({
      role:    m.role === ChatRole.USER ? 'user' as const : 'assistant' as const,
      content: m.content,
    }));

    const aiResponse = await this.ai.chat({
      session_id: sessionId,
      message:    dto.content,
      history:    aiHistory,
    });

    // 4. Decide whether to create a ticket BEFORE persisting the assistant reply, so the
    //    confirmation can carry the REAL ticket id instead of the LLM's reply text.
    let ticketId: string | null = null;

    const alreadyHasTicket = session.ticketId !== null;
    if (!alreadyHasTicket && aiResponse.ticket_draft) {
      // Look at the whole conversation from the user's side — did they ask to raise a
      // ticket at any point, or confirm the assistant's offer? Matching a single exact
      // confirmation phrase was too brittle (e.g. "have you created it" was missed).
      const allUserText = [
        ...priorMessages.filter(m => m.role === ChatRole.USER).map(m => m.content),
        dto.content,
      ].join('  ');
      const askedForTicket = WANTS_TICKET_RE.test(allUserText);

      const lastAiMsg = [...priorMessages].reverse().find(m => m.role === ChatRole.ASSISTANT);
      const aiOfferedTicket = lastAiMsg ? DRAFT_OFFERED_RE.test(lastAiMsg.content) : false;
      const userConfirmed   = CONFIRMATION_RE.test(dto.content);

      if (askedForTicket || (aiOfferedTicket && userConfirmed)) {
        ticketId = await this.createTicketFromDraft(
          aiResponse.ticket_draft,
          sessionId,
          actor,
        );
      }
    }

    // 5. Persist the assistant reply. When a ticket was actually created, the confirmation
    //    is built deterministically from the REAL DB id (ticket.id) — never the LLM's reply,
    //    which can hallucinate a fake id (e.g. "ZL-2026-..."). Otherwise show the AI reply.
    const replyContent = ticketId
      ? `✓ Ticket ${ticketId} has been created. You can track it here: ${FRONTEND_URL}/tickets/${ticketId}`
      : (alreadyHasTicket && (WANTS_TICKET_RE.test(dto.content) || CONFIRMATION_RE.test(dto.content)))
        // The user is asking about the ticket again — a ticket already exists for this chat.
        ? `✓ Ticket ${session.ticketId} has already been created for this chat. You can track it here: ${FRONTEND_URL}/tickets/${session.ticketId}`
        : aiResponse.reply;

    const assistantMsg = await this.prisma.chatMessage.create({
      data: { sessionId, role: ChatRole.ASSISTANT, content: replyContent },
      select: { id: true, role: true, content: true, createdAt: true },
    });

    return {
      message:    assistantMsg,
      deflected:  aiResponse.deflected,
      ticketId,
      kbArticles: aiResponse.kb_articles,
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private async saveAssistant(sessionId: string, content: string) {
    return this.prisma.chatMessage.create({
      data: { sessionId, role: ChatRole.ASSISTANT, content },
      select: { id: true, role: true, content: true, createdAt: true },
    });
  }

  private async loadPending(sessionId: string): Promise<PendingAction | null> {
    const row = await this.prisma.chatSession.findUnique({
      where: { id: sessionId },
      select: { pendingAction: true },
    });
    return (row?.pendingAction as unknown as PendingAction | null) ?? null;
  }

  /** What the browser sees of a pending action (enough to render a confirm card). */
  private publicAction(a: PendingAction) {
    return { id: a.id, type: a.type, details: a.args };
  }

  private async discardPending(sessionId: string, actor: AuthenticatedUser, reason: string): Promise<string | null> {
    const pending = await this.loadPending(sessionId);
    if (!pending) return null;
    await this.prisma.chatSession.update({ where: { id: sessionId }, data: { pendingAction: Prisma.DbNull } });
    await this.audit.log({
      actorId: actor.id, entity: 'ChatAgent', entityId: sessionId, action: 'ACTION_CANCELLED',
      after: { actionId: pending.id, type: pending.type, reason },
    });
    return pending.id;
  }

  private async assertSession(sessionId: string, actor: AuthenticatedUser) {
    const session = await this.prisma.chatSession.findUnique({
      where:  { id: sessionId },
      select: { id: true, userId: true, ticketId: true },
    });
    if (!session) throw new NotFoundException('Chat session not found');
    if (session.userId !== actor.id) throw new ForbiddenException();
    return session;
  }

  private async createTicketFromDraft(
    draft: { subject: string; description: string; priority: string; category: string },
    sessionId: string,
    actor: AuthenticatedUser,
  ): Promise<string | null> {
    try {
      // Best-effort category lookup by name
      const category =
        (await this.prisma.category.findFirst({
          where: { name: { contains: draft.category, mode: 'insensitive' }, active: true },
        })) ??
        (await this.prisma.category.findFirst({ where: { active: true } }));

      if (!category) {
        this.logger.error('No active categories found — cannot create ticket from chat');
        return null;
      }

      const VALID_PRIORITIES: string[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
      const priority = VALID_PRIORITIES.includes(draft.priority)
        ? (draft.priority as Priority)
        : Priority.MEDIUM;

      const ticket = await this.ticketsService.create(
        {
          subject:     draft.subject.slice(0, 200),
          description: draft.description,
          priority,
          source:      TicketSource.CHAT,
          categoryId:  category.id,
        },
        actor,
      );

      // Link the session to the newly created ticket
      await this.prisma.chatSession.update({
        where: { id: sessionId },
        data:  { ticketId: ticket.id },
      });

      return ticket.id;
    } catch (err) {
      this.logger.error(`Failed to create ticket from chat draft: ${err}`);
      return null;
    }
  }
}
