// TheWavly Guard with Mastra (package "@mastra/core"). The tool's execute is guarded, so the agent cannot pay without a
// proceed from TheWavly, whatever it was told.
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { guardFunction } from "@thewavly/guard";
import { cartPurchase } from "./shop.mjs";

export function placeOrderTool({ wavly, mandate, shop }) {
  const placeOrder = guardFunction(({ cart_id }) => shop.placeOrder(cart_id), {
    wavly, mandate, name: "place_order", purchase: cartPurchase(shop), reference: order => order.order_id,
  });
  return createTool({
    id: "place_order",
    description: "Place the order for a cart and pay for it.",
    inputSchema: z.object({ cart_id: z.string().describe("The cart to order") }),
    execute: ({ cart_id }) => placeOrder({ cart_id }),
  });
}

// Use it:  new Agent({ id: "shopper", name: "Shopper", instructions, model, tools: { place_order: placeOrderTool({ wavly, mandate, shop }) } })
