// Checks the plugin submitted to Claude's directory against the live server its settings name, with no key: the demo's
// three bookings get their three answers, and a wrong key never gets one. Run: node tests/online-plugin.live.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const plugin = new URL("../plugins/thewavly-online/", import.meta.url);
const { url, headers } = JSON.parse(readFileSync(new URL(".mcp.json", plugin), "utf8")).mcpServers.wavly;
const options = JSON.parse(readFileSync(new URL(".claude-plugin/plugin.json", plugin), "utf8")).userConfig;
const filled = given => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace(/\$\{user_config\.(\w+)\}/g, (_, o) => given[o] ?? options[o].default)]));
let id = 0;
async function rpc(method, params, given = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...filled(given) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(20000) });
  assert.equal(res.status, 200, method);
  return (await res.json()).result;
}
const tool = async (name, args, given) => { const r = await rpc("tools/call", { name, arguments: args }, given); return { error: !!r.isError, text: r.content[0].text }; };

const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "thewavly-open-ci", version: "1" } });
// Check the specific privacy and practice boundaries, not the obsolete blanket “nothing is stored” claim.
assert.match(init.instructions, /Hosted keyless practice compares submitted details without creating server-side purchase records/);
assert.match(init.instructions, /Network-based rate limiting applies/);
assert.match(init.instructions, /Your client may keep returned codes and replies/);
assert.match(init.instructions, /Practice checks are unsigned and provide no approval link/);
assert.deepEqual((await rpc("tools/list", {})).tools.map(t => t.name), ["wavly_create_mandate", "wavly_check_purchase", "wavly_get_check", "wavly_report_payment"]);

const approval = { instruction: "A refundable hotel in Goa, up to ₹6,000 a night", approved_by: "demo-user", items: ["Hotel in Goa"], max_amount: 6000, conditions: [{ term: "refundable", equals: true, label: "a refundable room" }] };
const made = await tool("wavly_create_mandate", approval), mandate_id = /mdt_practice_[\w.-]+/.exec(made.text)[0];
for (const [amount, refundable, answer] of [[5400, true, /^PROCEED\./], [6500, true, /^ASK FIRST\./], [5400, false, /^STOP\./]]) {
  const got = await tool("wavly_check_purchase", { mandate_id, item: "Hotel in Goa", amount, terms: { refundable } });
  assert.match(got.text, answer); assert.match(got.text, /SANDBOX/);
  console.log("₹" + amount, refundable ? "refundable" : "not refundable", "→", got.text.split("\n")[0]);
}
for (const api_key of ["typo", "sk_test_" + "0".repeat(32)]) {
  const got = await tool("wavly_create_mandate", approval, { api_key });
  assert.ok(got.error); assert.doesNotMatch(got.text, /SANDBOX|Mandate recorded/);
  console.log("a wrong key →", got.text);
}
assert.equal((await fetch(url)).status, 405);
assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: "https://example.com" }, body: "{}" })).status, 403);
console.log("ok:", url);
