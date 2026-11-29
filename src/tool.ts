import { McpServer } from "@modelcontextprotocol/server";
import type { Partner } from "./auth";
import { errorBody, getOrderStatus, OrderStatusInput, OrderStatusOutput, type CoreResult } from "./core";
import type { OrderOrigin } from "./origin";

export const TOOL_NAME = "get_order_status";

export interface Deps {
  partner: Partner;
  origin: OrderOrigin;
  requestId: string;
  timeoutMs: number;
  // Lets the fetch handler log the outcome without the tool knowing about logging.
  onResult: (result: CoreResult) => void;
}

// Called once per request by createMcpHandler, so every server instance is bound to one partner.
export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "sarathi-order-status", version: "0.1.0" });

  server.registerTool(
    TOOL_NAME,
    {
      title: "Get order status",
      description:
        "Look up the delivery status of a Sarathi order for a shopper. Requires the order reference " +
        "(format SRT- followed by 8 digits) and the last 4 digits of the shopper's phone number. " +
        "Returns status, carrier, estimated delivery date and last update time. Read-only.",
      // The SDK validates arguments against this schema before the handler runs.
      inputSchema: OrderStatusInput,
      outputSchema: OrderStatusOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      const result = await getOrderStatus(args, deps);
      deps.onResult(result);
      if (result.ok) {
        const { order_ref, status, carrier, estimated_delivery, last_update } = result.data;
        const eta = estimated_delivery ? `, estimated delivery ${estimated_delivery}` : "";
        const text = `Order ${order_ref} is ${status} with ${carrier}${eta} (last update ${last_update}).`;
        return { content: [{ type: "text", text }], structuredContent: result.data };
      }
      // No structuredContent on errors: strict clients check it against outputSchema even when isError is set.
      return { isError: true, content: [{ type: "text", text: JSON.stringify(errorBody(result.code)) }] };
    },
  );

  return server;
}
