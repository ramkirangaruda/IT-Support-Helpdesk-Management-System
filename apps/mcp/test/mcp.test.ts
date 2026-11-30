import { createServer as createHttp, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runHttp } from '../src/http.js';
import { createServer } from '../src/server.js';

type Call = { method: string; url: string; auth: string | null; body: any };

function fakeApi(overrides: Record<string, (c: Call) => Response> = {}) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const call: Call = {
      method: init.method ?? 'GET',
      url: u.pathname + u.search,
      auth: (init.headers as Record<string, string>)?.Authorization ?? null,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const key = `${call.method} ${u.pathname}`;
    if (overrides[key]) return overrides[key](call);
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json' } });
    if (key === 'POST /api/audit/mcp-calls') return new Response(null, { status: 204 });
    if (key === 'POST /api/ai/kb-search') return json({ results: call.body.query.includes('vpn') ? [{ id: 'a1', title: 'VPN drops', category: 'Network', score: 0.8, excerpt: 'reinstall' }] : [] });
    if (key === 'GET /api/categories') return json([{ id: 'c1', name: 'Hardware' }, { id: 'c2', name: 'Other' }]);
    if (key === 'POST /api/tickets') return json({ id: 'INC-2026-000009' }, 201);
    if (key === 'GET /api/tickets') return json({ total: 1, data: [{ id: 'INC-2026-000001', subject: 'S', status: 'NEW', priority: 'LOW', createdAt: 'x' }] });
    if (key === 'GET /api/tickets/INC-2026-000001') return json({ id: 'INC-2026-000001', subject: 'S', description: 'D', status: 'NEW', priority: 'LOW', comments: [{ isInternal: true, body: 'secret', author: { name: 'A' } }, { isInternal: false, body: 'hello', author: { name: 'B' } }] });
    if (key === 'GET /api/tickets/INC-2026-000002') return json({ message: 'Ticket not found' }, 404);
    if (key === 'POST /api/tickets/INC-2026-000001/comments') return json({ id: 'cm1' }, 201);
    return json({ message: 'unexpected ' + key }, 500);
  };
  return { calls, fetchImpl };
}

async function connect(token = 'user-jwt', api = fakeApi()) {
  const server = createServer({ apiUrl: 'http://api.test', token, transport: 'stdio', fetchImpl: api.fetchImpl });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(ct);
  return { client, api };
}
const text = (r: any) => r.content[0].text as string;

describe('tools', () => {
  it('exposes the five tools, read-only ones annotated', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['add_comment', 'create_ticket', 'get_ticket', 'list_my_tickets', 'search_kb']);
    expect(tools.find(t => t.name === 'search_kb')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find(t => t.name === 'create_ticket')!.annotations?.readOnlyHint).toBe(false);
  });

  it('forwards the caller token on every API request and audits the call', async () => {
    const { client, api } = await connect('alice-jwt');
    const r: any = await client.callTool({ name: 'search_kb', arguments: { query: 'vpn drops' } });
    expect(text(r)).toContain('VPN drops');
    expect(api.calls.every(c => c.auth === 'Bearer alice-jwt')).toBe(true);
    const audit = api.calls.find(c => c.url === '/api/audit/mcp-calls')!;
    expect(audit.body).toMatchObject({ tool: 'search_kb', phase: 'read', ok: true, transport: 'stdio' });
  });

  it('search_kb says so when nothing is relevant', async () => {
    const { client } = await connect();
    const r: any = await client.callTool({ name: 'search_kb', arguments: { query: 'pizza places' } });
    expect(text(r)).toContain('No relevant');
  });

  it('get_ticket hides internal comments; API 404 becomes a tool error', async () => {
    const { client } = await connect();
    const ok: any = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'INC-2026-000001' } });
    expect(text(ok)).toContain('hello');
    expect(text(ok)).not.toContain('secret');
    const bad: any = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'INC-2026-000002' } });
    expect(bad.isError).toBe(true);
  });

  it('list_my_tickets asks the API for raisedByMe only', async () => {
    const { client, api } = await connect();
    await client.callTool({ name: 'list_my_tickets', arguments: {} });
    expect(api.calls.find(c => c.url.startsWith('/api/tickets?'))!.url).toContain('raisedByMe=true');
  });
});

