# Changelog

Changes to the open packages: `@thewavly/sdk`, `@thewavly/mcp`, `@thewavly/verify`, `@thewavly/guard` and `@thewavly/merchant` on npm, `thewavly` on PyPI, and `io.github.rudraswami/wavly` on the MCP Registry.

## 0.6.0

For purchases paid by card or bank as well as UPI, and for whole carts.

**Fixed**

- Python Guard (`thewavly.guard`) takes a cart: `items`, a list of `{"item", "item_id", "quantity"}`. It used to block every cart as unreadable. One unreadable line still blocks the whole order.
- Go and Java can redeem a payment token in any supported currency. Their functions always sent INR, so an approval in dollars or euros could not be redeemed. Use `Redeem` in Go and the new `redeemPaymentToken(baseUrl, token, details)` in Java. The older functions are unchanged and are for rupees.
- MCP server: when the user's words give an amount in another currency and the agent leaves `currency` out, `wavly_create_mandate` asks for it. It used to record "$200" as ₹200.
- MCP server: when the user's words give an amount for each day, week or month and the agent leaves `budget_period` out, `wavly_create_mandate` asks which was meant. It used to record "$300 a week" as one total.
- Guard: a UPI request no longer matches a purchase checked in another currency, offline as well as on the server.
- MCP server: the watch report shows each currency's total on its own. It used to show dollars with a rupee sign.

**Added**

- MCP server and its sandbox: `budget_period` (`day`, `week` or `month`) and `time_zone` on `wavly_create_mandate`, for a budget that starts again. Without them a budget is one total, as before.
- `@thewavly/merchant`: TypeScript types for every entry point, and `stripeGateway` with `paymentFromStripe`. The Stripe connection is tested against a stand-in for Stripe's API, not a live account.
- Carts: `items` in the MCP server's `wavly_check_purchase`, in Guard's purchase mapping and in the types. A mandate can list 50 items instead of 20. In the TypeScript types, `purchase.item` is now optional, because a cart sends `items` instead.
- `comparePaymentRequest` in the types and `compare_payment_request` in Python also take what a card or other payment page shows: amount, currency and seller.
- The local sandbox accepts card and bank payees for purchases in rupees. An entry with an `@` must still be a UPI address.
- Go and Java: `ReleasePaymentToken` / `releasePaymentToken` gives the user's approval back when a charge fails. Go also has `CompareCheckout`, and Java's `comparePaymentRequest` takes card details.
- Python: the package is marked as typed (`py.typed`), so mypy and editors read its types.

## 0.5.0

**Fixed**

- An approval that ended (its hold ran out, or it was released, declined or stopped) no longer passes `compareUpiRequest` (`compare_upi_request` in Python, `CompareUpiRequest` in Go), even if its first answer was `proceed`. Update if you compare UPI requests with these functions.
- Python: `thewavly.__version__` states the installed version. In 0.4.3 it said 0.4.1.
- MCP server: amounts that are too large or smaller than one minor unit are refused instead of being rounded, and valid two-decimal amounts are no longer refused because of floating-point error.

**`@thewavly/merchant`**

- Takes orders in INR, USD, EUR, GBP, AUD, CAD, SGD and AED. Give the order's `currency`; without one, it is INR as before. An approval in one currency never pays an order in another.
- `final_order` in `agentCheckout()` and `wavly.redeem()` sends the order you are about to place. If it changed after the user approved it, TheWavly refuses with `order_changed` and the payment token stays unused.
- New `@thewavly/merchant/provider-kit`: the contract for connecting any payment provider, and a test kit that runs an adapter through the cases that lose money.

**Clients**

- Redeeming a payment token takes the final `order` in JavaScript, with types, and in Python. Go has `RedeemPaymentTokenForOrder` and Java an overload of `redeemPaymentToken`.
- The local sandbox in `@thewavly/mcp` compares IBANs with or without spaces, and asks, instead of stopping, when a name differs only in its accents. The hosted API does the same.

Amounts stay in the currency's smallest unit in the fields named `amount_paise`.

## 0.4.3

Clarifies the Guard package, Python SDK and MCP bundle descriptions, and the README boundaries around submitted checks, checkout enforcement and the unsigned keyless sandbox.

Aligns npm, Python, MCP server, bundle and registry metadata to 0.4.3; the registry entry points to @thewavly/mcp 0.4.3.

## 0.4.2 (MCP Registry entry only)

- The MCP Registry entry `io.github.rudraswami/wavly` also lists TheWavly's hosted server, `https://thewavly.com/mcp` (Streamable HTTP), so clients and directories that read the registry can connect to a URL instead of installing a package. It has the same four tools as `@thewavly/mcp`. Without a key it is practice: purchases are compared on TheWavly's server and not stored. An optional `Authorization: Bearer` key gives recorded, signed checks, and an optional `X-Wavly-Mode: watch` header matches the package's `WAVLY_MODE`.
- No new npm or PyPI packages: the entry still points at `@thewavly/mcp` 0.4.1, and every package stays at 0.4.1.

## 0.4.1

- TypeScript types for `@thewavly/sdk` and `@thewavly/guard`. A strict TypeScript project, such as a Next.js or Vercel AI SDK app, could not import either package before (TS7016, no declaration file). `guardFunction` keeps the wrapped function's argument and result types, and returns the result or a refusal (`{ ordered: false, decision, message }`).
- The MCP server says it is in sandbox mode only when it really runs the local sandbox.
- The MCP Registry entry now points at the `@thewavly/mcp` npm package. The Claude Desktop bundle for 0.4.0 stays on the GitHub release `mcpb-0.4.0`.
- Published from GitHub Actions through npm trusted publishing, with provenance, instead of a long-lived npm token.
- No change to the Python package's behaviour; its version moves to 0.4.1 with the others.

## 0.4.0

Released 25 December 2026. The first release of all five npm packages, the Python package and the MCP Registry entry from this repository.
