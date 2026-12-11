#!/usr/bin/env node
// Packs the MCP server as an MCP Bundle (.mcpb) for the GitHub release, then prints its SHA-256 for server.json.
//   node mcpb/pack.mjs            → dist/thewavly-mcp-<version>.mcpb
// Needs Node 20+ and network access for npx to fetch the official packer (@anthropic-ai/mcpb).
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
const { version } = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
const stage = join(root, "dist", "mcpb-stage"), out = join(root, "dist", `thewavly-mcp-${version}.mcpb`);
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "server"), { recursive: true });
for (const f of ["manifest.json", "icon.png"]) cpSync(join(here, f), join(stage, f));
for (const f of ["server.mjs", "sandbox.mjs", "wavly-client.mjs"]) cpSync(join(root, "sdk/mcp", f), join(stage, "server", f));
cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
rmSync(out, { force: true });
execFileSync("npx", ["-y", "@anthropic-ai/mcpb@2.1.2", "pack", stage, out], { stdio: "inherit" });
console.log(`${out}\nsha256 ${createHash("sha256").update(readFileSync(out)).digest("hex")}`);
