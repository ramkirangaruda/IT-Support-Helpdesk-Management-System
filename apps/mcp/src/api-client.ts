/**
 * Thin client for the TicketZilla REST API. It ALWAYS forwards the caller's own bearer token:
 * the MCP server has no credentials of its own, so every request is authorised (and audited)
 * as that user by the normal API guards.
 */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch as FetchLike,
  ) {}

  async request<T = unknown>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T> {
    const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/api${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new ApiError(0, `Could not reach the TicketZilla API: ${(err as Error).message}`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const msg = (data as { message?: string | string[] } | undefined)?.message;
      const detail = Array.isArray(msg) ? msg.join('; ') : msg ?? res.statusText;
      if (res.status === 401) throw new ApiError(401, 'Your TicketZilla token is missing, invalid or expired. Sign in again and supply a fresh token.');
      if (res.status === 403) throw new ApiError(403, `You don't have permission to do that (${detail}).`);
      if (res.status === 404) throw new ApiError(404, `Not found (${detail}).`);
      throw new ApiError(res.status, `TicketZilla API error ${res.status}: ${detail}`);
    }
    return data as T;
  }

  get = <T = unknown>(path: string, query?: Record<string, unknown>) => this.request<T>('GET', path, undefined, query);
  post = <T = unknown>(path: string, body?: unknown) => this.request<T>('POST', path, body);
}
