import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OrderStatusOutput } from "../src/core";
import worker from "../src/index";
import { MOCK_ORDERS, MockOrderOrigin } from "../src/origin";

const KEY_A = "pk_test_partner_a_7f3k";
const KEY_B = "pk_test_partner_b_9q2m";
const URL_MCP = "http://localhost/mcp";
const R1_ORDER = MOCK_ORDERS.find((o) => o.order_ref === "SRT-10000001")!;
const EXPECTED_R1 = {
  order_ref: R1_ORDER.order_ref,
  status: R1_ORDER.status,
  carrier: R1_ORDER.carrier,
  estimated_delivery: R1_ORDER.estimated_delivery,
  last_update: R1_ORDER.last_update,
};

type Era = "2025" | "2026-07-28";
interface RpcReply {
  result?: { content: { type: string; text: string }[]; structuredContent?: unknown; isError?: boolean; tools?: unknown[] };
  error?: unknown;
}

// Builds a raw JSON-RPC POST in either protocol form; the server decides by the envelope.
function rpcRequest(method: string, params: Record<string, unknown>, opts: { key?: string | null; era?: Era; headers?: Record<string, string> } = {}) {
  const { key = KEY_A, era = "2025" } = opts;
  // Real clients always send Host; the SDK's DNS-rebinding check requires it for localhost.
  const headers: Record<string, string> = { host: "localhost", "content-type": "application/json", ...opts.headers };
  if (key !== null) headers.authorization = `Bearer ${key}`;
  if (era === "2025") {
    headers.accept = "application/json, text/event-stream";
  } else {
    headers.accept = "application/json";
    headers["mcp-protocol-version"] = era;
    headers["mcp-method"] = method;
    if (typeof params.name === "string") headers["mcp-name"] = params.name;
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": era,
        "io.modelcontextprotocol/clientInfo": { name: "http-test", version: "0.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }
  return new Request(URL_MCP, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

// 2025 replies arrive as SSE (one `data:` line per message); 2026-07-28 replies are plain JSON.
async function readRpc(res: Response): Promise<{ text: string; rpc: RpcReply }> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return { text, rpc: JSON.parse(text) };
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  return { text, rpc: JSON.parse(data.at(-1)!) };
}

// Tool errors arrive as isError with the JSON error body as the only text content.
function toolError(rpc: RpcReply): unknown {
  expect(rpc.result?.isError).toBe(true);
  expect(rpc.result?.structuredContent).toBeUndefined();
  return JSON.parse(rpc.result!.content[0]!.text);
}

async function callTool(args: unknown, opts: { key?: string; era?: Era; headers?: Record<string, string> } = {}) {
  const res = await exports.default.fetch(rpcRequest("tools/call", { name: "get_order_status", arguments: args }, opts));
  return { res, ...(await readRpc(res)) };
}

let originSpy: MockInstance<MockOrderOrigin["getOrder"]>;
let logSpy: MockInstance<typeof console.log>;
const logLines = () =>
  logSpy.mock.calls.map(([arg]) => String(arg)).filter((s) => s.startsWith("{")).map((s) => JSON.parse(s));

beforeEach(() => {
  originSpy = vi.spyOn(MockOrderOrigin.prototype, "getOrder");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// A real SDK client over Streamable HTTP, routed into the Worker under test.
async function connectClient(mode: "legacy" | { pin: string }) {
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    requestInit: { headers: { authorization: `Bearer ${KEY_A}` } },
    fetch: (url, init) => {
      const req = new Request(url, init);
      req.headers.set("host", "localhost");
      return exports.default.fetch(req);
    },
  });
  const client = new Client({ name: "http-test", version: "0.0.0" }, { versionNegotiation: { mode } });
  await client.connect(transport);
  return client;
}

// Strict clients (MCP Inspector, for one) check any structuredContent against the
// tool's outputSchema, even on error results, so error results must not carry it.
function assertStrictClientAccepts(result: { structuredContent?: unknown }) {
  if (result.structuredContent === undefined) return;
  const check = OrderStatusOutput.safeParse(result.structuredContent);
  if (!check.success) throw new Error(`structuredContent does not match outputSchema: ${check.error.message}`);
}

describe.each([
  ["2025 (initialize)", "legacy" as const],
  ["2026-07-28", { pin: "2026-07-28" }],
])("MCP SDK client, %s", (_label, mode) => {
  it("success: structuredContent matches outputSchema", async () => {
    const client = await connectClient(mode);
    const result = await client.callTool({ name: "get_order_status", arguments: { order_ref: R1_ORDER.order_ref, phone_last4: "0001" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(EXPECTED_R1);
    assertStrictClientAccepts(result);
    await client.close();
  });

  it.each([
    ["NOT_FOUND", "SRT-13234231", "No matching order found."],
    ["ORIGIN_TIMEOUT", "SRT-00000408", "The order service did not respond in time. Please try again later."],
    ["ORIGIN_ERROR", "SRT-00000500", "The order service is unavailable. Please try again later."],
  ])("%s: isError with the JSON error body as text, accepted by a strict client", async (code, order_ref, message) => {
    const client = await connectClient(mode);
    const result = await client.callTool({ name: "get_order_status", arguments: { order_ref, phone_last4: "0001" } });
    expect(result.isError).toBe(true);
    assertStrictClientAccepts(result);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ error: { code, message } }) }]);
    await client.close();
  });
});

describe("authentication (T2)", () => {
  it.each([
    ["missing header", null],
    ["wrong key", "pk_test_wrong"],
    ["empty Bearer value", ""],
  ])("%s -> 401 UNAUTHORIZED before MCP or the origin runs", async (_label, key) => {
    const res = await exports.default.fetch(
      rpcRequest("tools/call", { name: "get_order_status", arguments: { order_ref: "SRT-10000001", phone_last4: "0001" } }, { key }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "UNAUTHORIZED", message: "Missing or invalid partner credential." } });
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(originSpy).not.toHaveBeenCalled();
    expect(logLines()).toEqual([expect.objectContaining({ status: 401, outcome: "error", error_code: "UNAUTHORIZED", failure_point: "auth", partner_id: null })]);
  });

  it("returns HTTP 500 with a generic body when PARTNERS is malformed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = createExecutionContext();
    const req = rpcRequest("tools/list", {}) as Parameters<typeof worker.fetch>[0];
    const res = await worker.fetch(req, { ...env, PARTNERS: "{not json" }, ctx);
    await res.text();
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("not json");
    expect(logLines()).toEqual([expect.objectContaining({ status: 500, error_code: "INTERNAL_ERROR", failure_point: "config" })]);
  });
});

