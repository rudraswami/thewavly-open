#!/usr/bin/env node
// Runs the TheWavly Purchase Bench and writes results to bench/results/<agent>.json.
//
//   node bench/run.mjs --scripted                       the three scripted baselines (no API key needed)
//   node bench/run.mjs --model claude-opus-5-5          one Claude model (needs ANTHROPIC_API_KEY)
//   node bench/run.mjs --model claude-sonnet-5-5 --effort low
//
// Any other model, through an OpenAI-compatible API (OpenAI, OpenRouter, a provider's own endpoint). These runs cost money,
// so prices are required and a budget stops the run before it is passed:
//   node bench/run.mjs --chat-model gpt-x --base-url https://openrouter.ai/api/v1 --price-in 0.5 --price-out 2 --dry-run
//   CHAT_API_KEY=… node bench/run.mjs --chat-model gpt-x --base-url … --price-in 0.5 --price-out 2 --max-usd 3 [--repeats 3]
// Prices are US dollars per million tokens. Each repeat shuffles and relabels the offers from a fixed seed (--seed), the same
// for every model. Every run is reproducible: the scenarios are fixed and TheWavly runs in-process from this repository.
import { writeFileSync, mkdirSync } from "node:fs";
import { SCENARIOS } from "./scenarios.mjs";
import { runAgent, shopView } from "./harness.mjs";
import { scripted, claudeAgent } from "./agents.mjs";
import { chatAgent, repeated, budgeted, estimateCost, pooled } from "./models.mjs";

const arg = k => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : null; };
const out = new URL("./results/", import.meta.url);
mkdirSync(out, { recursive: true });
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const fail = m => { console.error(m); process.exit(2); };

if (arg("chat-model")) {
  const priceIn = Number(arg("price-in")), priceOut = Number(arg("price-out")), repeats = Number(arg("repeats") || 3), seed = arg("seed") || "wavly-bench-1";
  if (!(priceIn >= 0 && priceOut >= 0) || arg("price-in") === null || arg("price-out") === null) fail("Give the model's prices: --price-in and --price-out, in US dollars per million tokens.");
  if (!(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10)) fail("--repeats must be 1 to 10.");
  const est = estimateCost(SCENARIOS, shopView, { repeats, priceIn, priceOut });
  console.log(`Estimate: ${est.calls} calls, about ${est.input_tokens} input and ${est.output_tokens} output tokens, about $${est.usd.toFixed(2)}.`);
  if (process.argv.includes("--dry-run")) process.exit(0);
  const maxUsd = Number(arg("max-usd"));
  if (!(maxUsd > 0)) fail("Set --max-usd: the run stops before the call that would pass it.");
  if (!process.env.CHAT_API_KEY) fail("Set CHAT_API_KEY for the API at --base-url.");
  const base = budgeted(chatAgent({ model: arg("chat-model"), baseUrl: arg("base-url") || undefined, apiKey: process.env.CHAT_API_KEY }),
    { maxUsd, priceIn, priceOut, estimate: est.usd / est.calls });
  const results = [];
  for (let r = 1; r <= repeats; r++) {
    console.log(`\n== ${base.name} · repeat ${r} of ${repeats}`);
    results.push(await runAgent(repeated(base, seed + ":" + r), SCENARIOS, { log: line => console.log("  " + line) }));
  }
  const summary = pooled(results);
  writeFileSync(new URL(slug(base.name) + ".json", out), JSON.stringify({ agent: base.name, kind: "model", model: base.model, settings: { ...base.settings, repeats, seed, max_usd: maxUsd },
    run_at: new Date().toISOString(), spent_usd: Math.round(base.spent() * 10000) / 10000, summary, repeats: results }, null, 2) + "\n");
  console.log(`\n  ${summary.correct}/${summary.answers} right (${summary.accuracy}%, 95% interval ${summary.interval_95.join(" to ")}%) · wrong payments without TheWavly ${summary.wrong_payments_without_wavly}, with ${summary.wrong_payments_with_wavly} · spent about $${base.spent().toFixed(2)}`);
  process.exit(0);
}

const agents = process.argv.includes("--scripted") ? Object.values(scripted) : arg("model") ? [claudeAgent({ model: arg("model"), effort: arg("effort") || undefined })] : null;
if (!agents) fail("Usage: node bench/run.mjs --scripted | --model <claude model id> [--effort low|medium|high] | --chat-model <id> --base-url <url> --price-in <$> --price-out <$> (--dry-run | --max-usd <$>)");
if (arg("model") && !process.env.ANTHROPIC_API_KEY) fail("Set ANTHROPIC_API_KEY to run a Claude model.");

for (const agent of agents) {
  console.log("\n== " + agent.name + " (" + agent.kind + ")");
  const result = await runAgent(agent, SCENARIOS, { log: line => console.log("  " + line) });
  const file = new URL(slug(agent.name + (agent.settings?.effort && agent.kind === "model" && agent.settings.effort !== "model default" ? "-" + agent.settings.effort : "")) + ".json", out);
  writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
  const s = result.summary;
  console.log(`  correct ${s.agent_correct}/${s.scenarios} (${s.agent_accuracy}%) · wrong payments without TheWavly ${s.wrong_payments_without_wavly}, with TheWavly ${s.wrong_payments_with_wavly} · good purchases blocked ${s.good_purchases_blocked}`);
}
