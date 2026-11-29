import { createMcpHandler } from "agents/mcp/server";
import { authenticate, ConfigError } from "./auth";
import { OrderStatusInput, parseTimeout, type CoreResult } from "./core";
import { EMPTY_FIELDS, fieldsFromResult, orderRefHash, writeLog, type LogLine } from "./log";
import { createOrigin } from "./origin";
import { buildServer, TOOL_NAME } from "./tool";

const MCP_ROUTE = "/mcp";
const UNAUTHORIZED = { error: { code: "UNAUTHORIZED", message: "Missing or invalid partner credential." } };
const ROUTE_NOT_FOUND = { error: { code: "NOT_FOUND", message: "Not found." } };
const INTERNAL_ERROR = { error: { code: "INTERNAL_ERROR", message: "Internal server error." } };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// Accept a caller's request ID only if it is short and plain, otherwise mint one.
function requestIdFor(request: Request): string {
  const incoming = request.headers.get("x-request-id");
  return incoming && /^[\w.:-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
}

// Returns the arguments if the body is a single tools/call for our tool, read from a copy of the request.
async function peekToolArgs(request: Request): Promise<{ args: unknown } | null> {
  try {
    const msg = (await request.clone().json()) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    return msg?.method === "tools/call" && msg.params?.name === TOOL_NAME ? { args: msg.params.arguments } : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const started = Date.now();
    const requestId = requestIdFor(request);
    const line: Partial<LogLine> = { request_id: requestId };
    let result: CoreResult | undefined;

    // Adds x-request-id and writes the log line once the response body has been fully sent.
    // The log is written exactly once: from flush() before the stream closes on the normal path, or after
    // the pipe fails if the client disconnects. waitUntil keeps the Worker alive for either case.
    const finish = (res: Response): Response => {
      let logged: Promise<void> | undefined;
      const log = () =>
        (logged ??= (async () => {
          if (result) Object.assign(line, fieldsFromResult(result), { order_ref_hash: await orderRefHash(result.order_ref) });
          const outcome = res.status >= 400 || line.error_code || line.failure_point ? "error" : "ok";
          writeLog({ request_id: requestId, ...EMPTY_FIELDS, ...line, outcome, status: res.status, duration_ms: Date.now() - started });
        })());
      let body: ReadableStream | null = null;
      if (res.body) {
        const { readable, writable } = new TransformStream({ flush: log });
        const piped = res.body.pipeTo(writable).catch(() => {
          if (!result) line.failure_point ??= "client_closed";
        });
        ctx.waitUntil(piped.then(log));
        body = readable;
      } else {
        ctx.waitUntil(log());
      }
      const out = new Response(body, res);
      out.headers.set("x-request-id", requestId);
      return out;
    };

    try {
      if (new URL(request.url).pathname !== MCP_ROUTE) return finish(json(404, ROUTE_NOT_FOUND));

      const partner = await authenticate(request, env);
      if (!partner) {
        Object.assign(line, { error_code: "UNAUTHORIZED", failure_point: "auth" });
        return finish(json(401, UNAUTHORIZED, { "www-authenticate": "Bearer" }));
      }
      line.partner_id = partner.partner_id;

      const call = await peekToolArgs(request);
      if (call) {
        line.tool = TOOL_NAME;
        // The SDK rejects bad arguments with this same schema before our handler runs; mirror that in the log.
        if (!OrderStatusInput.safeParse(call.args).success) {
          Object.assign(line, { error_code: "INVALID_INPUT", failure_point: "validation" });
        }
      }

      const deps = {
        partner,
        origin: createOrigin(env),
        requestId,
        timeoutMs: parseTimeout(env.ORIGIN_TIMEOUT_MS),
        onResult: (r: CoreResult) => void (result = r),
      };
      const handler = createMcpHandler(() => buildServer(deps), { route: MCP_ROUTE });
      return finish(await handler(request, env, ctx));
    } catch (err) {
      // A malformed PARTNERS value is a server misconfiguration. Never log the error message itself.
      const isConfig = err instanceof ConfigError;
      Object.assign(line, { error_code: "INTERNAL_ERROR", failure_point: isConfig ? "config" : null });
      console.error(JSON.stringify({ request_id: requestId, error: isConfig ? "invalid_partners_config" : "unexpected_error" }));
      return finish(json(500, INTERNAL_ERROR));
    }
  },
} satisfies ExportedHandler<Env>;
