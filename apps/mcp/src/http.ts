import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './server.js';

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}

export function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return m ? m[1] : null;
}

export async function runHttp(opts: { apiUrl: string; host?: string; port?: number }): Promise<import('node:http').Server> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 3100;
  const allowedHosts = (process.env.MCP_ALLOWED_HOSTS ?? `localhost:${port},127.0.0.1:${port}`).split(',').map(s => s.trim());

  const http = createHttpServer(async (req, res) => {
    try {
      if (req.url === '/health') return json(res, 200, { status: 'ok' });
      if (req.url?.split('?')[0] !== '/mcp') return json(res, 404, { error: 'Not found. The MCP endpoint is /mcp' });
      // DNS-rebinding protection: only answer for hosts we expect.
      if (!allowedHosts.includes(String(req.headers.host))) return json(res, 403, { error: 'Host not allowed' });
      if (req.method !== 'POST') {
        return json(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: use POST)' }, id: null }, { Allow: 'POST' });
      }
      const token = bearerToken(req.headers.authorization);
      if (!token) {
        return json(res, 401, { error: 'Authorization: Bearer <TicketZilla JWT> is required' }, { 'WWW-Authenticate': 'Bearer' });
      }
      const body = await readBody(req);
      // Stateless: a fresh server + transport per request, bound to THIS caller's token.
      const server: McpServer = createServer({ apiUrl: opts.apiUrl, token, transport: 'http' });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error(`[ticketzilla-mcp] request failed: ${(err as Error).message}`);
      if (!res.headersSent) json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });
  await new Promise<void>(resolve => http.listen(port, host, resolve));
  console.error(`[ticketzilla-mcp] streamable HTTP on http://${host}:${(http.address() as import('node:net').AddressInfo).port}/mcp, API ${opts.apiUrl}`);
  return http;
}

