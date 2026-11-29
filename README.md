# Sarathi agent gateway

A reference MCP gateway on Cloudflare Workers for a fictional order-status API.
Partner AI agents call one read-only MCP tool, `get_order_status`, instead of scraping tracking pages.
The origin is mocked and all data is synthetic; "Sarathi Commerce" is a fictional company.

**Architecture:** partner agent → Cloudflare edge → this Worker (auth, validation, scoping, trimming) → (Cloudflare Tunnel) → order origin.

## Prerequisites

- Node.js 24 LTS (see `.nvmrc`; `nvm use` picks it up) and npm.
- No Cloudflare account, login or paid plan is needed. Everything runs locally.

## Setup

```sh
git clone https://github.com/v1vek/mcp-order-status-gateway.git
cd mcp-order-status-gateway
npm install
cp .dev.vars.example .dev.vars
```

`package-lock.json` is committed and required: npm 10.9 cannot resolve this dependency tree from scratch
(`Cannot read properties of null (reading 'edgesOut')`), but installs it fine from the lockfile. npm 11 may print
`install-scripts` warnings for `esbuild` and `workerd`; nothing needs to be approved.

## Run

```sh
npx wrangler dev
```

The MCP endpoint is `http://localhost:8787/mcp` (Streamable HTTP, `POST` only). Wrangler reads `PARTNERS` from `.dev.vars`.

## Test

```sh
npm test
```

Expected: `Test Files  2 passed (2)` and `Tests  60 passed (60)`. Tests run inside the Workers runtime and bring their own
bindings, so they do not depend on `.dev.vars`.

## Try it by hand

With `npx wrangler dev` running, in a second terminal. Fake partner keys: `pk_test_partner_a_7f3k` (retailers R1, R2)
and `pk_test_partner_b_9q2m` (retailer R3). The mock origin holds `SRT-10000001`, `SRT-10000002` (R1),
`SRT-20000001`, `SRT-20000002` (R2), `SRT-30000001`, `SRT-30000002` (R3); the `phone_last4` for order *n* in that list is
`000n`. `SRT-00000408` simulates a hung origin and `SRT-00000500` a failing one.

The server accepts both MCP protocol versions on the same endpoint and the client chooses: the 2025 form (no `_meta`
envelope, SSE reply) and the **2026-07-28** form (per-request `_meta` envelope, plain JSON reply). 2026-07-28 is the
current **stable** MCP revision (its release candidate was published on 2026-05-29 and the final revision on
2026-07-28). Neither form needs an `initialize` call first.

### Result shapes

