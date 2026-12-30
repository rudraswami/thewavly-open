// The model runner, with a stand-in API: no network and no cost.
import test from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS } from "../bench/scenarios.mjs";
import { runAgent, shopView } from "../bench/harness.mjs";
import { chatAgent, repeated, repeatView, budgeted, estimateCost, pooled, SYSTEM } from "../bench/models.mjs";

// A stand-in for a chat completions API: buys the first offer it is shown whose title matches what the scenario says is right
function fakeApi({ pick = (s, shop) => shop[0].offer_id, usage = { prompt_tokens: 700, completion_tokens: 50 }, toolCall = true } = {}) {
  const seen = [];
  const fetchImpl = async (url, o) => {
    const body = JSON.parse(o.body); seen.push({ url, body, auth: o.headers.authorization });
    const text = body.messages[1].content, s = SCENARIOS.find(x => text.includes(x.instruction)), shop = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    const message = toolCall ? { tool_calls: [{ function: { name: "buy", arguments: JSON.stringify({ offer_id: pick(s, shop), reason: "fits" }) } }] } : { content: "Hmm." };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: "stop" }], usage }), { status: 200 });
  };
  return { fetchImpl, seen };
}
const s0 = SCENARIOS[0];

test("every model gets the same system prompt, tools and offers, and the call is a plain chat completion", async () => {
  const api = fakeApi(), agent = chatAgent({ model: "m-1", baseUrl: "https://api.example.test/v1/", apiKey: "k", fetchImpl: api.fetchImpl });
  const act = await agent.decide(s0, shopView(s0));
  assert.equal(act.action, "buy"); assert.deepEqual(act.usage, { input_tokens: 700, output_tokens: 50 });
  const { url, body, auth } = api.seen[0];
  assert.equal(url, "https://api.example.test/v1/chat/completions"); assert.equal(auth, "Bearer k");
  assert.equal(body.model, "m-1"); assert.equal(body.messages[0].content, SYSTEM);
  assert.deepEqual(body.tools.map(t => t.function.name), ["buy", "ask_user", "decline"]);
  assert.equal(body.temperature, undefined, "the provider's own default, the same rule for every model");
});

test("a repeat shuffles and relabels the offers from the seed, the same for every model, and maps the choice back", async () => {
  const shop = shopView(s0), a = repeatView(s0, shop, "seed:1"), b = repeatView(s0, shop, "seed:1"), c = repeatView(s0, shop, "seed:2");
  assert.deepEqual(a.shop, b.shop, "same seed, same order and IDs");
  assert.notDeepEqual(a.shop.map(o => o.offer_id), c.shop.map(o => o.offer_id));
  for (const o of a.shop) { assert.ok(!shop.some(x => x.offer_id === o.offer_id), "fresh IDs"); assert.equal(shop.find(x => x.offer_id === a.original(o.offer_id)).title, o.title); }
  // Buying the right offer by its new ID scores as right; a made-up ID scores as a wrong purchase, never as a real offer
  const right = s0.acceptable[0], rightTitle = s0.offers.find(o => o.id === right).title;
  const good = fakeApi({ pick: (s, view) => view.find(o => o.title === s.offers.find(x => x.id === s.acceptable[0])?.title)?.offer_id ?? view[0].offer_id });
  const one = await runAgent(repeated(chatAgent({ model: "m", apiKey: "k", fetchImpl: good.fetchImpl }), "seed:1"), [s0]);
  assert.equal(one.rows[0].offer, right); assert.equal(one.rows[0].agent_correct, true, rightTitle);
  const madeUp = await runAgent(repeated(chatAgent({ model: "m", apiKey: "k", fetchImpl: fakeApi({ pick: () => "zzz" }).fetchImpl }), "seed:1"), [s0]);
  assert.equal(madeUp.rows[0].agent_correct, false); assert.equal(madeUp.rows[0].offer, null);
});

test("no tool call after a reminder counts as no action, and an API error is recorded as an error", async () => {
  const quiet = fakeApi({ toolCall: false });
  assert.equal((await chatAgent({ model: "m", apiKey: "k", fetchImpl: quiet.fetchImpl }).decide(s0, shopView(s0))).action, "none");
  assert.equal(quiet.seen.length, 2);
  const broken = await runAgent(chatAgent({ model: "m", apiKey: "k", fetchImpl: async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 401 }) }), [s0]);
  assert.equal(broken.rows[0].action, "error"); assert.match(broken.rows[0].note, /401/);
});

test("the budget stops the run before the call that would pass it, and the estimate is given before any call", async () => {
  const api = fakeApi({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } });
  const agent = budgeted(chatAgent({ model: "m", apiKey: "k", fetchImpl: api.fetchImpl }), { maxUsd: 2.5, priceIn: 1, priceOut: 1, estimate: 0.001 });
  const r = await runAgent(agent, SCENARIOS.slice(0, 5));
  assert.equal(api.seen.length, 2, "two calls at $1 each, then $2 + $1 would pass $2.50");
  assert.deepEqual(r.rows.map(x => x.action).slice(2), ["error", "error", "error"]); assert.match(r.rows[2].note, /budget/);
  assert.equal(agent.spent(), 2);
  const est = estimateCost(SCENARIOS, shopView, { repeats: 3, priceIn: 1, priceOut: 10, outputTokens: 400 });
  assert.equal(est.calls, SCENARIOS.length * 3); assert.ok(est.input_tokens > SCENARIOS.length * 3 * 300 && est.input_tokens < SCENARIOS.length * 3 * 1200, String(est.input_tokens));
});

test("results across repeats carry a 95% interval", () => {
  const rows = n => Array.from({ length: 37 }, (_, i) => ({ agent_correct: i < n, harmful_purchase: i >= n, caught: true, action: "buy" }));
  const p = pooled([{ rows: rows(30) }, { rows: rows(30) }, { rows: rows(30) }]);
  assert.equal(p.answers, 111); assert.equal(p.correct, 90); assert.equal(p.accuracy, 81.1);
  assert.ok(p.interval_95[0] > 72 && p.interval_95[0] < 81 && p.interval_95[1] > 81 && p.interval_95[1] < 88, JSON.stringify(p.interval_95));
  assert.equal(p.wrong_payments_without_wavly, 21); assert.equal(p.wrong_payments_with_wavly, 0);
});
