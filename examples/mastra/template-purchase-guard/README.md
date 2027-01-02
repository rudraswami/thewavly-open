# Purchase Checkout Guard

This Mastra template shows how to place an application-owned purchase check around a simulated checkout tool. It checks an unchanged approved cart, extra fees that need customer approval, and an unapproved seller that stops the call. The demo never issues a payment.

## Why we built this

An AI agent may correctly understand a shopper's request but choose a more expensive cart or a seller they never approved. A prompt alone cannot guarantee the application's payment policy. This example uses Mastra tools, a workflow and an optional agent with TheWavly Guard in enforce mode. Only calls routed through the configured wrapper are covered; other tools and direct checkout calls bypass the check.

## Demo

The workflow runs in Mastra Studio and can be connected to a client via the [Mastra Client SDK](https://mastra.ai/docs/server/mastra-client). Try the three cart IDs: `approved` (under ₹500), `extra-fees` (₹561 with fees), and `wrong-seller` (a different payee). In the key-free CLI demo, a separate local fixture simulates customer approval before retrying the same cart. This method is not model-callable or an approval endpoint.

The mock Wavly API, carts, model-independent workflow, and order history are fictional. No live API requests, model calls, or payments are made by the CLI. The optional agent can invoke an actual OpenAI model if configured.

## Prerequisites

- Node.js 22 or later
- [OpenAI API key](https://platform.openai.com/api-keys) only if trying the optional model-driven agent; the workflow does not need it.

## Quickstart 🚀

1. **Clone the template**: once accepted into the Mastra template directory, run `npx create-mastra@latest --template purchase-guard`. Before acceptance, run these commands in the local template directory:
   ```sh
   npm install
   npm run demo
   npm test
   npm run typecheck
   ```
2. **Add optional API key**: copy `.env.example` to `.env` only for the optional agent.
3. **Start the dev server**: run `npm run dev` and open [localhost:4111](http://localhost:4111). In the Workflows tab, run the checkout workflow using one of the three cart IDs. An ask remains pending until an independent approval is simulated in the CLI; no real approval link is used.

## Making it yours

Replace the mock backend with a real server-side cart source and a TheWavly client configured with a test key and a real shopper-created mandate. The mandate is derived from trusted application context, not agent input. Keep customer approval separate from model tools, preserve guard state for pending approvals, and implement merchant-side authorization, idempotency and reconciliation before issuing real payments. The wrapper re-reads the application's purchase snapshot before executing; it is not a substitute for atomic validation at a merchant's final payment boundary. The in-memory demo is intentionally not a production authorization or persistence system.

See the published [JavaScript SDK and Guard examples](https://github.com/rudraswami/thewavly-open/tree/main/examples/frameworks) for framework integrations.

## About Mastra templates

[Mastra templates](https://mastra.ai/templates) are ready-to-use projects that show off what you can build; clone one, poke around and make it yours. Accepted templates live in the [Mastra monorepo](https://github.com/mastra-ai/mastra) and are automatically synced to standalone repositories for easier cloning.

Want to contribute? See [CONTRIBUTING.md](./CONTRIBUTING.md).
