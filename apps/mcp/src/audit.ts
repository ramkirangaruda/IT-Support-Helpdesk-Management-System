import type { ApiClient } from './api-client.js';

export type Phase = 'read' | 'preview' | 'confirmed';

/**
 * Report a tool call to the API's audit log using the caller's own token (so the entry is
 * attributed to that user). Best-effort: an audit failure never breaks the tool, but it IS
 * logged to stderr (stdout is reserved for the MCP protocol in stdio mode).
 */
export async function auditCall(
  api: ApiClient,
  transport: 'stdio' | 'http',
  tool: string,
  phase: Phase,
  ok: boolean,
  args: Record<string, unknown>,
  error?: string,
): Promise<void> {
  try {
    await api.post('/audit/mcp-calls', { tool, transport, phase, ok, args: redact(args), ...(error ? { error: error.slice(0, 300) } : {}) });
  } catch (err) {
    console.error(`[ticketzilla-mcp] audit log failed for ${tool}: ${(err as Error).message}`);
  }
}

/** Don't copy confirmation tokens or long free text into the audit log. */
function redact(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'confirm_token') { out[k] = '[present]'; continue; }
    out[k] = typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v;
  }
  return out;
}
