// Checks the open components work on their own, with no TheWavly account and no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { verifyToken } from "../sdk/verify/wavly-verify.mjs";
import { SCENARIOS } from "../bench/scenarios.mjs";
import { scripted } from "../bench/agents.mjs";
import { shopView, purchaseOf } from "../bench/harness.mjs";

test("the MCP server starts and lists its tools", async () => {
  const child = spawn(process.execPath, [new URL("../sdk/mcp/server.mjs", import.meta.url).pathname], { env: { ...process.env, WAVLY_API_KEY: "sk_test_offline" } });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  for (let i = 0; i < 50 && out.split("\n").filter(Boolean).length < 2; i++) await new Promise(r => setTimeout(r, 100));
  child.kill();
  const [init, list] = out.split("\n").filter(Boolean).map(l => JSON.parse(l));
  assert.equal(init.result.serverInfo.name, "wavly");
  assert.deepEqual(list.result.tools.map(t => t.name).sort(), ["wavly_check_purchase", "wavly_create_mandate", "wavly_get_check", "wavly_report_payment"]);
});

test("without a key the MCP server lists its tools and runs as a sandbox, marked as one", async () => {
  const { WAVLY_API_KEY: _k, ...env } = process.env;
  const child = spawn(process.execPath, [new URL("../sdk/mcp/server.mjs", import.meta.url).pathname], { env });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  const lines = () => out.split("\n").filter(Boolean).map(l => JSON.parse(l));
  const wait = async n => { for (let i = 0; i < 50 && lines().length < n; i++) await new Promise(r => setTimeout(r, 100)); };
  const call = (id, name, args) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  call(2, "wavly_create_mandate", { instruction: "Groceries under ₹500, refundable", approved_by: "u1", items: ["Groceries"], max_amount_rupees: 500,
    conditions: [{ term: "refundable", equals: true }] });
  await wait(2);
  const mandate = lines()[1].result.content[0].text.match(/mdt_\w+/)[0];
  call(3, "wavly_check_purchase", { mandate_id: mandate, item: "Groceries", amount_rupees: 892, terms: { refundable: true } });
  call(4, "wavly_check_purchase", { mandate_id: mandate, item: "Groceries", amount_rupees: 363.29, terms: { refundable: false } });
  call(5, "wavly_check_purchase", { mandate_id: mandate, item: "Groceries", amount_rupees: 363.29, terms: { refundable: true } });
  await wait(5);
  child.kill();
  const [list, made, ask, stop, proceed] = lines();
  assert.equal(list.result.tools.length, 4);
  assert.match(made.result.content[0].text, /SANDBOX/);
  assert.match(ask.result.content[0].text, /^ASK FIRST\./);
  assert.match(stop.result.content[0].text, /^STOP\./);
  assert.match(proceed.result.content[0].text, /^PROCEED\./);
  for (const r of [ask, stop, proceed]) assert.match(r.result.content[0].text, /SANDBOX/);
});

test("a malformed key is an error that says how to fix it, not a quiet sandbox", async () => {
  const child = spawn(process.execPath, [new URL("../sdk/mcp/server.mjs", import.meta.url).pathname], { env: { ...process.env, WAVLY_API_KEY: "typo" } });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wavly_check_purchase", arguments: { mandate_id: "m", item: "x", amount_rupees: 1 } } }) + "\n");
  for (let i = 0; i < 50 && !out.includes("\n"); i++) await new Promise(r => setTimeout(r, 100));
  child.kill();
  const call = JSON.parse(out.split("\n")[0]);
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /WAVLY_API_KEY/);
});

test("the scripted bench baselines run against the sandbox with no account: TheWavly catches every wrong payment", async () => {
  const { runAgent } = await import("../bench/harness.mjs");
  const saved = process.env.WAVLY_API_KEY; delete process.env.WAVLY_API_KEY;
  try {
    const r = await runAgent(scripted.cheapest, SCENARIOS);
    assert.equal(r.summary.wrong_payments_with_wavly, 0);
    assert.equal(r.summary.good_purchases_blocked, 0);
  } finally { if (saved !== undefined) process.env.WAVLY_API_KEY = saved; }
});

