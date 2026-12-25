// Checks the connector for Claude and ChatGPT (docs/claude-and-chatgpt.md) on the live server: what the stores require of
// its tools, and the documented examples getting the documented answers. Run: node tests/connector.live.mjs
import assert from "node:assert/strict";

const URL_ = process.env.WAVLY_CONNECTOR_URL || "https://thewavly.com/mcp/check";
let id = 0;
async function rpc(method, params, headers = {}) {
  const res = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(20000) });
  assert.equal(res.status, 200, method);
  return (await res.json()).result;
}
const tool = (name, args) => rpc("tools/call", { name, arguments: args });

const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "thewavly-open-ci", version: "1" } }, { origin: "https://chatgpt.com" });
assert.equal(init.serverInfo.title, "TheWavly");
const icon = await fetch(init.serverInfo.icons[0].src); assert.equal(icon.status, 200); assert.match(icon.headers.get("content-type"), /image\/png/);
const { tools } = await rpc("tools/list", {});
assert.deepEqual(tools.map(t => t.name), ["prepare_approval", "check_purchase"]);
for (const t of tools) assert.deepEqual([!!t.title, t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.openWorldHint], [true, true, false, false]);

const CASES = [
  ["proceed", { items: ["black hoodie"], max_total: 40, currency: "USD", stores: ["Acme"], requirements: [{ detail: "size", equals: "M" }] }, { item: "black hoodie", total: 38.5, currency: "USD", store: "Acme", details: { size: "M" } }, []],
  ["ask", { items: ["coffee grinder"], max_total: 80, currency: "USD" }, { item: "coffee grinder", total: 92.4, currency: "USD" }, ["total"]],
  ["stop", { items: ["running shoes"], max_total: 5000, currency: "INR", requirements: [{ detail: "size", equals: "UK 9" }] }, { item: "running shoes", total: 4499, currency: "INR", details: { size: "UK 8" } }, ["size"]],
  ["stop", { items: ["Wireless mouse"], max_total: 30, currency: "GBP", max_quantity: 1 }, { item: "Wireless mouse", total: 25, currency: "GBP", quantity: 3 }, ["quantity"]],
  ["ask", { items: ["Phone 128 GB"], max_total: 600, currency: "EUR", requirements: [{ detail: "warranty_months", at_least: 12 }] }, { item: "Phone 128 GB", total: 580, currency: "EUR" }, ["warranty months"]],
];
for (const [decision, approval, order, differs] of CASES) {
  const made = await tool("prepare_approval", approval); assert.ok(!made.isError, JSON.stringify(made));
  const got = await tool("check_purchase", { approval_code: made.structuredContent.approval_code, ...order });
  assert.equal(got.structuredContent?.decision, decision, JSON.stringify(got)); assert.deepEqual(got.structuredContent.differences.map(d => d.detail), differs);
  console.log(got.content[0].text.split("\n")[0]);
}
for (const [args, says] of [[{ approval_code: "approval_x", item: "a", total: 1, currency: "USD" }, /could not be read/], [{ approval_code: "x", item: "4111 1111 1111 1111", total: 1, currency: "USD" }, /payment card number/]]) {
  const r = await tool("check_purchase", args); assert.equal(r.isError, true); assert.match(r.content[0].text, says); console.log(r.content[0].text);
}
assert.equal((await fetch(URL_)).status, 405);
for (const page of ["privacy", "terms", "contact"]) assert.equal((await fetch("https://thewavly.com/" + page)).status, 200, page);
const token = await fetch("https://thewavly.com/.well-known/openai-apps-challenge");
console.log("OpenAI domain token:", token.status === 200 ? "served" : "not set yet (" + token.status + ")"); assert.ok([200, 404].includes(token.status));
console.log("ok:", URL_);
