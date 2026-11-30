import { McpAuditController } from './mcp-audit.controller';

describe('McpAuditController', () => {
  const user = { id: 'u1', email: 'a@b.c', roles: [] } as any;

  it('records the call attributed to the caller, with the action derived from the phase', async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const c = new McpAuditController(audit as any);
    await c.record({ tool: 'create_ticket', transport: 'http', phase: 'confirmed', ok: true, args: { subject: 's' } }, user);
    expect(audit.log).toHaveBeenCalledWith({
      actorId: 'u1', entity: 'McpTool', entityId: 'create_ticket', action: 'TOOL_CALL_CONFIRMED',
      after: { transport: 'http', ok: true, args: { subject: 's' } },
    });
    await c.record({ tool: 'search_kb', transport: 'stdio', phase: 'read', ok: false, error: 'boom' }, user);
    expect(audit.log).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'TOOL_CALL', after: expect.objectContaining({ error: 'boom', args: {} }) }));
  });

  it('truncates oversized args', async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    await new McpAuditController(audit as any).record({ tool: 'add_comment', transport: 'http', phase: 'preview', ok: true, args: { body: 'x'.repeat(5000) } }, user);
    expect(audit.log.mock.calls[0][0].after.args.truncated.length).toBe(2000);
  });
});
