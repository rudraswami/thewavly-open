// The release workflows publish to the MCP Registry through scripts/publish-registry.sh. Run here with stand-ins for
// curl and mcp-publisher, so no network is used: npm late by two tries, then the registry not seeing it once.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
function run({ npmLate = 0, notFound = 0, other = "" } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "pub-"));
  const stub = (name, body) => { writeFileSync(join(bin, name), "#!/usr/bin/env bash\n" + body); chmodSync(join(bin, name), 0o755); };
  stub("curl", `n=$(cat "${bin}/curl.n" 2>/dev/null || echo 0); echo $((n+1)) > "${bin}/curl.n"; echo "$@" >> "${bin}/curl.log"; [ "$n" -ge ${npmLate} ]`);
  stub("sleep", "true");
  stub("mcp-publisher", `echo "$1" >> "${bin}/pub.log"; [ "$1" = login ] && exit 0
n=$(cat "${bin}/pub.n" 2>/dev/null || echo 0); echo $((n+1)) > "${bin}/pub.n"
if [ "$n" -lt ${notFound} ]; then echo 'Error: publish failed: server returned status 400: {"code":"package_version_not_found","retryable":true}'; exit 1; fi
${other ? `echo '${other}'; exit 1` : "echo 'Successfully published'"}`);
  const r = spawnSync("bash", [join(root, "scripts/publish-registry.sh")], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
  const read = f => { try { return readFileSync(join(bin, f), "utf8"); } catch { return ""; } };
  const out = { status: r.status, out: r.stdout + r.stderr, curl: read("curl.log"), pub: read("pub.log") };
  rmSync(bin, { recursive: true, force: true });
  return out;
}
const server = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));

test("waits for npm to show the version, then publishes once", () => {
  const r = run({ npmLate: 2 });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.curl.trim().split("\n").length, 3);
  assert.ok(r.curl.includes(`https://registry.npmjs.org/@thewavly%2Fmcp/${server.packages[0].version}`), r.curl);
  assert.deepEqual(r.pub.trim().split("\n"), ["login", "publish"]);
});

test("retries only when the registry cannot see the npm version yet", () => {
  const r = run({ notFound: 2 });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.pub.trim().split("\n"), ["login", "publish", "publish", "publish"]);
});

test("a version already in the registry is not a failure", () => {
  assert.equal(run({ other: "Error: version already exists" }).status, 0);
});

test("any other error stops at once", () => {
  const r = run({ other: "Error: invalid server.json" });
  assert.equal(r.status, 1);
  assert.deepEqual(r.pub.trim().split("\n"), ["login", "publish"]);
});

test("gives up when npm never shows the version", () => {
  const r = run({ npmLate: 1000 });
  assert.equal(r.status, 1);
  assert.equal(r.pub, "", "never logs in or publishes");
});
