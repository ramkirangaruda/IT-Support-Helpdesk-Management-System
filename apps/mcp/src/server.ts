import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiClient, ApiError, type FetchLike } from './api-client.js';
import { auditCall, type Phase } from './audit.js';
import { checkConfirmToken, issueConfirmToken } from './confirm.js';

export interface ServerContext {
  apiUrl: string;
  /** The logged-in user's JWT. Never logged. */
  token: string;
  transport: 'stdio' | 'http';
  fetchImpl?: FetchLike;
}

const TICKET_ID = z.string().regex(/^INC-\d{4}-\d{6}$/i, 'Ticket IDs look like INC-2026-000042');
const CATEGORIES = ['Hardware', 'Software', 'Network', 'Access & Accounts', 'Email & Communication', 'Other'] as const;
const PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
const STATUSES = ['NEW', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD', 'ESCALATED', 'RESOLVED', 'CLOSED', 'REOPENED', 'CANCELLED'] as const;

type Result = { content: { type: 'text'; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const ok = (text: string, data?: Record<string, unknown>): Result => ({ content: [{ type: 'text', text }], ...(data ? { structuredContent: data } : {}) });
const fail = (text: string): Result => ({ content: [{ type: 'text', text }], isError: true });

export function createServer(ctx: ServerContext): McpServer {
  const api = new ApiClient(ctx.apiUrl, ctx.token, ctx.fetchImpl);
  const server = new McpServer({ name: 'ticketzilla', version: '1.0.0' });

  /** Runs a tool body, converts API errors into tool errors and audits the call. */
  async function run(tool: string, args: Record<string, unknown>, phaseOf: (r: Result) => Phase, body: () => Promise<Result>): Promise<Result> {
    let result: Result;
    try {
      result = await body();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : `Unexpected error: ${(err as Error).message}`;
      result = fail(message);
    }
    await auditCall(api, ctx.transport, tool, phaseOf(result), !result.isError, args, result.isError ? result.content[0].text : undefined);
    return result;
  }

  // ── Read-only tools ───────────────────────────────────────────────────────

  server.registerTool('search_kb', {
    title: 'Search knowledge base',
    description: 'Semantic search of the published IT knowledge base. Returns only articles above a relevance threshold; an empty result means there is no documented answer.',
    inputSchema: { query: z.string().min(2).max(500), limit: z.number().int().min(1).max(10).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, args => run('search_kb', args, () => 'read', async () => {
    const res = await api.post<{ results: { id: string; title: string; category: string; score: number; excerpt: string }[] }>(
      '/ai/kb-search', { query: args.query, k: args.limit ?? 3 });
    if (!res.results.length) return ok('No relevant knowledge-base article found.', { results: [] });
    const text = res.results.map((r, i) => `[${i + 1}] ${r.title} (${r.category || 'General'}, relevance ${r.score})\n${r.excerpt}`).join('\n\n');
    return ok(text, { results: res.results });
  }));

  server.registerTool('get_ticket', {
    title: 'Get a ticket',
    description: 'Get one ticket you are allowed to see: status, priority, assignee and the latest public comments.',
    inputSchema: { ticket_id: TICKET_ID },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, args => run('get_ticket', args, () => 'read', async () => {
    const t = await api.get<any>(`/tickets/${encodeURIComponent(args.ticket_id.toUpperCase())}`);
    const comments = (t.comments ?? []).filter((c: any) => !c.isInternal).slice(-5)
      .map((c: any) => ({ by: c.author?.name ?? 'Unknown', at: c.createdAt, text: String(c.body).slice(0, 500) }));
    const data = {
      id: t.id, subject: t.subject, description: t.description, status: t.status, priority: t.priority,
      category: t.category?.name ?? null, requester: t.requester?.name ?? null, assignee: t.assignee?.name ?? null,
      created: t.createdAt, updated: t.updatedAt, latest_public_comments: comments,
    };
    return ok(`${t.id}: ${t.subject}\nStatus: ${t.status} | Priority: ${t.priority} | Assignee: ${data.assignee ?? 'unassigned'}\n\n${t.description}`
      + (comments.length ? `\n\nLatest comments:\n${comments.map((c: any) => `- ${c.by}: ${c.text}`).join('\n')}` : ''), data);
  }));

  server.registerTool('list_my_tickets', {
    title: 'List my tickets',
    description: 'List tickets raised by the signed-in user, newest first.',
    inputSchema: { status: z.enum(STATUSES).optional(), limit: z.number().int().min(1).max(25).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, args => run('list_my_tickets', args, () => 'read', async () => {
    const res = await api.get<{ data: any[]; total: number }>('/tickets', { raisedByMe: true, status: args.status, limit: args.limit ?? 10, page: 1 });
    const tickets = res.data.map(t => ({ id: t.id, subject: t.subject, status: t.status, priority: t.priority, created: t.createdAt }));
    return ok(tickets.length ? tickets.map(t => `${t.id} [${t.status}/${t.priority}] ${t.subject}`).join('\n') + `\n(${tickets.length} of ${res.total})` : 'You have no matching tickets.',
      { total: res.total, tickets });
  }));

  // ── Write tools (two-step confirmation) ───────────────────────────────────

  server.registerTool('create_ticket', {
    title: 'Create a ticket (needs confirmation)',
    description: 'Create a support ticket for the signed-in user. Two steps: call WITHOUT confirm_token to get a preview and a token, show the preview to the user, and only after they explicitly agree call again with the same arguments plus confirm_token. Nothing is created in the first step.',
    inputSchema: {
      subject: z.string().min(3).max(200),
      description: z.string().min(5).max(5000),
      category: z.enum(CATEGORIES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      confirm_token: z.string().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, args => {
    const { confirm_token, ...payload } = args;
    const norm = { subject: payload.subject.trim(), description: payload.description.trim(), category: payload.category ?? 'Other', priority: payload.priority ?? 'MEDIUM' };
    let phase: Phase = 'preview';
    return run('create_ticket', args, () => phase, async () => {
      if (!confirm_token) {
        const token = issueConfirmToken(ctx.token, 'create_ticket', norm);
        return ok(`PREVIEW (nothing created yet)\nSubject: ${norm.subject}\nCategory: ${norm.category}\nPriority: ${norm.priority}\nDescription: ${norm.description}\n\nAsk the user to confirm. If they agree, call create_ticket again with the same arguments and confirm_token="${token}".`,
          { preview: norm, confirm_token: token, expires_in_seconds: 300 });
      }
      const check = checkConfirmToken(ctx.token, 'create_ticket', norm, confirm_token);
      if (!check.ok) return fail(check.reason);
      phase = 'confirmed';
      const cats = await api.get<{ id: string; name: string }[]>('/categories');
      const cat = cats.find(c => c.name.toLowerCase() === norm.category.toLowerCase()) ?? cats.find(c => c.name === 'Other') ?? cats[0];
      if (!cat) return fail('No ticket categories are configured.');
      const t = await api.post<{ id: string }>('/tickets', { subject: norm.subject, description: norm.description, priority: norm.priority, source: 'CHAT', categoryId: cat.id });
      return ok(`Ticket ${t.id} created.`, { ticket_id: t.id });
    });
  });

  server.registerTool('add_comment', {
    title: 'Comment on a ticket (needs confirmation)',
    description: 'Add a public comment to a ticket you can access. Two steps like create_ticket: call without confirm_token for a preview, then repeat with the token after the user agrees. Comments are never internal notes.',
    inputSchema: {
      ticket_id: TICKET_ID,
      body: z.string().min(1).max(5000),
      confirm_token: z.string().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, args => {
    const { confirm_token, ...payload } = args;
    const norm = { ticket_id: payload.ticket_id.toUpperCase(), body: payload.body.trim() };
    let phase: Phase = 'preview';
    return run('add_comment', args, () => phase, async () => {
      if (!confirm_token) {
        // Verify the ticket is visible before offering to comment on it.
        await api.get(`/tickets/${encodeURIComponent(norm.ticket_id)}`);
        const token = issueConfirmToken(ctx.token, 'add_comment', norm);
        return ok(`PREVIEW (nothing posted yet)\nTicket: ${norm.ticket_id}\nComment: ${norm.body}\n\nAsk the user to confirm. If they agree, call add_comment again with the same arguments and confirm_token="${token}".`,
          { preview: norm, confirm_token: token, expires_in_seconds: 300 });
      }
      const check = checkConfirmToken(ctx.token, 'add_comment', norm, confirm_token);
      if (!check.ok) return fail(check.reason);
      phase = 'confirmed';
      const c = await api.post<{ id: string }>(`/tickets/${encodeURIComponent(norm.ticket_id)}/comments`, { body: norm.body, isInternal: false });
      return ok(`Comment added to ${norm.ticket_id}.`, { comment_id: c.id });
    });
  });

  return server;
}
