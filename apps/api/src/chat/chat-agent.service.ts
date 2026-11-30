import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Priority, TicketSource, TicketStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AiAdapterService } from '../ai/ai-adapter.service';
import {
  AgentMessage,
  AgentToolCall,
  KBRef,
  KBSearchHit,
  Source,
} from '../ai/ai.types';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/auth.types';
import { DevicesService } from '../devices/devices.service';
import { PrismaService } from '../prisma/prisma.service';
import { TicketsService } from '../tickets/tickets.service';

/** Hard caps per user message so a confused model can't loop or hammer the database. */
export const MAX_TOOL_CALLS = 6;
export const MAX_ROUNDS = 5;

const CATEGORY_NAMES = [
  'Hardware', 'Software', 'Network', 'Access & Accounts', 'Email & Communication', 'Other',
];
const PRIORITIES: string[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const TICKET_ID_RE = /\bINC-\d{4}-\d{6}\b/g;

/** Write tools only ever STAGE an action; it executes after the user confirms. */
export const WRITE_TOOLS = ['create_ticket', 'request_device'] as const;

export type PendingActionType = (typeof WRITE_TOOLS)[number];

export interface PendingAction {
  id: string;
  type: PendingActionType;
  args: Record<string, string>;
  createdAt: string;
}

export interface AgentTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AgentResult {
  reply: string;
  sources: Source[];
  kbArticles: KBRef[];
  pendingAction: PendingAction | null;
  toolCalls: number;
}

/** Thrown when the AI service can't take a turn at all, so the caller can use the classic chat path. */
export class AgentUnavailableError extends Error {}

type ToolResult = Record<string, unknown>;

@Injectable()
export class ChatAgentService {
  private readonly logger = new Logger(ChatAgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiAdapterService,
    private readonly tickets: TicketsService,
    private readonly devices: DevicesService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  /** CHAT_AGENT_ENABLED=false switches back to the classic regex-driven chat. */
  get enabled(): boolean {
    return this.config.get<string>('CHAT_AGENT_ENABLED', 'true').toLowerCase() !== 'false';
  }

  // ── Agent loop ────────────────────────────────────────────────────────────

  async run(
    sessionId: string,
    history: AgentTurn[],
    message: string,
    actor: AuthenticatedUser,
  ): Promise<AgentResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true },
    });
    const transcript: AgentMessage[] = [
      ...history.map(h => ({ role: h.role, content: h.content })),
      { role: 'user', content: message },
    ];

    const refs = new Map<string, KBSearchHit>();   // "KB1" → article, for citations
    const seenTicketIds = new Set<string>();       // IDs that came from the database
    const kbSeen = new Map<string, KBRef>();
    let pending: PendingAction | null = null;
    let calls = 0;
    let reply = '';

    for (let round = 0; round <= MAX_ROUNDS; round++) {
      const allowTools = calls < MAX_TOOL_CALLS && round < MAX_ROUNDS;
      let step;
      try {
        step = await this.ai.agentStep({
          session_id: sessionId,
          messages: transcript,
          user: { name: user?.name ?? null, roles: actor.roles },
          allow_tools: allowTools,
        });
      } catch (err) {
        if (round === 0) throw new AgentUnavailableError((err as Error).message);
        this.logger.warn(`Agent step failed mid-run: ${(err as Error).message}`);
        reply = "I ran into a problem while looking that up. Please try again, or ask me to raise a ticket.";
        break;
      }

      if (step.type === 'final' || !allowTools || step.tool_calls.length === 0) {
        reply = step.reply;
        break;
      }

      transcript.push({ role: 'assistant', content: step.reply ?? '', tool_calls: step.tool_calls });
      for (const call of step.tool_calls) {
        let result: ToolResult;
        if (calls >= MAX_TOOL_CALLS) {
          result = { error: 'Tool-call limit reached for this message. Answer with what you have.' };
        } else {
          calls++;
          result = await this.executeTool(call, sessionId, actor, {
            refs,
            seenTicketIds,
            kbSeen,
            stage: action => { pending = action; },
          });
        }
        transcript.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }

    reply = this.sanitiseTicketIds(reply, seenTicketIds);
    const { text, sources } = this.applyCitations(reply, refs);
    const pa = pending as PendingAction | null;
    const finalReply =
      text.trim() ||
      (pa
        ? 'I\'ve prepared this for you. Please review it below and confirm.'
        : "Sorry, I couldn't come up with an answer. Would you like me to raise a ticket?");

    return {
      reply: finalReply,
      sources,
      kbArticles: [...kbSeen.values()],
      pendingAction: pa,
      toolCalls: calls,
    };
  }

  // ── Tool execution (always as the logged-in user) ─────────────────────────

  private async executeTool(
    call: AgentToolCall,
    sessionId: string,
    actor: AuthenticatedUser,
    ctx: {
      refs: Map<string, KBSearchHit>;
      seenTicketIds: Set<string>;
      kbSeen: Map<string, KBRef>;
      stage: (a: PendingAction) => void;
    },
  ): Promise<ToolResult> {
    let result: ToolResult;
    try {
      switch (call.name) {
        case 'search_kb':
          result = await this.toolSearchKb(String(call.args.query ?? ''), ctx);
          break;
        case 'get_my_tickets':
          result = await this.toolGetMyTickets(call.args, actor, ctx.seenTicketIds);
          break;
        case 'check_ticket_status':
          result = await this.toolCheckTicket(String(call.args.ticket_id ?? ''), actor, ctx.seenTicketIds);
          break;
        case 'create_ticket':
          result = this.toolStageCreateTicket(call.args, ctx.stage);
          break;
        case 'request_device':
          result = this.toolStageRequestDevice(call.args, ctx.stage);
          break;
        default:
          result = { error: `Unknown tool ${call.name}` };
      }
    } catch (err) {
      this.logger.warn(`Tool ${call.name} failed: ${(err as Error).message}`);
      result = { error: (err as Error).message || 'Tool failed' };
    }

    // Audit every tool call (arguments are the model's, results only summarised).
    try {
      await this.audit.log({
        actorId: actor.id,
        entity: 'ChatAgent',
        entityId: sessionId,
        action: 'TOOL_CALL',
        after: { tool: call.name, args: call.args, ok: !('error' in result) },
      });
    } catch (err) {
      this.logger.error(`Failed to audit tool call: ${(err as Error).message}`);
    }
    return result;
  }

  private async toolSearchKb(
    query: string,
    ctx: { refs: Map<string, KBSearchHit>; kbSeen: Map<string, KBRef> },
  ): Promise<ToolResult> {
    if (!query.trim()) return { error: 'query is required' };
    const res = await this.ai.searchKb(query, 3);
    if (res.results.length === 0) {
      return { results: [], note: 'No relevant knowledge-base article found. Do not guess company-specific steps.' };
    }
    const out = res.results.map(hit => {
      // Reuse the ref if this article was already returned earlier in the turn.
      let ref = [...ctx.refs.entries()].find(([, h]) => h.id === hit.id)?.[0];
      if (!ref) {
        ref = `KB${ctx.refs.size + 1}`;
        ctx.refs.set(ref, hit);
      }
      ctx.kbSeen.set(hit.id, { id: hit.id, title: hit.title, category: hit.category, score: hit.score });
      return { ref, title: hit.title, category: hit.category, relevance: hit.score, excerpt: hit.excerpt };
    });
    return { results: out };
  }

  private async toolGetMyTickets(
    args: Record<string, unknown>,
    actor: AuthenticatedUser,
    seen: Set<string>,
  ): Promise<ToolResult> {
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10);
    const status = Object.values(TicketStatus).includes(args.status as TicketStatus)
      ? (args.status as TicketStatus)
      : undefined;
    const res = await this.tickets.findAll({ raisedByMe: true, status, page: 1, limit }, actor);
    const rows = res.data.map(t => {
      seen.add(t.id);
      return { id: t.id, subject: t.subject, status: t.status, priority: t.priority, created: t.createdAt };
    });
    return { total: res.total, tickets: rows };
  }

  private async toolCheckTicket(
    ticketId: string,
    actor: AuthenticatedUser,
    seen: Set<string>,
  ): Promise<ToolResult> {
    const id = ticketId.trim().toUpperCase();
    if (!/^INC-\d{4}-\d{6}$/.test(id)) return { error: 'ticket_id must look like INC-2026-000042' };
    // findOne enforces the same visibility rules as the ticket pages (NotFound if not visible).
    const t = await this.tickets.findOne(id, actor);
    seen.add(t.id);
    return {
      id: t.id,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      assignee: t.assignee?.name ?? null,
      category: t.category?.name ?? null,
      created: t.createdAt,
      updated: t.updatedAt,
      latest_public_comments: t.comments
        .filter(c => !c.isInternal)
        .slice(-3)
        .map(c => ({ by: c.author?.name ?? 'Unknown', at: c.createdAt, text: c.body.slice(0, 300) })),
    };
  }

  private toolStageCreateTicket(args: Record<string, unknown>, stage: (a: PendingAction) => void): ToolResult {
    const subject = String(args.subject ?? '').trim().slice(0, 200);
    const description = String(args.description ?? '').trim();
    if (!subject || !description) return { error: 'subject and description are required' };
    const category = CATEGORY_NAMES.includes(String(args.category)) ? String(args.category) : 'Other';
    const priority = PRIORITIES.includes(String(args.priority)) ? String(args.priority) : 'MEDIUM';
    stage({
      id: randomUUID(),
      type: 'create_ticket',
      args: { subject, description, category, priority },
      createdAt: new Date().toISOString(),
    });
    return {
      status: 'awaiting_user_confirmation',
      note: 'The ticket has NOT been created. The user sees a confirm button. Tell them to review and confirm; do not state a ticket number.',
    };
  }

  private toolStageRequestDevice(args: Record<string, unknown>, stage: (a: PendingAction) => void): ToolResult {
    const deviceType = String(args.device_type ?? '').trim().slice(0, 100);
    const justification = String(args.justification ?? '').trim().slice(0, 1000);
    if (!deviceType) return { error: 'device_type is required' };
    if (justification.length < 10) return { error: 'justification must be at least 10 characters; ask the user for the business reason' };
    stage({
      id: randomUUID(),
      type: 'request_device',
      args: { device_type: deviceType, justification },
      createdAt: new Date().toISOString(),
    });
    return {
      status: 'awaiting_user_confirmation',
      note: 'The request has NOT been submitted. The user sees a confirm button.',
    };
  }

  // ── Confirmed writes (called by ChatService after the user presses Confirm) ──

  async executePending(
    action: PendingAction,
    sessionId: string,
    sessionHasTicket: boolean,
    actor: AuthenticatedUser,
  ): Promise<{ ticketId?: string; deviceRequestId?: string }> {
    if (action.type === 'create_ticket') {
      const a = action.args;
      const category =
        (await this.prisma.category.findFirst({
          where: { name: { contains: a.category, mode: 'insensitive' }, active: true },
        })) ?? (await this.prisma.category.findFirst({ where: { active: true } }));
      if (!category) throw new Error('No active ticket categories are configured');

      const ticket = await this.tickets.create(
        {
          subject: a.subject,
          description: a.description,
          priority: (PRIORITIES.includes(a.priority) ? a.priority : 'MEDIUM') as Priority,
          source: TicketSource.CHAT,
          categoryId: category.id,
        },
        actor,
      );
      if (!sessionHasTicket) {
        await this.prisma.chatSession.update({ where: { id: sessionId }, data: { ticketId: ticket.id } });
      }
      await this.auditConfirmed(actor, sessionId, action, { ticketId: ticket.id });
      return { ticketId: ticket.id };
    }

    const request = await this.devices.createRequest(
      { deviceType: action.args.device_type, justification: action.args.justification },
      actor,
    );
    await this.auditConfirmed(actor, sessionId, action, { deviceRequestId: request.id });
    return { deviceRequestId: request.id };
  }

  async auditConfirmed(
    actor: AuthenticatedUser,
    sessionId: string,
    action: PendingAction,
    result: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.log({
      actorId: actor.id,
      entity: 'ChatAgent',
      entityId: sessionId,
      action: 'ACTION_CONFIRMED',
      after: { actionId: action.id, type: action.type, args: action.args, ...result },
    });
  }

  // ── Output guards ─────────────────────────────────────────────────────────

  /** Remove ticket IDs the model wrote that no tool returned (the API is the source of truth). */
  sanitiseTicketIds(reply: string, known: Set<string>): string {
    return reply.replace(TICKET_ID_RE, id => (known.has(id) ? id : '[ticket number removed]'));
  }

  /** Keep only [KBn] markers that map to a returned article and append a Sources footer. */
  applyCitations(reply: string, refs: Map<string, KBSearchHit>): { text: string; sources: Source[] } {
    const cited: string[] = [];
    for (const m of reply.matchAll(/\[(KB\d+)\]/g)) {
      if (refs.has(m[1]) && !cited.includes(m[1])) cited.push(m[1]);
    }
    let text = reply.replace(/\s?\[(KB\d+)\]/g, (full, ref: string) => (refs.has(ref) ? full : ''));
    const sources: Source[] = cited.map(ref => ({ ref, id: refs.get(ref)!.id, title: refs.get(ref)!.title }));
    if (sources.length) {
      text = `${text.trimEnd()}\n\nSources:\n${sources.map(s => `[${s.ref}] ${s.title}`).join('\n')}`;
    }
    return { text, sources };
  }
}
