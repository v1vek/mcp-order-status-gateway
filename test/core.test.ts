import { afterEach, describe, expect, it, vi } from "vitest";
import type { Partner } from "../src/auth";
import { errorBody, getOrderStatus, parseTimeout, type CoreDeps, type CoreResult } from "../src/core";
import { MOCK_ORDERS, MockOrderOrigin, OriginError, type OrderOrigin, type OriginOrder } from "../src/origin";

const PARTNER_A: Partner = { partner_id: "partner-a", retailers: ["R1", "R2"] };
const PARTNER_B: Partner = { partner_id: "partner-b", retailers: ["R3"] };
const R1_ORDER = MOCK_ORDERS.find((o) => o.retailer_id === "R1")!;
const SHOPPER_KEYS = ["shopper_name", "shopper_phone", "shopper_email", "shipping_address", "retailer_id"];

function spyOrigin(impl: OrderOrigin = new MockOrderOrigin()) {
  return { getOrder: vi.fn<OrderOrigin["getOrder"]>((ref, opts) => impl.getOrder(ref, opts)) };
}

function deps(partner: Partner, origin: OrderOrigin = spyOrigin(), timeoutMs = 200): CoreDeps {
  return { partner, origin, requestId: "req-test", timeoutMs };
}

// What a caller would receive for a failure: internal fields are never part of it.
function responseBody(result: CoreResult) {
  if (result.ok) throw new Error("expected a failure result");
  return errorBody(result.code);
}

afterEach(() => vi.restoreAllMocks());

