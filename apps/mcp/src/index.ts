#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { runHttp } from './http.js';
import { createServer } from './server.js';

const API_URL = process.env.TICKETZILLA_API_URL ?? 'http://localhost:3007';
const mode = process.argv[2] ?? process.env.MCP_TRANSPORT ?? 'stdio';

async function runStdio(): Promise<void> {
  const token = process.env.TICKETZILLA_TOKEN;
  if (!token) {
    console.error('TICKETZILLA_TOKEN is required in stdio mode (the JWT of the user the tools should act as).');
    process.exit(1);
  }
  const server = createServer({ apiUrl: API_URL, token, transport: 'stdio' });
  await server.connect(new StdioServerTransport());
  console.error(`[ticketzilla-mcp] stdio ready, API ${API_URL}`); // stderr: stdout carries the protocol
}

if (mode === 'http') {
  void runHttp({ apiUrl: API_URL, host: process.env.MCP_HTTP_HOST, port: Number(process.env.MCP_HTTP_PORT ?? 3100) });
} else if (mode === 'stdio') {
  void runStdio();
} else {
  console.error(`Unknown mode "${mode}". Use: stdio | http`);
  process.exit(1);
}
