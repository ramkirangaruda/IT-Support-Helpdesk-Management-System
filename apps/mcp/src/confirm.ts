import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Write tools use a two-step confirmation. The first call returns a preview and a short-lived
 * confirmation token; only a second call that repeats the SAME arguments with that token
 * performs the write. A token is bound to (caller's API token, tool, exact arguments), expires
 * after 5 minutes and works once. This makes "the user confirmed exactly this" checkable by the
 * server, instead of trusting the model to ask.
 *
 * Tokens are HMAC-signed with MCP_CONFIRM_SECRET (set it when running several instances;
 * otherwise a random per-process secret is used).
 */
const SECRET = Buffer.from(process.env.MCP_CONFIRM_SECRET || randomBytes(32));
const TTL_MS = 5 * 60_000;
const used = new Map<string, number>(); // nonce -> expiry

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function mac(apiToken: string, tool: string, args: unknown, nonce: string, exp: number): string {
  const bound = createHash('sha256').update(apiToken).digest('hex');
  return createHmac('sha256', SECRET).update(`${bound}|${tool}|${canonical(args)}|${nonce}|${exp}`).digest('base64url');
}

export function issueConfirmToken(apiToken: string, tool: string, args: unknown, now = Date.now()): string {
  const nonce = randomBytes(9).toString('base64url');
  const exp = now + TTL_MS;
  return `${nonce}.${exp}.${mac(apiToken, tool, args, nonce, exp)}`;
}

export function checkConfirmToken(
  apiToken: string, tool: string, args: unknown, token: string, now = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  const [nonce, expStr, sig] = token.split('.');
  const exp = Number(expStr);
  if (!nonce || !sig || !Number.isFinite(exp)) return { ok: false, reason: 'Malformed confirmation token.' };
  if (exp < now) return { ok: false, reason: 'The confirmation expired. Call the tool again without a token to get a new preview.' };
  const expected = mac(apiToken, tool, args, nonce, exp);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'The confirmation does not match these arguments. Request a new preview for exactly what you want to do.' };
  }
  for (const [n, e] of used) if (e < now) used.delete(n);
  if (used.has(nonce)) return { ok: false, reason: 'This confirmation was already used.' };
  used.set(nonce, exp);
  return { ok: true };
}