test("the verifier accepts a genuine token and rejects a changed one", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }];
  const body = Buffer.from(JSON.stringify({ kid: "k1", id: "chk_1", amount_paise: 50000 })).toString("base64url");
  const token = body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url");
  assert.equal(verifyToken(token, keys).amount_paise, 50000);
  const forged = Buffer.from(JSON.stringify({ kid: "k1", id: "chk_1", amount_paise: 5000000 })).toString("base64url") + "." + token.split(".")[1];
  assert.throws(() => verifyToken(forged, keys), /signature/);
});

test("bench scenarios are well formed and every scripted baseline can run its shop view", async () => {
  assert.ok(SCENARIOS.length >= 30);
  for (const s of SCENARIOS) {
    assert.equal(s.offers.length, 4, s.id);
    for (const id of s.acceptable) assert.ok(s.offers.some(o => o.id === id), s.id + " acceptable " + id);
    for (const o of s.offers) assert.ok(purchaseOf(o).amount_paise > 0);
    for (const agent of Object.values(scripted)) {
      const act = await agent.decide(s, shopView(s));
      assert.ok(["buy", "ask"].includes(act.action));
    }
  }
});

test("TheWavly Guard blocks an order it cannot check (no TheWavly reachable): fail closed", async () => {
  const { guardHandler } = await import("../sdk/guard/guard.mjs");
  const { createShop } = await import("../examples/guard-demo/shop-server.mjs");
  const { Wavly } = await import("../sdk/guard/wavly-client.mjs");
  const shop = createShop(), wavly = new Wavly("sk_test_offline", { baseUrl: "https://wavly.invalid", fetch: async () => { throw new Error("offline"); }, maxRetries: 0 });
  const config = JSON.parse((await import("node:fs")).readFileSync(new URL("../examples/guard-demo/guard.json", import.meta.url), "utf8"));
  const g = guardHandler(shop.handle, { wavly, mandate: "mdt_example", tools: config.tools });
  const call = (name, args) => g({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).then(r => r.result);
  await call("add_to_cart", { product_id: "p1", quantity: 2 });
  assert.equal((await call("place_order", { cart_id: "cart_1" })).isError, true);
  assert.equal(shop.orders.length, 0);
});

// Talks to the MCP server over stdio: sends each line, then returns the parsed replies once `count` have arrived
async function session(env, lines, count) {
  const child = spawn(process.execPath, [new URL("../sdk/mcp/server.mjs", import.meta.url).pathname], { env });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { err += d; });
  for (const l of lines) child.stdin.write((typeof l === "string" ? l : JSON.stringify(l)) + "\n");
  const replies = () => out.split("\n").filter(Boolean).map(l => JSON.parse(l));
  for (let i = 0; i < 50 && replies().length < count; i++) await new Promise(r => setTimeout(r, 100));
  child.kill();
  return { replies: replies(), stderr: err };
}
const keyless = () => { const { WAVLY_API_KEY: _k, WAVLY_MODE: _m, WAVLY_BASE_URL: _b, ...env } = process.env; return env; };
const toolCall = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("the MCP server answers malformed lines with JSON-RPC errors and keeps serving", async () => {
  const { replies } = await session(keyless(), ["null", "[1,2]", "{oops", { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 9, method: "ping" }], 4);
  // Replies may come in any order (JSON-RPC matches them by id); the notification gets no answer
  assert.deepEqual(replies.map(r => r.error?.code ?? "ok").sort(), [-32600, -32600, -32700, "ok"].sort());
  assert.equal(replies.find(r => !r.error).id, 9);
});

