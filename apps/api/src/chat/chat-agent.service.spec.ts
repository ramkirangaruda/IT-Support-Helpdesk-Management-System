import { ConfigService } from '@nestjs/config';
import { AgentUnavailableError, ChatAgentService, MAX_TOOL_CALLS } from './chat-agent.service';

const ACTOR = { id: 'u1', email: 'e@test.com', roles: ['EMPLOYEE'] } as any;

function build(steps: any[], overrides: Partial<Record<string, any>> = {}) {
  const ai = {
    agentStep: jest.fn(),
    searchKb: jest.fn().mockResolvedValue({ results: [], min_relevance: 0.35 }),
    ...overrides.ai,
  };
  steps.forEach(s => (s instanceof Error ? ai.agentStep.mockRejectedValueOnce(s) : ai.agentStep.mockResolvedValueOnce(s)));
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue({ name: 'Asha' }) },
    category: { findFirst: jest.fn().mockResolvedValue({ id: 'cat1' }) },
    chatSession: { update: jest.fn() },
  };
  const tickets = {
    findAll: jest.fn().mockResolvedValue({ data: [], total: 0 }),
    findOne: jest.fn(),
    create: jest.fn().mockResolvedValue({ id: 'INC-2026-000007' }),
    ...overrides.tickets,
  };
  const devices = { createRequest: jest.fn().mockResolvedValue({ id: 'dr1' }) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const config = new ConfigService({});
  const svc = new ChatAgentService(prisma as any, ai as any, tickets as any, devices as any, audit as any, config);
  return { svc, ai, prisma, tickets, devices, audit };
}

const call = (id: string, name: string, args: any = {}) => ({ id, name, args });
const tools = (...calls: any[]) => ({ type: 'tool_calls', reply: '', tool_calls: calls });
const final = (reply: string) => ({ type: 'final', reply, tool_calls: [] });

describe('ChatAgentService', () => {
  it('searches the KB, then answers with a citation and Sources footer', async () => {
    const { svc, ai, audit } = build([
      tools(call('c1', 'search_kb', { query: 'vpn' })),
      final('Reinstall the client [KB1]. Also [KB9].'),
    ], {
      ai: { searchKb: jest.fn().mockResolvedValue({ min_relevance: 0.35, results: [
        { id: 'a1', title: 'VPN drops', category: 'Network', score: 0.8, excerpt: 'reinstall' },
      ] }) },
    });
    const out = await svc.run('s1', [], 'vpn keeps dropping', ACTOR);
    expect(out.reply).toContain('Reinstall the client [KB1].');
    expect(out.reply).not.toContain('KB9');
    expect(out.reply).toContain('Sources:\n[KB1] VPN drops');
    expect(out.sources).toEqual([{ ref: 'KB1', id: 'a1', title: 'VPN drops' }]);
    expect(out.kbArticles[0].id).toBe('a1');
    // the second step received the tool result, and the call was audited
    const second = ai.agentStep.mock.calls[1][0];
    expect(second.messages.at(-1).role).toBe('tool');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'u1', entity: 'ChatAgent', action: 'TOOL_CALL' }));
  });

  it('stages create_ticket instead of creating it, and ignores model-written ticket IDs', async () => {
    const { svc, tickets } = build([
      tools(call('c1', 'create_ticket', { subject: 'Laptop dead', description: 'No power', category: 'Hardware', priority: 'HIGH' })),
      final('Done! Your ticket INC-2026-999999 is created.'),
    ]);
    const out = await svc.run('s1', [], 'laptop will not turn on, raise a ticket', ACTOR);
    expect(tickets.create).not.toHaveBeenCalled();
    expect(out.pendingAction).toMatchObject({ type: 'create_ticket', args: { subject: 'Laptop dead', category: 'Hardware', priority: 'HIGH' } });
    expect(out.reply).not.toContain('INC-2026-999999');
  });

  it('executes a confirmed ticket as the user and links the session', async () => {
    const { svc, tickets, prisma, audit } = build([]);
    const out = await svc.executePending(
      { id: 'p1', type: 'create_ticket', createdAt: '', args: { subject: 's', description: 'd', category: 'Hardware', priority: 'HIGH' } },
      's1', false, ACTOR,
    );
    expect(out.ticketId).toBe('INC-2026-000007');
    expect(tickets.create).toHaveBeenCalledWith(expect.objectContaining({ source: 'CHAT', priority: 'HIGH', categoryId: 'cat1' }), ACTOR);
    expect(prisma.chatSession.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { ticketId: 'INC-2026-000007' } });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ACTION_CONFIRMED' }));
  });

  it('check_ticket_status goes through TicketsService.findOne with the actor (RBAC) and reports not-found as a tool error', async () => {
    const { svc, tickets } = build([
      tools(call('c1', 'check_ticket_status', { ticket_id: 'INC-2026-000001' })),
      final('I can\'t find that ticket.'),
    ], { tickets: { findOne: jest.fn().mockRejectedValue(new Error('Ticket INC-2026-000001 not found')) } });
    const { ai } = { ai: null } as any;
    const out = await svc.run('s1', [], 'status of INC-2026-000001', ACTOR);
    expect(tickets.findOne).toHaveBeenCalledWith('INC-2026-000001', ACTOR);
    expect(out.reply).toContain("can't find");
  });

  it('caps tool calls and forces a final answer', async () => {
    const many = Array.from({ length: MAX_TOOL_CALLS + 3 }, (_, i) => call(`c${i}`, 'search_kb', { query: 'x' }));
    const { svc, ai } = build([tools(...many), final('Best I can do.')]);
    const out = await svc.run('s1', [], 'hi', ACTOR);
    expect(out.toolCalls).toBe(MAX_TOOL_CALLS);
    expect(ai.searchKb).toHaveBeenCalledTimes(MAX_TOOL_CALLS);
    expect(ai.agentStep.mock.calls[1][0].allow_tools).toBe(false);
    expect(out.reply).toBe('Best I can do.');
  });

  it('throws AgentUnavailableError when the first step fails so chat can fall back', async () => {
    const { svc } = build([new Error('503')]);
    await expect(svc.run('s1', [], 'hi', ACTOR)).rejects.toBeInstanceOf(AgentUnavailableError);
  });

  it('rejects a device request without a real justification', async () => {
    const { svc } = build([
      tools(call('c1', 'request_device', { device_type: 'Laptop', justification: 'need' })),
      final('What is the business reason?'),
    ]);
    const out = await svc.run('s1', [], 'I want a laptop', ACTOR);
    expect(out.pendingAction).toBeNull();
  });
});
