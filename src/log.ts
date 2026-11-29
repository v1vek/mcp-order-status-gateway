import { sha256Hex } from "./auth";
import type { CoreResult, FailurePoint, NotFoundReason } from "./core";

export interface LogLine {
  request_id: string;
  status: number;
  partner_id: string | null;
  tool: string | null;
  outcome: "ok" | "error";
  error_code: string | null;
  failure_point: FailurePoint | "auth" | "config" | "client_closed" | null;
  not_found_reason: NotFoundReason | null;
  order_ref_hash: string | null;
  duration_ms: number;
}

// Shopper data, keys and headers never reach this module; order_ref is logged only as a short hash.
export async function orderRefHash(orderRef: string | null): Promise<string | null> {
  return orderRef ? (await sha256Hex(orderRef)).slice(0, 12) : null;
}

export function fieldsFromResult(result: CoreResult) {
  if (result.ok) return { outcome: "ok" as const, error_code: null, failure_point: null, not_found_reason: null };
  return {
    outcome: "error" as const,
    error_code: result.code,
    failure_point: result.failure_point,
    not_found_reason: result.not_found_reason ?? null,
  };
}

// Fixes the key order of the log line; every field is present even when null.
export const EMPTY_FIELDS = {
  partner_id: null, tool: null, outcome: null, error_code: null, failure_point: null, not_found_reason: null,
  order_ref_hash: null, status: null, duration_ms: null,
} as const;

export function writeLog(line: LogLine): void {
  console.log(JSON.stringify(line));
}