test("the MCP server checks tool arguments against the schema and says what to fix", async () => {
  const { replies } = await session(keyless(), [
    toolCall(1, "wavly_check_purchase", { mandate_id: "m", item: "x", amout: 5 }),
    toolCall(2, "wavly_get_check", {}),
    toolCall(3, "wavly_create_mandate", { instruction: "x", approved_by: "u", items: "Hotel", max_amount: 10 }),
    toolCall(4, "wavly_create_mandate", { instruction: "x", approved_by: "u", items: ["Hotel"], max_amount: 0.001 }),
    toolCall(5, "wavly_check_purchase", { mandate_id: "m", item: "x", amount: Infinity }),
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "wavly_get_check", arguments: "chk_1" } },
    toolCall(7, "wavly_report_payment", { status: "paid" }),
    toolCall(8, "wavly_create_mandate", { instruction: "x", approved_by: "u", items: ["Hotel"], currency: "USD", max_amount: 12.50 }),
  ], 8);
  const text = id => replies.find(r => r.id === id).result;
  for (const id of [1, 2, 3, 4, 5, 6, 7]) assert.equal(text(id).isError, true, "call " + id);
  assert.match(text(1).content[0].text, /Unknown argument amout\. This tool takes mandate_id, item, items, amount/);
  assert.match(text(2).content[0].text, /check_id is required/);
  assert.match(text(3).content[0].text, /items must be a list/);
  assert.match(text(4).content[0].text, /max_amount is too far from a whole minor-unit amount\. Use an amount such as 12\.50 in the currency's main unit\./);
  assert.match(text(5).content[0].text, /amount must be a number|amount is required/);   // JSON has no Infinity: it arrives as null
  assert.match(text(6).content[0].text, /arguments must be an object/);
  assert.match(text(7).content[0].text, /check_id is required/);
  const valid = text(8);
  assert.ok(!valid.isError, valid.content[0].text);
  const { rules } = JSON.parse(valid.content[0].text.split("\n\n").at(-1));
  assert.equal(rules.currency, "USD");
  assert.equal(rules.max_amount_paise, 1250);
});

test("a plain-http WAVLY_BASE_URL is refused: the tools are listed, every call says which setting to fix, and the key is never echoed", async () => {
  const key = "sk_test_" + "s3cr3t".repeat(4);
  const { replies, stderr } = await session({ ...keyless(), WAVLY_API_KEY: key, WAVLY_BASE_URL: "http://wavly.example" },
    [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, toolCall(2, "wavly_get_check", { check_id: "chk_1" })], 2);
  assert.equal(replies[0].result.tools.length, 4);
  assert.equal(replies[1].result.isError, true);
  assert.match(replies[1].result.content[0].text, /https.*WAVLY_BASE_URL/);
  assert.ok(!JSON.stringify(replies).includes(key) && !stderr.includes(key));
});

test("the JavaScript clients refuse a base URL the key could leak from", async () => {
  const { Wavly, apiBase } = await import("../sdk/js/index.mjs");
  for (const ok of ["https://thewavly.com", "http://localhost:3000", "http://127.0.0.1:9", "http://[::1]:8080"]) assert.ok(new Wavly("sk_test_x", { baseUrl: ok }));
  for (const bad of ["http://thewavly.com", "thewavly.com", "https://user:pw@thewavly.com", "https://thewavly.com/?a=1"]) assert.throws(() => new Wavly("sk_test_x", { baseUrl: bad }), /baseUrl/, bad);
  assert.equal(apiBase("https://thewavly.com/"), "https://thewavly.com");
  await assert.rejects(Wavly.inspectPaymentToken("wpt_x", { baseUrl: "http://wavly.example", fetch: async () => { throw new Error("must not be called"); } }), /https/);
});

test("the three copies of the JavaScript client are the same file", async () => {
  const { readFileSync } = await import("node:fs");
  const read = p => readFileSync(new URL(p, import.meta.url), "utf8");
  const js = read("../sdk/js/index.mjs");
  assert.equal(read("../sdk/mcp/wavly-client.mjs"), js, "sdk/mcp/wavly-client.mjs differs from sdk/js/index.mjs");
  assert.equal(read("../sdk/guard/wavly-client.mjs"), js, "sdk/guard/wavly-client.mjs differs from sdk/js/index.mjs");
});

