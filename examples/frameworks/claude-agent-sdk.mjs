// TheWavly Guard with the Claude Agent SDK (package "@anthropic-ai/claude-agent-sdk"). The shop's order tool runs in an
// in-process MCP server, and its handler is guarded, so Claude cannot pay without a proceed from TheWavly, whatever it was told.
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { guardFunction } from "@thewavly/guard";
import { cartPurchase } from "./shop.mjs";

export function shopServer({ wavly, mandate, shop }) {
  const placeOrder = guardFunction(({ cart_id }) => shop.placeOrder(cart_id), {
    wavly, mandate, name: "place_order", purchase: cartPurchase(shop), reference: order => order.order_id,
  });
  return createSdkMcpServer({ name: "shop", tools: [
    tool("place_order", "Place the order for a cart and pay for it.", { cart_id: z.string().describe("The cart to order") },
      async ({ cart_id }) => ({ content: [{ type: "text", text: JSON.stringify(await placeOrder({ cart_id })) }] }),
      { annotations: { destructiveHint: true } }),
  ] });
}

// Use it:
//   for await (const m of query({ prompt, options: { mcpServers: { shop: shopServer({ wavly, mandate, shop }) },
//                                                    allowedTools: ["mcp__shop__place_order"] } })) { … }