describe("getOrderStatus", () => {
  it("T1: returns exactly the five allow-listed fields for an in-scope order", async () => {
    const origin = spyOrigin();
    const result = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, deps(PARTNER_A, origin));

    expect(result).toEqual({
      ok: true,
      order_ref: R1_ORDER.order_ref,
      data: {
        order_ref: R1_ORDER.order_ref,
        status: R1_ORDER.status,
        carrier: R1_ORDER.carrier,
        estimated_delivery: R1_ORDER.estimated_delivery,
        last_update: R1_ORDER.last_update,
      },
    });
    if (!result.ok) throw new Error("expected success");
    expect(Object.keys(result.data).sort()).toEqual(
      ["carrier", "estimated_delivery", "last_update", "order_ref", "status"],
    );
    expect(origin.getOrder).toHaveBeenCalledOnce();
    expect(origin.getOrder).toHaveBeenCalledWith(R1_ORDER.order_ref, {
      signal: expect.any(AbortSignal),
      requestId: "req-test",
    });
  });

  it("returns null estimated_delivery as null", async () => {
    const cancelled = MOCK_ORDERS.find((o) => o.estimated_delivery === null && o.retailer_id === "R2")!;
    const result = await getOrderStatus({ order_ref: cancelled.order_ref, phone_last4: "0004" }, deps(PARTNER_A));
    expect(result.ok && result.data.estimated_delivery).toBeNull();
  });

  it("T3: cross-partner lookup is NOT_FOUND, identical to a non-existent order", async () => {
    const crossPartner = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, deps(PARTNER_B));
    const missing = await getOrderStatus({ order_ref: "SRT-99999999", phone_last4: "0001" }, deps(PARTNER_B));

    expect(crossPartner).toMatchObject({ ok: false, code: "NOT_FOUND", not_found_reason: "out_of_scope" });
    expect(missing).toMatchObject({ ok: false, code: "NOT_FOUND", not_found_reason: "missing" });
    expect(responseBody(crossPartner)).toEqual(responseBody(missing));
    expect(responseBody(crossPartner)).toEqual({ error: { code: "NOT_FOUND", message: "No matching order found." } });
  });

  it("T8: wrong phone_last4 is NOT_FOUND, identical to the cross-partner case", async () => {
    const wrongPhone = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "9999" }, deps(PARTNER_A));
    const crossPartner = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, deps(PARTNER_B));
    expect(wrongPhone).toMatchObject({ ok: false, code: "NOT_FOUND", not_found_reason: "verification_failed" });
    expect(responseBody(wrongPhone)).toEqual(responseBody(crossPartner));
  });

  it("treats an origin record for a different order_ref as NOT_FOUND", async () => {
    const otherOrder = MOCK_ORDERS.find((o) => o.retailer_id === "R1" && o.order_ref !== R1_ORDER.order_ref)!;
    const origin: OrderOrigin = { getOrder: async () => structuredClone(otherOrder) };
    const result = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0002" }, deps(PARTNER_A, origin));
    expect(result).toMatchObject({ ok: false, code: "NOT_FOUND", not_found_reason: "missing" });
    expect(responseBody(result)).toEqual(errorBody("NOT_FOUND"));
  });

  it.each([
    ["order_ref without prefix", { order_ref: "12345", phone_last4: "0001" }],
    ["non-digit phone_last4", { order_ref: R1_ORDER.order_ref, phone_last4: "abcd" }],
    ["five-digit phone_last4", { order_ref: R1_ORDER.order_ref, phone_last4: "00001" }],
    ["lowercase prefix", { order_ref: "srt-10000001", phone_last4: "0001" }],
    ["missing phone_last4", { order_ref: R1_ORDER.order_ref }],
    ["extra key", { order_ref: R1_ORDER.order_ref, phone_last4: "0001", shopper_name: "x" }],
    ["number instead of string", { order_ref: R1_ORDER.order_ref, phone_last4: 1 }],
    ["non-object input", "SRT-10000001"],
  ])("T4: rejects %s with INVALID_INPUT before calling the origin", async (_label, input) => {
    const origin = spyOrigin();
    const result = await getOrderStatus(input, deps(PARTNER_A, origin));
    expect(result).toEqual({ ok: false, order_ref: null, code: "INVALID_INPUT", failure_point: "validation" });
    expect(origin.getOrder).not.toHaveBeenCalled();
  });

  it("T5: a hung origin returns ORIGIN_TIMEOUT within the timeout", async () => {
    const started = Date.now();
    const result = await getOrderStatus({ order_ref: "SRT-00000408", phone_last4: "0001" }, deps(PARTNER_A));
    const elapsed = Date.now() - started;

    expect(result).toMatchObject({ ok: false, code: "ORIGIN_TIMEOUT", failure_point: "origin_timeout" });
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(1000);
  });

  it("T5: times out even when the origin ignores the abort signal", async () => {
    const ignoresSignal: OrderOrigin = { getOrder: () => new Promise(() => {}) };
    const started = Date.now();
    const result = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, deps(PARTNER_A, ignoresSignal));
    expect(result).toMatchObject({ code: "ORIGIN_TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.each<[string, OrderOrigin["getOrder"]]>([
    ["throws OriginError", async () => { throw new OriginError("Upstream returned HTTP 500 from https://origin.internal/x"); }],
    ["throws a non-Error value", async () => { throw "boom"; }],
    ["returns an unknown status", async () => ({ ...R1_ORDER, status: "lost" }) as unknown as OriginOrder],
    ["returns a malformed timestamp", async () => ({ ...R1_ORDER, last_update: "yesterday" })],
    ["rejects with an AbortError", async () => { throw new DOMException("aborted", "AbortError"); }],
  ])("T6: origin that %s maps to ORIGIN_ERROR without leaking detail", async (_label, getOrder) => {
    const result = await getOrderStatus({ order_ref: R1_ORDER.order_ref, phone_last4: "0001" }, deps(PARTNER_A, { getOrder }));
    expect(result).toEqual({ ok: false, order_ref: R1_ORDER.order_ref, code: "ORIGIN_ERROR", failure_point: "origin_error" });
  });

  it("T6: the reserved failing reference maps to ORIGIN_ERROR", async () => {
    const result = await getOrderStatus({ order_ref: "SRT-00000500", phone_last4: "0001" }, deps(PARTNER_A));
    expect(result).toMatchObject({ ok: false, code: "ORIGIN_ERROR" });
    const text = JSON.stringify(result);
    for (const leak of ["Upstream", "500 ", "stack", "http"]) expect(text).not.toContain(leak);
  });

  it("T7: success results carry no personal data and core never logs", async () => {
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    for (const order of MOCK_ORDERS) {
      const partner = order.retailer_id === "R3" ? PARTNER_B : PARTNER_A;
      const phone_last4 = order.shopper_phone.slice(-4);
      const result = await getOrderStatus({ order_ref: order.order_ref, phone_last4 }, deps(partner));
      expect(result.ok).toBe(true);
      const text = JSON.stringify(result);
      for (const key of SHOPPER_KEYS) expect(text).not.toContain(key);
      for (const value of [order.shopper_name, order.shopper_phone, order.shopper_email, order.shipping_address]) {
        expect(text).not.toContain(value);
      }
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not let callers mutate the mock data", () => {
    expect(Object.isFrozen(R1_ORDER)).toBe(true);
  });
});

describe("parseTimeout", () => {
  it.each([
    [undefined, 2000],
    ["", 2000],
    ["abc", 2000],
    ["0", 2000],
    ["-5", 2000],
    ["Infinity", 2000],
    ["0.5", 2000],
    ["10001", 2000],
    ["1", 1],
    ["10000", 10000],
    ["200", 200],
    ["1500", 1500],
  ])("parseTimeout(%j) -> %d", (raw, expected) => {
    expect(parseTimeout(raw)).toBe(expected);
  });
});