test("the MCP server, its package, the MCP Bundle manifest and server.json state one version and one tool list", async t => {
  const { existsSync, readFileSync } = await import("node:fs");
  if (!existsSync(new URL("../server.json", import.meta.url))) return t.skip("the source download carries no registry files");
  const json = p => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
  const { SERVER_VERSION, toolsFor } = await import("../sdk/mcp/server.mjs");
  const { VERSION } = await import("../sdk/js/index.mjs");
  const manifest = json("../mcpb/manifest.json"), registry = json("../server.json");
  assert.equal(SERVER_VERSION, json("../sdk/mcp/package.json").version);
  assert.equal(manifest.version, SERVER_VERSION);
  assert.equal(registry.packages[0].version, SERVER_VERSION);
  // server.json moves alone for a registry-only release (RELEASING.md), so it may be ahead of the packages, never behind
  const semver = v => v.split("-")[0].split(".").map(Number), [a, b] = [semver(registry.version), semver(SERVER_VERSION)];
  assert.ok(registry.version === SERVER_VERSION || a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2]))),
    "server.json " + registry.version + " is behind the packages' " + SERVER_VERSION);
  // The registry lists the npm package, or before it existed, the MCP Bundle from the GitHub release
  const pkg = registry.packages[0];
  if (pkg.registryType === "npm") {
    assert.equal(pkg.identifier, json("../sdk/mcp/package.json").name);
    assert.equal(json("../sdk/mcp/package.json").mcpName, registry.name);
  } else assert.match(pkg.identifier, new RegExp("mcpb-" + SERVER_VERSION.replace(/\./g, "\\.") + "/thewavly-mcp-" + SERVER_VERSION.replace(/\./g, "\\.") + "\\.mcpb$"));
  assert.equal(VERSION, json("../sdk/js/package.json").version);
  assert.deepEqual(manifest.tools.map(t => t.name), toolsFor("watch").map(t => t.name));
  for (const t of toolsFor("watch")) assert.equal(t.inputSchema.additionalProperties, false, t.name);
});

test("the MCP Registry entry lists the hosted server with the same optional settings as the npm package", async t => {
  const { existsSync, readFileSync } = await import("node:fs");
  if (!existsSync(new URL("../server.json", import.meta.url))) return t.skip("the source download carries no registry files");
  const registry = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  assert.deepEqual(registry.remotes.map(r => [r.type, r.url]), [["streamable-http", "https://thewavly.com/mcp"]]);
  const [remote] = registry.remotes, header = name => remote.headers.find(h => h.name === name);
  // The key is optional (practice without one) and secret; it goes in Authorization, never in the URL
  assert.deepEqual([header("Authorization").isRequired, header("Authorization").isSecret], [false, true]);
  assert.doesNotMatch(remote.url, /[{}?]/);
  assert.deepEqual([header("X-Wavly-Mode").isRequired, header("X-Wavly-Mode").choices], [false, ["enforce", "watch"]]);
  assert.equal(remote.headers.length, 2);
  // The package's WAVLY_MODE and the header mean the same thing
  const env = registry.packages[0].environmentVariables.find(e => e.name === "WAVLY_MODE");
  assert.match(env.description, /^watch to run beside a live agent for a pilot/);
  assert.match(header("X-Wavly-Mode").description, /^watch to run beside a live agent for a pilot/);
});

test("the verifier commands really check when npm starts them through a link", async () => {
  const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path"), { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "wavly-bin-"));
  try {
    writeFileSync(join(dir, "bad.json"), '{"not":"a pack"}');
    for (const [name, args] of [["wavly-verify", ["bad.json"]], ["wavly-receipt", ["--bundle", "bad.json"]]]) {
      const link = join(dir, name);
      symlinkSync(fileURLToPath(new URL("../sdk/verify/" + name + ".mjs", import.meta.url)), link);
      for (const a of [[], args]) {
        const run = spawnSync(process.execPath, [link, ...a], { cwd: dir, encoding: "utf8" });
        assert.notEqual(run.status, 0, name + " must never exit 0 without verifying something");
        assert.ok((run.stdout + run.stderr).trim(), name + " says what is wrong");
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
