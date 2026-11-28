export const ORDER_STATUSES = [
  "placed",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "returned",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

// Mirrors an upstream record, including personal data that must never leave the Worker.
export interface OriginOrder {
  order_ref: string;
  retailer_id: string;
  status: OrderStatus;
  carrier: string;
  estimated_delivery: string | null;
  last_update: string;
  shopper_name: string;
  shopper_phone: string;
  shopper_email: string;
  shipping_address: string;
}

export interface OrderOrigin {
  getOrder(orderRef: string, opts: { signal: AbortSignal; requestId: string }): Promise<OriginOrder | null>;
}

export class OriginError extends Error {}

export const HUNG_ORDER_REF = "SRT-00000408";
export const FAILING_ORDER_REF = "SRT-00000500";

const order = (
  n: number,
  order_ref: string,
  retailer_id: string,
  status: OrderStatus,
  carrier: string,
  estimated_delivery: string | null,
  last_update: string,
): Readonly<OriginOrder> =>
  Object.freeze({
    order_ref,
    retailer_id,
    status,
    carrier,
    estimated_delivery,
    last_update,
    shopper_name: `Test Shopper ${n}`,
    shopper_phone: `+91 90000 0000${n}`,
    shopper_email: `shopper${n}@example.com`,
    shipping_address: `${n} Example Street, Test City 000000`,
  });

export const MOCK_ORDERS: readonly Readonly<OriginOrder>[] = [
  order(1, "SRT-10000001", "R1", "shipped", "Example Express", "2026-12-02", "2026-11-28T09:15:00Z"),
  order(2, "SRT-10000002", "R1", "delivered", "Example Express", "2026-11-25", "2026-11-25T16:40:00Z"),
  order(3, "SRT-20000001", "R2", "out_for_delivery", "Sample Logistics", "2026-11-28", "2026-11-28T07:05:00Z"),
  order(4, "SRT-20000002", "R2", "cancelled", "Sample Logistics", null, "2026-11-26T11:20:00Z"),
  order(5, "SRT-30000001", "R3", "packed", "Demo Couriers", "2026-12-04", "2026-11-27T18:30:00Z"),
  order(6, "SRT-30000002", "R3", "returned", "Demo Couriers", null, "2026-11-24T13:00:00Z"),
];

export class MockOrderOrigin implements OrderOrigin {
  private readonly orders = new Map(MOCK_ORDERS.map((o) => [o.order_ref, o]));

  async getOrder(orderRef: string, { signal }: { signal: AbortSignal; requestId: string }): Promise<OriginOrder | null> {
    signal.throwIfAborted();
    if (orderRef === HUNG_ORDER_REF) {
      // Simulates a hung upstream: settles only when the caller aborts.
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (orderRef === FAILING_ORDER_REF) throw new OriginError("Upstream returned HTTP 500");
    const found = this.orders.get(orderRef);
    return found ? structuredClone(found) : null;
  }
}

// Production would return an HTTP client for the real order API (reached via Cloudflare Tunnel),
// reading its URL and Access service token from env.
export function createOrigin(_env: Env): OrderOrigin {
  return new MockOrderOrigin();
}