- **Success:** `structuredContent` with exactly the five fields (matching the tool's `outputSchema`), plus a one-line
  text summary.
- **Tool errors** (`NOT_FOUND`, `ORIGIN_TIMEOUT`, `ORIGIN_ERROR`): `isError: true` and one text content item holding
  the JSON error body, for example `{"error":{"code":"NOT_FOUND","message":"No matching order found."}}`. There is no
  `structuredContent` on errors, because strict clients (MCP Inspector, for one) validate `structuredContent` against
  the tool's `outputSchema` even when `isError` is set.
- **Missing or invalid key:** HTTP 401 with `WWW-Authenticate: Bearer` and
  `{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid partner credential."}}`, before MCP runs.

### T1: happy path (2025 form)

```sh
curl -s http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_a_7f3k' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"SRT-10000001","phone_last4":"0001"}}}'
```

```text
event: message
data: {"result":{"content":[{"type":"text","text":"Order SRT-10000001 is shipped with Example Express, estimated delivery 2026-12-02 (last update 2026-11-28T09:15:00Z)."}],"structuredContent":{"order_ref":"SRT-10000001","status":"shipped","carrier":"Example Express","estimated_delivery":"2026-12-02","last_update":"2026-11-28T09:15:00Z"}},"jsonrpc":"2.0","id":1}
```

The `Accept` header must list both `application/json` and `text/event-stream`, otherwise the SDK answers `406`.

### T1 again, 2026-07-28 form

```sh
curl -s http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_a_7f3k' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: get_order_status' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"SRT-10000001","phone_last4":"0001"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

```text
{"result":{"content":[{"type":"text","text":"Order SRT-10000001 is shipped with Example Express, estimated delivery 2026-12-02 (last update 2026-11-28T09:15:00Z)."}],"structuredContent":{"order_ref":"SRT-10000001","status":"shipped","carrier":"Example Express","estimated_delivery":"2026-12-02","last_update":"2026-11-28T09:15:00Z"},"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"sarathi-order-status","version":"0.1.0"}}},"jsonrpc":"2.0","id":1}
```

### T2: missing or wrong key

```sh
curl -si http://localhost:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

```text
HTTP/1.1 401 Unauthorized
Transfer-Encoding: chunked
Content-Type: application/json
WWW-Authenticate: Bearer
x-request-id: 8e1e0bb9-3cc3-49b4-b93f-b911c3e212b2

{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid partner credential."}}
```

```sh
curl -s -w '\nHTTP %{http_code}\n' http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_not_a_real_key' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

```text
{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid partner credential."}}
HTTP 401
```

### T3: another partner's order looks exactly like a missing one

Partner B asks for an R1 order, then for an order that does not exist:

```sh
curl -s http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_b_9q2m' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"SRT-10000001","phone_last4":"0001"}}}'

curl -s http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_b_9q2m' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"SRT-99999999","phone_last4":"0001"}}}'
```

Both print the same bytes:

```text
event: message
data: {"result":{"content":[{"type":"text","text":"{\"error\":{\"code\":\"NOT_FOUND\",\"message\":\"No matching order found.\"}}"}],"isError":true},"jsonrpc":"2.0","id":1}
```

### T4: malformed input

```sh
curl -s http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_a_7f3k' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"12345","phone_last4":"abcd"}}}'
```

```text
event: message
data: {"result":{"content":[{"type":"text","text":"Input validation error: Invalid arguments for tool get_order_status: order_ref: Invalid string: must match pattern /^SRT-[0-9]{8}$/, phone_last4: Invalid string: must match pattern /^[0-9]{4}$/"}],"isError":true},"jsonrpc":"2.0","id":1}
```

Over MCP, schema errors come from the MCP SDK by design: it validates arguments against the tool's strict zod schema
before the handler runs, so agents see the exact expected format. The origin is never called. The Worker's own
`INVALID_INPUT` code is used by the core function and logged for these requests.

### T5: hung origin

```sh
curl -s -w 'time_total=%{time_total}s\n' http://localhost:8787/mcp \
  -H 'Authorization: Bearer pk_test_partner_a_7f3k' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order_status","arguments":{"order_ref":"SRT-00000408","phone_last4":"0001"}}}'
```

```text
event: message
data: {"result":{"content":[{"type":"text","text":"{\"error\":{\"code\":\"ORIGIN_TIMEOUT\",\"message\":\"The order service did not respond in time. Please try again later.\"}}"}],"isError":true},"jsonrpc":"2.0","id":1}

time_total=2.010249s
```

The timeout is `ORIGIN_TIMEOUT_MS` (default 2000, valid range 1 to 10000; tests use 200).

### MCP Inspector

Web UI:

1. Run `npx @modelcontextprotocol/inspector` and open the exact URL it prints (it contains a session token).
2. In the **Servers** tab, add a server: transport **Streamable HTTP**, URL `http://localhost:8787/mcp`.
3. In that server's settings, add the header `Authorization: Bearer pk_test_partner_a_7f3k`.
4. Connect, open the **Tools** tab, select `get_order_status`, and call it with `SRT-10000001` and `0001`.

This server uses static API keys, not OAuth. If a client reports an OAuth or Dynamic Client Registration error (for
example a 404 on `/register`), it connected without the `Authorization` header.

Or the Inspector CLI (verified with Inspector 2.17.0):

```sh
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http \
  --header "Authorization: Bearer pk_test_partner_a_7f3k" \
  --method tools/call --tool-name get_order_status \
  --tool-arg order_ref=SRT-10000001 --tool-arg phone_last4=0001
```

```text
{
  "content": [
    {
      "type": "text",
      "text": "Order SRT-10000001 is shipped with Example Express, estimated delivery 2026-12-02 (last update 2026-11-28T09:15:00Z)."
    }
  ],
  "structuredContent": {
    "order_ref": "SRT-10000001",
    "status": "shipped",
    "carrier": "Example Express",
    "estimated_delivery": "2026-12-02",
    "last_update": "2026-11-28T09:15:00Z"
  }
}
```

## Controls demonstrated

- **Partner authentication with hashed keys:** `Authorization: Bearer <key>` is hashed with SHA-256 and looked up in
  `PARTNERS`, which stores only hashes (`npm run hash-key -- <key>` prints one). Unknown, missing or empty keys get
  HTTP 401 (with `WWW-Authenticate: Bearer`) before MCP runs.
- **Retailer scoping:** each partner sees only orders of its own retailers.
- **Single `NOT_FOUND`:** a missing order, another partner's order and a wrong `phone_last4` return the identical
  response, so callers cannot probe which references exist.
- **Validation before the origin:** strict zod schemas (no extra keys) reject bad input before any origin call.
- **Origin timeout with a safe error:** `AbortSignal.timeout`, also enforced if the origin ignores the signal; no
  retries. Origin errors become `ORIGIN_ERROR` with a fixed message: no stack traces, URLs or origin bodies.
- **Five-field allow-list:** responses are built by picking `order_ref`, `status`, `carrier`, `estimated_delivery`,
  `last_update`, then checked against the output schema. Shopper name, phone, email and address never leave the Worker.
- **Masked JSON logs:** one line per request, written even if the client disconnects mid-stream; no keys, headers,
  `phone_last4` or raw `order_ref`.
- **Request IDs:** an incoming `x-request-id` (if plain and at most 128 characters) or a new UUID, returned on every
  response and passed to the origin.

### Log line

Written with `console.log(JSON.stringify(...))`, so Workers Logs indexes each field
(`"observability": { "enabled": true }` in `wrangler.jsonc`). Example from `wrangler dev`:

```json
{"request_id":"d11dbab3-ac1a-4521-a588-d50947a4c70f","partner_id":"partner-b","tool":"get_order_status","outcome":"error","error_code":"NOT_FOUND","failure_point":"scope","not_found_reason":"out_of_scope","order_ref_hash":"91e84909d2b1","status":200,"duration_ms":1}
```

| Field | Values |
|---|---|
| `request_id` | the `x-request-id` returned to the caller |
| `partner_id` | e.g. `partner-a`, or `null` before authentication |
| `tool` | `get_order_status` for tool calls, else `null` |
| `outcome` | `ok` or `error` |
| `error_code` | `UNAUTHORIZED`, `INVALID_INPUT`, `NOT_FOUND`, `ORIGIN_TIMEOUT`, `ORIGIN_ERROR`, `INTERNAL_ERROR` (e.g. malformed `PARTNERS`), or `null` |
| `failure_point` | `auth`, `validation`, `scope`, `origin_timeout`, `origin_error`, `config` (malformed `PARTNERS`), `client_closed` (client disconnected before the result), or `null` |
| `not_found_reason` | `missing`, `out_of_scope`, `verification_failed`, or `null`. **Log only**: never in any response. |
| `order_ref_hash` | first 12 hex characters of SHA-256(`order_ref`), or `null` |
| `status` | HTTP status of the response (tool errors are HTTP 200 with `isError: true`) |
| `duration_ms` | until the response body finished |

## Code layout

`src/` is about 400 lines, roughly half of it types, schemas and synthetic data.

| File | Purpose |
|---|---|
| `src/index.ts` | fetch handler: request ID, auth, routing, logging, 401/404/500 |
| `src/tool.ts` | MCP server factory (a fresh server per request) and `get_order_status` registration |
| `src/core.ts` | `getOrderStatus()`: validation → origin → scope → allow-list; plain function, unit tested |
| `src/auth.ts` | key hashing, `PARTNERS` parsing, partner lookup |
| `src/origin.ts` | `OrderOrigin` interface, `MockOrderOrigin`, synthetic orders |
| `src/log.ts` | log line builder and `order_ref` hashing |
| `test/core.test.ts` | unit tests of `getOrderStatus` with stub and spy origins |
| `test/http.test.ts` | end-to-end tests through the Worker, both MCP protocol forms |

## Pinned versions

| Package | Version |
|---|---|
| `agents` | 0.34.1 |
| `@modelcontextprotocol/server` | 2.4.0 |
| `@modelcontextprotocol/client` | 2.4.0 (required peer of `agents`) |
| `zod` | 4.6.7 |
| `wrangler` | 4.169.0 |
| `vitest` | 5.1.2 |
| `@cloudflare/vitest-plugin` | 1.10.0 |
| `typescript` | 5.9.3 |

`compatibility_date` is `2026-11-27` with `nodejs_compat` (the `agents` package imports `node:async_hooks`).

## Limitations and next steps

**The main limitation: static API keys.** Partners authenticate with long-lived shared secrets. Production should use
OAuth client credentials, for example via the Workers OAuth Provider; `authenticate()` would then read the partner from
verified token props and the tool code would stay the same.

Also:

- **Partner key generation.** Real partner keys must be generated randomly (at least 32 bytes, e.g.
  `crypto.getRandomValues`) with a `pk_live_` prefix; the `pk_test_` keys here are deliberately simple demo values.
  Production could use HMAC-SHA-256 with a server-side pepper instead of plain SHA-256.
- **No per-partner rate limiting.** It would use the Workers rate-limiting binding or a Durable Object, not in-memory
  counters, which are per isolate.
- **`phone_last4` has only 10,000 combinations.** A determined caller could enumerate it for a known order reference.
  Per-order attempt limiting needs shared state (a Durable Object, or enforcement at the origin).
- **Mock origin.** Production would call the real order API over Cloudflare Tunnel (with an Access service token),
  forwarding the request ID and a W3C `traceparent` header. `createOrigin(env)` is the place to swap it in.
- **Logs are not exported** to Sarathi's own observability stack (for example via Logpush).
- **No CORS preflight support.** `OPTIONS` requests need a key like any other request, so browser clients cannot connect
  directly. This gateway is meant for server-to-server agents.
- **The `INVALID_INPUT` log relies on re-validating a copy of the request body**, because the MCP SDK rejects invalid
  arguments before the tool handler runs. It uses the same schema, so the log matches the SDK's decision.

## Docs relied on

- MCP handler API: https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/
- Remote MCP transport: https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/
- Agents SDK MCP SDK v2 migration: https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/
- Build a remote MCP server: https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/
- Workers testing (Vitest integration): https://developers.cloudflare.com/workers/testing/
- Workers Logs / observability: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- How Workers works: https://developers.cloudflare.com/workers/reference/how-workers-works/
- MCP authorization: https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/
- Workers OAuth Provider: https://github.com/cloudflare/workers-oauth-provider
- Web Bot Auth: https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth
- Cloudflare Tunnel: https://developers.cloudflare.com/tunnel
- Workers VPC: https://developers.cloudflare.com/workers-vpc/
- Data Localization Suite region support: https://developers.cloudflare.com/data-localization/region-support/
- Regional Services in India: https://blog.cloudflare.com/regional-services-comes-to-apac/
- MCP 2026-07-28 release: https://github.com/modelcontextprotocol/modelcontextprotocol/releases/tag/2026-07-28

Where the original design differed from the current docs and packages, the docs won:

- Tests use `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`) with `exports.default.fetch`
  from `cloudflare:workers`.
- `@modelcontextprotocol/server` is 2.4.0, not the 2.3.1 shown in the docs, because `agents@0.34.1` requires that exact
  version.
- `inputSchema` uses `z.object(...)`; the raw-shape form shown in the migration guide is deprecated in the SDK types.
- MCP schema errors come from the SDK, as described in T4.
- Tool errors are returned as text content only, without `structuredContent`; the original design put the error body
  in `structuredContent`, which strict clients reject against the tool's `outputSchema`.
