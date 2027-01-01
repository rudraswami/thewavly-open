// Runs each framework's guarded tool the way the framework calls it, without a model: a payee the user never named is
// stopped, the ₹561 cart (quoted ₹475) is held for the user, and once they approve the same call places the order.
//   npm install && WAVLY_API_KEY=sk_test_… node check.mjs
//   node check.mjs --only "Mastra,Claude Agent SDK"      # just these
// It needs a full-access test key: a restricted one cannot create the mandate, or is not shown the approval link.
// It approves on the user's behalf, so it refuses live keys. A real agent must never do that.
import assert from "node:assert/strict";
import { Wavly } from "../../sdk/js/index.mjs";
import { createShop } from "./shop.mjs";
if (!/^sk_test_/.test(process.env.WAVLY_API_KEY || "")) { console.error("Set WAVLY_API_KEY to a test key (sk_test_…)"); process.exit(2); }
const wavly = new Wavly(process.env.WAVLY_API_KEY, { baseUrl: process.env.WAVLY_BASE_URL || undefined });
const needFullKey = () => { console.error("This key is restricted. Set WAVLY_API_KEY to a full-access test key: only that can create the mandate and see the approval link"); process.exit(2); };
const mandate = async () => (await wavly.mandates.create({ instruction: "Two Oreo shakes from Demo Kitchen, up to ₹500", approved_by: "u1", rules: { items: ["Food order"], max_amount_paise: 50000, payees: ["demokitchen@okhdfc"] } })
  .catch(e => { if (e.code === "insufficient_scope") needFullKey(); throw e; })).id;
// The approval page answers 200 even when it could not record the answer, so the check itself is read back
const approve = async ({ approval_url, check_id }) => {
  const page = await fetch(approval_url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "decision=approve" });
  const { approval } = await wavly.checks.retrieve(check_id);
  assert.equal(approval?.status, "approved", "the approval was not recorded (the page answered " + page.status + ")");
};
// Each framework is loaded only when it runs, so --only needs only that framework installed
const runners = {
  "Vercel AI SDK": async ctx => { const t = (await import("./vercel-ai.mjs")).placeOrderTool(ctx); return a => t.execute(a, { toolCallId: "c1", messages: [] }); },
  "LangChain.js": async ctx => { const t = (await import("./langchain.mjs")).placeOrderTool(ctx); return async a => JSON.parse(await t.invoke(a)); },
  "OpenAI Agents JS": async ctx => {
    const { RunContext } = await import("@openai/agents"), t = (await import("./openai-agents.mjs")).placeOrderTool(ctx);
    return async a => { const r = await t.invoke(new RunContext(), JSON.stringify(a)); return typeof r === "string" ? JSON.parse(r) : r; };
  },
  "Mastra": async ctx => { const t = (await import("./mastra.mjs")).placeOrderTool(ctx); return a => t.execute(a, {}); },
  // Claude calls the tool through MCP, so this connects an MCP client to the in-process server, as the Agent SDK does
  "Claude Agent SDK": async ctx => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js"), { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = (await import("./claude-agent-sdk.mjs")).shopServer(ctx), [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "check", version: "1" });
    await Promise.all([server.instance.connect(b), client.connect(a)]);
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ["place_order"]);
    return async args => JSON.parse((await client.callTool({ name: "place_order", arguments: args })).content[0].text);
  },
};
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",").map(s => s.trim()) : null;
for (const n of only || []) if (!runners[n]) { console.error("No example called " + n + ". Choose from: " + Object.keys(runners).join(", ")); process.exit(2); }
for (const [name, make] of Object.entries(runners).filter(([n]) => !only || only.includes(n))) {
  const shop = createShop(), call = await make({ wavly, mandate: await mandate(), shop });
  const stop = await call({ cart_id: "cart_2" });
  assert.equal(stop.decision, "stop", name);
  const ask = await call({ cart_id: "cart_1" });
  assert.equal(ask.decision, "ask", name); assert.equal(shop.orders.length, 0, name);
  if (!ask.approval_url) needFullKey();
  await approve(ask);
  const done = await call({ cart_id: "cart_1" });
  assert.equal(done.order_id, "ord_1", name + " " + JSON.stringify(done)); assert.match(done.wavly.verify_url, /\/verify#/);
  assert.equal(shop.orders.length, 1, name);
  console.log("ok  " + name.padEnd(17) + " stop → ask → approved → ordered  receipt " + done.wavly.check_id);
}

// Watch mode: the same tools, with the client made in watch mode. Every order goes through, and TheWavly only records
// what it would have said.
// A check that could not be recorded is reported to onWatchError, so none may arrive.
const skipped = [];
const watching = new Wavly(process.env.WAVLY_API_KEY, { baseUrl: process.env.WAVLY_BASE_URL || undefined, mode: "watch", onWatchError: e => skipped.push(e) });
for (const [name, make] of Object.entries(runners).filter(([n]) => !only || only.includes(n))) {
  const shop = createShop(), id = await mandate(), call = await make({ wavly: watching, mandate: id, shop });
  assert.equal((await call({ cart_id: "cart_2" })).order_id, "ord_1", name + " watch");
  assert.equal((await call({ cart_id: "cart_1" })).order_id, "ord_2", name + " watch");
  assert.deepEqual(skipped.map(e => e.message), [], name + " watch: a check was skipped");
  // Both orders went through, so what TheWavly would have said is only in its records
  const { data } = await wavly.checks.list({ mandate: id, check_mode: "watch" });
  assert.deepEqual(data.map(c => c.decision).sort(), ["ask", "stop"], name + " watch: expected one ask and one stop, recorded as watch-only checks");
  console.log("ok  " + name.padEnd(17) + " watch mode: both orders placed, each recorded as a watch-only check");
}
