import { z } from "zod";
import type { Partner } from "./auth";
import { ORDER_STATUSES, type OrderOrigin, type OriginOrder } from "./origin";

export const OrderStatusInput = z.strictObject({
  order_ref: z.string().regex(/^SRT-[0-9]{8}$/),
  phone_last4: z.string().regex(/^[0-9]{4}$/),
});

export const OrderStatusOutput = z.strictObject({
  order_ref: z.string(),
  status: z.enum(ORDER_STATUSES),
  carrier: z.string(),
  estimated_delivery: z.iso.date().nullable(),
  last_update: z.iso.datetime({ offset: true }),
});
export type OrderStatus = z.infer<typeof OrderStatusOutput>;

export type CoreErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "ORIGIN_TIMEOUT" | "ORIGIN_ERROR";
export type FailurePoint = "validation" | "scope" | "origin_timeout" | "origin_error";
// Internal only: logged for operators, never returned to callers.
export type NotFoundReason = "missing" | "out_of_scope" | "verification_failed";

export const ERROR_MESSAGES: Record<CoreErrorCode, string> = {
  INVALID_INPUT: "Invalid input: order_ref must look like SRT-12345678 and phone_last4 must be 4 digits.",
  NOT_FOUND: "No matching order found.",
  ORIGIN_TIMEOUT: "The order service did not respond in time. Please try again later.",
  ORIGIN_ERROR: "The order service is unavailable. Please try again later.",
};

// The only error shape callers ever see: a code and a fixed message, no internal fields.
export const errorBody = (code: CoreErrorCode) => ({ error: { code, message: ERROR_MESSAGES[code] } });

export interface CoreFailure {
  ok: false;
  order_ref: string | null;
  code: CoreErrorCode;
  failure_point: FailurePoint;
  not_found_reason?: NotFoundReason;
}
export type CoreResult = { ok: true; order_ref: string; data: OrderStatus } | CoreFailure;

export interface CoreDeps {
  partner: Partner;
  origin: OrderOrigin;
  requestId: string;
  timeoutMs: number;
}

export const DEFAULT_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 10_000;

export function parseTimeout(raw: string | undefined): number {
  const ms = Number(raw);
  return ms >= 1 && ms <= MAX_TIMEOUT_MS ? ms : DEFAULT_TIMEOUT_MS;
}

const lastFourDigits = (phone: string) => phone.replace(/\D/g, "").slice(-4);

export async function getOrderStatus(input: unknown, deps: CoreDeps): Promise<CoreResult> {
  const parsed = OrderStatusInput.safeParse(input);
  if (!parsed.success) return { ok: false, order_ref: null, code: "INVALID_INPUT", failure_point: "validation" };
  const { order_ref, phone_last4 } = parsed.data;
  const fail = (code: CoreErrorCode, failure_point: FailurePoint): CoreFailure => ({ ok: false, order_ref, code, failure_point });

  let record: OriginOrder | null;
  try {
    const signal = AbortSignal.timeout(deps.timeoutMs);
    // Racing the signal enforces the timeout even if an origin implementation ignores it.
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    record = await Promise.race([deps.origin.getOrder(order_ref, { signal, requestId: deps.requestId }), aborted]);
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return timedOut ? fail("ORIGIN_TIMEOUT", "origin_timeout") : fail("ORIGIN_ERROR", "origin_error");
  }

  // Callers get one identical NOT_FOUND for all three cases; only the log sees the reason.
  const notFound = (not_found_reason: NotFoundReason): CoreFailure => ({
    ...fail("NOT_FOUND", "scope"),
    not_found_reason,
  });
  if (!record || record.order_ref !== order_ref) return notFound("missing");
  if (!deps.partner.retailers.includes(record.retailer_id)) return notFound("out_of_scope");
  if (typeof record.shopper_phone !== "string" || lastFourDigits(record.shopper_phone) !== phone_last4) {
    return notFound("verification_failed");
  }

  // Allow-list: pick the public fields, never delete from the origin record.
  const picked = OrderStatusOutput.safeParse({
    order_ref: record.order_ref,
    status: record.status,
    carrier: record.carrier,
    estimated_delivery: record.estimated_delivery,
    last_update: record.last_update,
  });
  if (!picked.success) return fail("ORIGIN_ERROR", "origin_error");
  return { ok: true, order_ref, data: picked.data };
}
