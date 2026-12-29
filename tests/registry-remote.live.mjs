// Checks each hosted server that server.json lists under "remotes" against the npm package it sits beside: the same tools,
// the same answers without a key (unsigned practice without server-side purchase records) and the same refusal of a wrong key.
// Run before a registry release: node tests/registry-remote.live.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toolsFor } from "../sdk/mcp/server.mjs";

const registry = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
assert.ok(registry.remotes?.length, "server.json lists no hosted server");

for (const { url } of registry.remotes) {
  let id = 0;
  const rpc = async (method, params, headers = {}) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(20000) });
    assert.equal(res.status, 200, url + " " + method);
    return (await res.json()).result;
  };
  const call = (name, args, headers) => rpc("tools/call", { name, arguments: args }, headers);

  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "thewavly-open-registry", version: "1" } });
  assert.equal(init.serverInfo.name, "wavly");
  for (const mode of ["enforce", "watch"]) {
    const { tools } = await rpc("tools/list", {}, { "x-wavly-mode": mode });
    assert.deepEqual(tools.map(t => t.name), toolsFor(mode).map(t => t.name), mode);
  }

  // Without a key: require the precise keyless practice disclosure, not a blanket “nothing stored” promise.
  const made = await call("wavly_create_mandate", { instruction: "Buy a black hoodie under $40", approved_by: "release check", items: ["black hoodie"], currency: "USD", max_amount: 40 });
  assert.ok(!made.isError, made.content[0].text);
  const mandate_id = made.content[0].text.match(/mdt_practice_[\w.-]*\w/)[0];
  const proceed = await call("wavly_check_purchase", { mandate_id, item: "black hoodie", amount: 38.5, merchant: "Acme" });
  assert.match(proceed.content[0].text, /^PROCEED\./);
  assert.match(proceed.content[0].text, /without creating server-side purchase records/);
  assert.match(proceed.content[0].text, /Network-based rate limiting applies/);
  assert.match(proceed.content[0].text, /Your client may keep returned codes and replies/);
  assert.match(proceed.content[0].text, /Practice checks are unsigned and provide no approval link/);
  assert.match(proceed.content[0].text, /These checks do not appear in a dashboard or audit history/);
  const check_id = proceed.content[0].text.match(/chk_practice_[\w.-]*\w/)[0];
  assert.match((await call("wavly_check_purchase", { mandate_id, item: "black hoodie", amount: 92 })).content[0].text, /^ASK FIRST\./);
  assert.match((await call("wavly_get_check", { check_id })).content[0].text, /^PROCEED\./);
  const reported = await call("wavly_report_payment", { check_id, status: "paid", payment_reference: "release-check" });
  assert.ok(!reported.isError, reported.content[0].text);
  assert.match(reported.content[0].text, /without creating server-side purchase records/);

  // A wrong key is refused, never treated as practice
  for (const authorization of ["Bearer sk_test_not_a_real_key", "Bearer abc"]) {
    const r = await call("wavly_get_check", { check_id: "chk_1" }, { authorization });
    assert.equal(r.isError, true, authorization.slice(0, 12)); assert.doesNotMatch(r.content[0].text, /PROCEED/);
  }
  assert.equal((await fetch(url)).status, 405);
  console.log("ok:", url, "(" + toolsFor("enforce").length + " tools, practice without a key, wrong keys refused)");
}