describe("MCP tools/call through the Worker", () => {
  it.each<Era>(["2025", "2026-07-28"])("T1 (%s protocol): returns the five allow-listed fields", async (era) => {
    const { res, rpc } = await callTool({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, { era, headers: { "x-request-id": "trace-123" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("trace-123");
    expect(rpc.result?.isError).toBeFalsy();
    expect(rpc.result?.structuredContent).toEqual(EXPECTED_R1);
    expect(rpc.result?.content[0]?.text).toContain("SRT-10000001 is shipped");
    expect(originSpy).toHaveBeenCalledWith(R1_ORDER.order_ref, { signal: expect.any(AbortSignal), requestId: "trace-123" });
  });

  it("T3: cross-partner lookup returns the same result as a non-existent order", async () => {
    const cross = await callTool({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, { key: KEY_B });
    const missing = await callTool({ order_ref: "SRT-99999999", phone_last4: "0001" }, { key: KEY_B });
    const notFound = { error: { code: "NOT_FOUND", message: "No matching order found." } };
    expect(toolError(cross.rpc)).toEqual(notFound);
    expect(cross.rpc).toEqual(missing.rpc);
    expect(cross.text).not.toContain("out_of_scope");
    expect(logLines().map((l) => l.not_found_reason)).toEqual(["out_of_scope", "missing"]);
  });

  it("T8: wrong phone_last4 returns the same result as T3", async () => {
    const wrongPhone = await callTool({ order_ref: R1_ORDER.order_ref, phone_last4: "9999" });
    const cross = await callTool({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, { key: KEY_B });
    expect(wrongPhone.rpc).toEqual(cross.rpc);
    expect(logLines()[0]).toMatchObject({ error_code: "NOT_FOUND", not_found_reason: "verification_failed" });
  });

  it.each([
    { order_ref: "12345", phone_last4: "0001" },
    { order_ref: "SRT-10000001", phone_last4: "abcd" },
    { order_ref: "SRT-10000001", phone_last4: "0001", extra: true },
  ])("T4: SDK schema rejects %j before the origin is called", async (args) => {
    const { rpc } = await callTool(args);
    expect(rpc.result?.isError).toBe(true);
    expect(originSpy).not.toHaveBeenCalled();
    expect(logLines()[0]).toMatchObject({ tool: "get_order_status", outcome: "error", error_code: "INVALID_INPUT", failure_point: "validation" });
  });

  it("T5: a hung origin returns ORIGIN_TIMEOUT in under a second", async () => {
    const started = Date.now();
    const { rpc } = await callTool({ order_ref: "SRT-00000408", phone_last4: "0001" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(toolError(rpc)).toMatchObject({ error: { code: "ORIGIN_TIMEOUT" } });
  });

  it("T6: the raw response for a failing origin leaks no origin detail", async () => {
    const { text, rpc } = await callTool({ order_ref: "SRT-00000500", phone_last4: "0001" });
    expect(toolError(rpc)).toMatchObject({ error: { code: "ORIGIN_ERROR" } });
    for (const leak of ["Upstream", "http", "stack", "OriginError", "    at "]) expect(text).not.toContain(leak);
  });

  it("T7: no personal data in the response; log line has no phone_last4 or raw order_ref", async () => {
    const { text } = await callTool({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" });
    for (const v of ["shopper_", "shipping_address", "retailer_id", R1_ORDER.shopper_name, R1_ORDER.shopper_phone, R1_ORDER.shopper_email]) {
      expect(text).not.toContain(v);
    }
    const [line, ...rest] = logLines();
    expect(rest).toEqual([]);
    expect(line).toEqual({
      request_id: expect.any(String),
      status: 200,
      partner_id: "partner-a",
      tool: "get_order_status",
      outcome: "ok",
      error_code: null,
      failure_point: null,
      not_found_reason: null,
      order_ref_hash: expect.stringMatching(/^[0-9a-f]{12}$/),
      duration_ms: expect.any(Number),
    });
    const raw = JSON.stringify(logSpy.mock.calls);
    for (const v of [R1_ORDER.order_ref, "0001", "phone", KEY_A, "Bearer"]) expect(raw).not.toContain(v);
  });

  it("writes the log line even when the client disconnects mid-stream", async () => {
    const res = await exports.default.fetch(
      rpcRequest("tools/call", { name: "get_order_status", arguments: { order_ref: "SRT-00000408", phone_last4: "0001" } }),
    );
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await res.body!.cancel();
    await vi.waitFor(() => expect(logLines()).toEqual([expect.objectContaining({ outcome: "error", failure_point: "client_closed" })]));
  });

  it("tools/list advertises a strict input schema and the output schema", async () => {
    const { rpc } = await readRpc(await exports.default.fetch(rpcRequest("tools/list", {})));
    expect(rpc.result?.tools).toEqual([
      expect.objectContaining({
        name: "get_order_status",
        inputSchema: expect.objectContaining({ additionalProperties: false, required: ["order_ref", "phone_last4"] }),
        outputSchema: expect.objectContaining({ type: "object" }),
        annotations: expect.objectContaining({ readOnlyHint: true }),
      }),
    ]);
  });

  it("returns 404 with x-request-id for other paths", async () => {
    const res = await exports.default.fetch("http://localhost/other");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    await res.text();
  });
});
