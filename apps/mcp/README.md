# TicketZilla MCP server

Exposes TicketZilla to MCP clients (Claude Desktop, Claude Code, IDEs, other agents) as tools.
It is a thin client of the existing REST API: **it has no database access and no credentials of
its own**. Every call forwards the signed-in user's own JWT, so the API's normal guards, RBAC
scoping and audit log apply exactly as if that user had clicked in the web app.

| Tool | Kind | What it does |
|------|------|--------------|
| `search_kb` | read | Semantic KB search; returns nothing when no article is relevant enough |
| `get_ticket` | read | One ticket you may see (internal notes are never returned) |
| `list_my_tickets` | read | Tickets you raised, optional status filter |
| `create_ticket` | write, **needs confirmation** | Creates a ticket (source `CHAT`) |
| `add_comment` | write, **needs confirmation** | Adds a public comment (never an internal note) |

## Confirmation for writes

Write tools are two-step. The first call (no `confirm_token`) returns a **preview** and a token;
nothing is written. After the user agrees, the client calls the tool again with the *same
arguments* plus `confirm_token`. A token is bound to the caller's API token, the tool and the exact
arguments, expires after 5 minutes and works once. Set `MCP_CONFIRM_SECRET` if you run more than
one instance (otherwise a random per-process secret is used).

## Audit

Each tool call (reads, previews and confirmed writes) is reported to `POST /api/audit/mcp-calls`
with the caller's own token, so the `AuditLog` row (`entity = McpTool`, actions `TOOL_CALL`,
`TOOL_CALL_PREVIEW`, `TOOL_CALL_CONFIRMED`) is attributed to the real user. The API additionally
audits the underlying write (e.g. ticket `CREATE`) as usual. Confirmation tokens are never stored.

## Run it

```bash
cd apps/mcp
npm install
npm run build
```

Get a JWT for the user the tools should act as (dev: `POST /api/auth/dev-login`; otherwise the
`access_token` from a normal login).

**stdio** (client launches the process):

```json
{
  "mcpServers": {
    "ticketzilla": {
      "command": "node",
      "args": ["/absolute/path/to/Ticketzilla/apps/mcp/dist/index.js", "stdio"],
      "env": { "TICKETZILLA_API_URL": "http://localhost:3007", "TICKETZILLA_TOKEN": "<user JWT>" }
    }
  }
}
```

**Streamable HTTP** (one server, each client sends its own token):

```bash
TICKETZILLA_API_URL=http://localhost:3007 npm run start:http   # http://127.0.0.1:3100/mcp
```

Clients must send `Authorization: Bearer <user JWT>` on every request; without it the server
answers 401. It is stateless (a fresh server per request bound to that token), listens on
`127.0.0.1` by default and checks the `Host` header (`MCP_ALLOWED_HOSTS`). To expose it beyond
localhost, put it behind a TLS reverse proxy and set `MCP_HTTP_HOST`, `MCP_ALLOWED_HOSTS`.

| Variable | Default | |
|----------|---------|--|
| `TICKETZILLA_API_URL` | `http://localhost:3007` | API base URL |
| `TICKETZILLA_TOKEN` | – | stdio only: the user's JWT |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `3100` | HTTP bind |
| `MCP_ALLOWED_HOSTS` | `localhost:<port>,127.0.0.1:<port>` | accepted `Host` headers |
| `MCP_CONFIRM_SECRET` | random per process | HMAC key for confirmation tokens |

## Tests

`npm test` runs the tools in-process against a fake API (token pass-through, preview/confirm
rules, audit calls, permission errors) and the HTTP transport end to end.