describe('confirmation for writes', () => {
  const args = { subject: 'Laptop dead', description: 'No power at all', category: 'Hardware', priority: 'HIGH' };

  it('preview does not create; the token then confirms exactly once', async () => {
    const { client, api } = await connect();
    const p: any = await client.callTool({ name: 'create_ticket', arguments: args });
    expect(api.calls.some(c => c.method === 'POST' && c.url === '/api/tickets')).toBe(false);
    const token = p.structuredContent.confirm_token as string;
    const done: any = await client.callTool({ name: 'create_ticket', arguments: { ...args, confirm_token: token } });
    expect(text(done)).toContain('INC-2026-000009');
    const post = api.calls.find(c => c.method === 'POST' && c.url === '/api/tickets')!;
    expect(post.body).toMatchObject({ categoryId: 'c1', priority: 'HIGH', source: 'CHAT' });
    const again: any = await client.callTool({ name: 'create_ticket', arguments: { ...args, confirm_token: token } });
    expect(again.isError).toBe(true);
    const phases = api.calls.filter(c => c.url === '/api/audit/mcp-calls').map(c => c.body.phase);
    expect(phases[0]).toBe('preview');
    expect(phases[1]).toBe('confirmed');
  });

  it('a token for different arguments or another user is rejected', async () => {
    const { client } = await connect('alice');
    const p: any = await client.callTool({ name: 'create_ticket', arguments: args });
    const token = p.structuredContent.confirm_token;
    const changed: any = await client.callTool({ name: 'create_ticket', arguments: { ...args, subject: 'Something else', confirm_token: token } });
    expect(changed.isError).toBe(true);
    const { client: bob, api: bobApi } = await connect('bob');
    const stolen: any = await bob.callTool({ name: 'create_ticket', arguments: { ...args, confirm_token: token } });
    expect(stolen.isError).toBe(true);
    expect(bobApi.calls.some(c => c.url === '/api/tickets' && c.method === 'POST')).toBe(false);
  });

  it('add_comment previews, checks visibility, then posts a non-internal comment', async () => {
    const { client, api } = await connect();
    const a = { ticket_id: 'INC-2026-000001', body: 'Still broken' };
    const p: any = await client.callTool({ name: 'add_comment', arguments: a });
    expect(api.calls.some(c => c.url.endsWith('/comments'))).toBe(false);
    await client.callTool({ name: 'add_comment', arguments: { ...a, confirm_token: p.structuredContent.confirm_token } });
    expect(api.calls.find(c => c.url.endsWith('/comments'))!.body).toEqual({ body: 'Still broken', isInternal: false });
  });

  it('403 from the API surfaces as a permission error, not a crash', async () => {
    const api = fakeApi({ 'GET /api/tickets/INC-2026-000001': () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }) });
    const { client } = await connect('t', api);
    const r: any = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'INC-2026-000001' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("don't have permission");
  });
});

describe('streamable HTTP', () => {
  let servers: Server[] = [];
  afterEach(() => { servers.forEach(s => s.close()); servers = []; });

  it('rejects requests without a bearer token and passes the token through when present', async () => {
    const seen: string[] = [];
    const fake = createHttp((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/ai/kb-search') return void res.end(JSON.stringify({ results: [] }));
      res.writeHead(204).end();
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    servers.push(fake);
    const apiUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const mcp = await runHttp({ apiUrl, port: 0 });
    servers.push(mcp);
    const port = (mcp.address() as AddressInfo).port;
    process.env.MCP_ALLOWED_HOSTS = '';
    const base = `http://127.0.0.1:${port}/mcp`;

    // allowed-hosts is read at start-up; restart with the real port allowed
    mcp.close();
    process.env.MCP_ALLOWED_HOSTS = `127.0.0.1:${port}`;
    const mcp2 = await runHttp({ apiUrl, port });
    servers.push(mcp2);

    const noAuth = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(noAuth.status).toBe(401);
    const get = await fetch(base, { method: 'GET', headers: { Authorization: 'Bearer x' } });
    expect(get.status).toBe(405);

    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: 'Bearer carol-jwt' } } }));
    const r: any = await client.callTool({ name: 'search_kb', arguments: { query: 'anything' } });
    expect(text(r)).toContain('No relevant');
    expect(seen.some(s => s.includes('/api/ai/kb-search') && s.endsWith('Bearer carol-jwt'))).toBe(true);
    await client.close();
  });
});
