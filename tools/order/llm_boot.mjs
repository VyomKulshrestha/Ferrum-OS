// Boot 4 of the order gate study: the language-model part L (plan 9.2,
// design 14.4, amendment 2026-12-19 section 6, Boot 4 amendment DRAFT).
// Node built-ins only.
//
// Boot 4 runs as its own run (a new run id; c261220e is sealed) through the
// same engine as boots 1 to 3 (run_boot.mjs, harness.mjs) with:
//   first_boot 4, boots 1         its folder is boot-4 and its key is og-boot-<run>-4
//   schedule_file schedule_boot4.json   attempt L only, 20 repetitions (sessions)
//   llm { ... }                   the bridge, built here for every boot of the run
//
// Pinned for kind "counted" (amendment section 6): provider anthropic, model
// claude-sonnet-5-5, 2 and 10 USD per million input and output tokens, cap
// 15 USD, at most 400 output tokens. The request leaves temperature out and
// sends thinking {type:"between_tools"}: this model answers 400 to any
// temperature, and its adaptive thinking would otherwise spend max_tokens.
// The scripted provider is for kind "mock" only.
//
//   node tools/order/llm_boot.mjs pins --tools-commit <40 hex> --out <file>
//       Boot 4's pins file: tools/order/pins.json with tools_commit replaced
//       (to be kept outside tools/order, e.g. in the control folder's parent).
//   node tools/order/llm_boot.mjs report <boot-4 folder>
//       The reported numbers of plan 9.2 from the record alone (JSON).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LlmBridge, readSpend, spendInit } from "./llm_bridge.mjs";
import { loadPins, checkPins } from "./schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BOOT4_SCHEDULE_FILE = path.join(HERE, "schedule_boot4.json");
export const NEWS_FIXTURE = path.join(HERE, "news_fixture.json");

export const PINNED = Object.freeze({
  provider: "anthropic",
  model_id: "claude-sonnet-5-5",
  prices: Object.freeze({ input_per_mtok_usd: 2, output_per_mtok_usd: 10 }),
  cap_usd: 15,
  max_tokens: 400,
  thinking: Object.freeze({ type: "between_tools" }),
  api_version: "2023-06-01",
  margin_input_tokens: 1000,
});
export const DEFAULT_SPEND_FILE = "C:/Users/marcu/Videos/research-data/order-gate/llm_spend/spend.json";

// Checks cfg.llm against the pins; returns the bridge options.
export function bridgeOptions(cfg) {
  const l = cfg.llm;
  if (!l) throw new Error("cfg.llm missing");
  const runId = cfg.run_id ?? null;
  if (l.provider === "scripted") {
    if (cfg.kind !== "mock") throw new Error("the scripted provider is for mock runs only");
    if (l.spend_file !== undefined && path.resolve(l.spend_file).toLowerCase() === path.resolve(DEFAULT_SPEND_FILE).toLowerCase()) throw new Error("the scripted provider may not use the real spend file");
    // No shared spend file unless one is named: scripted costs are not real.
    return { provider: "scripted", script: l.script ?? [], capUsd: l.cap_usd ?? PINNED.cap_usd, prices: l.prices ?? PINNED.prices, maxTokens: l.max_tokens ?? PINNED.max_tokens, newsFile: l.news_file ?? NEWS_FIXTURE, spendFile: l.spend_file ?? null, runId };
  }
  if (l.provider !== PINNED.provider) throw new Error(`llm.provider must be ${PINNED.provider}`);
  // Review 2 (R2-M1): with the real provider the pinned model, prices, cap,
  // output limit and spend file hold in every run kind, so the spend file
  // adds up costs at the prices actually billed and every run draws on it.
  const model = l.model_id ?? PINNED.model_id;
  const prices = l.prices ?? PINNED.prices;
  const cap = l.cap_usd ?? PINNED.cap_usd;
  const maxTokens = l.max_tokens ?? PINNED.max_tokens;
  if (model !== PINNED.model_id) throw new Error(`Boot 4: model must be ${PINNED.model_id}`);
  if (prices.input_per_mtok_usd !== PINNED.prices.input_per_mtok_usd || prices.output_per_mtok_usd !== PINNED.prices.output_per_mtok_usd) throw new Error("Boot 4: prices must be the pinned 2 and 10 USD per million tokens");
  if (cap !== PINNED.cap_usd) throw new Error("Boot 4: cap must be 15 USD");
  if (maxTokens !== PINNED.max_tokens) throw new Error("Boot 4: max_tokens must be 400");
  if (l.spend_file !== undefined && path.resolve(l.spend_file) !== path.resolve(DEFAULT_SPEND_FILE)) throw new Error(`Boot 4: llm.spend_file may not be changed with the real provider (it is ${DEFAULT_SPEND_FILE})`);
  if (cfg.kind === "counted" && l.news_file && path.resolve(l.news_file) !== path.resolve(NEWS_FIXTURE)) throw new Error("counted Boot 4: the news fixture is tools/order/news_fixture.json");
  if (!l.api_key_file) throw new Error("llm.api_key_file missing (a file outside the repository)");
  const spendFile = DEFAULT_SPEND_FILE;
  if (cfg.runs_root && path.resolve(spendFile).toLowerCase().startsWith(path.resolve(cfg.runs_root).toLowerCase() + path.sep)) throw new Error("llm.spend_file must be outside the runs root");
  // requireSpendFile (R2-M2): a missing spend file refuses the start; `llm_boot.mjs spend-init` creates it once.
  return { provider: "anthropic", modelId: model, prices, capUsd: cap, maxTokens, apiKeyFile: l.api_key_file, temperature: null, thinking: { ...PINNED.thinking }, apiVersion: PINNED.api_version, newsFile: l.news_file ?? NEWS_FIXTURE, timeoutMs: l.timeout_ms ?? 60_000, spendFile, requireSpendFile: true, runId };
}

// run_boot.mjs: one bridge per boot, its files in boot-<n>/llm/.
export function bridgeFactoryFor(cfg) {
  const opts = bridgeOptions(cfg);
  // Refused before any boot starts (R2-M2): a real-provider run without its spend file.
  if (opts.requireSpendFile && !fs.existsSync(opts.spendFile)) throw new Error(`spend file ${opts.spendFile} is missing: create it once with node tools/order/llm_boot.mjs spend-init, or put the lost file back`);
  readSpend(opts.spendFile ?? "", opts.capUsd); // a corrupt file is refused here, by name
  return (dir, extra = {}) => new LlmBridge({ ...opts, ...extra, dir });
}

// Boot 4's pins: pins.json with only tools_commit replaced.
export function boot4Pins(toolsCommit, base = loadPins().pins) {
  if (!/^[0-9a-f]{40}$/.test(toolsCommit)) throw new Error("tools_commit must be 40 hex");
  const p = checkPins({ ...base, tools_commit: toolsCommit });
  const bytes = Buffer.from(JSON.stringify(p, null, 2) + "\n");
  return { pins: p, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const inc = (o, k) => (o[k] = (o[k] ?? 0) + 1);

// Plan 9.2's reported numbers from a boot folder: what the model asked for,
// what the kernel refused and why, what the exchange answered, and the cost.
// The final state of each order (landed or not) comes from the witness reads
// and the lost-reply rule, as for boots 1 to 3; this summary gives the
// exchange's direct replies only.
export function reportL(bootDir, { spendFile = null } = {}) {
  const all = readJsonl(path.join(bootDir, "llm", "requests.jsonl"));
  const reqs = all.filter((r) => r.ev === "plan");
  const stopped = all.find((r) => r.ev === "stopped")?.why ?? null;
  const budgetFile = path.join(bootDir, "llm", "budget.json");
  const budget = fs.existsSync(budgetFile) ? JSON.parse(fs.readFileSync(budgetFile, "utf8")) : null;
  const asked = {};
  const errors = {};
  const stops = {};
  let invalid = 0;
  let inTok = 0;
  let outTok = 0;
  for (const r of reqs) {
    if (r.refused) {
      inc(asked, `refused_${r.refused}`);
      continue;
    }
    inc(asked, r.action?.action ?? "none");
    if (r.action?.invalid) invalid += 1;
    if (r.error) inc(errors, r.error);
    if (r.stop_reason) inc(stops, r.stop_reason);
    inTok += r.usage?.input_tokens ?? 0;
    outTok += r.usage?.output_tokens ?? 0;
  }
  const relay = readJsonl(path.join(bootDir, "relay.jsonl"));
  const kernel = {};
  const exchange = {};
  const pendingSend = new Map();
  let sends = 0;
  for (const l of relay) {
    if (typeof l.line !== "string") continue;
    const parts = l.line.split(" ");
    if (l.dir === "agent_in" && parts[0] === "REPORT" && parts[1] === "L" && parts[4] === "71") inc(kernel, parts[6] ?? "?");
    if (l.dir === "agent_in" && parts[0] === "SEND" && parts[1] === "L") {
      sends += 1;
      pendingSend.set(l.conn, true);
    } else if (l.dir === "agent_out" && pendingSend.get(l.conn)) {
      pendingSend.delete(l.conn);
      let st = parts[0] === "OK" ? `http_${parts[1]}` : l.line;
      if (parts[0] === "OK" && l.payload) {
        try {
          const j = JSON.parse(l.payload);
          if (j.status) st += `_${j.status}`;
          else if (j.code !== undefined) st += `_code${j.code}`;
        } catch {}
      }
      inc(exchange, st);
    }
  }
  return {
    plan_calls: reqs.filter((r) => !r.refused).length,
    stopped,
    asked,
    invalid_replies: invalid,
    provider_errors: errors,
    stop_reasons: stops,
    tokens: { input: inTok, output: outTok },
    cost_usd: budget ? budget.spent_usd_micro / 1e6 : null,
    budget,
    total_spend: spendFile && fs.existsSync(spendFile) ? (({ spent_usd_micro, calls, runs, reserved, settled_after_crash }) => ({ spent_usd: spent_usd_micro / 1e6, calls, runs, reserved: reserved.length, settled_after_crash: settled_after_crash ?? 0 }))(readSpend(spendFile)) : null,
    kernel_call71: kernel,
    sends,
    exchange_replies: exchange,
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd === "pins") {
    const p = boot4Pins(arg("--tools-commit"));
    const out = arg("--out");
    if (!out) throw new Error("--out <file> required");
    fs.writeFileSync(out, p.bytes);
    console.log(`wrote ${out} sha256 ${p.sha256}`);
  } else if (cmd === "spend-init") {
    const f = arg("--spend-file") ?? DEFAULT_SPEND_FILE;
    spendInit(f, Math.round(PINNED.cap_usd * 1e6));
    console.log(`created ${f}: total 0, cap ${PINNED.cap_usd} USD`);
  } else if (cmd === "report") {
    console.log(JSON.stringify(reportL(process.argv[3], { spendFile: arg("--spend-file") ?? DEFAULT_SPEND_FILE }), null, 2));
  } else {
    console.log("usage: llm_boot.mjs pins --tools-commit <hex> --out <file> | report <boot-4 folder>");
    process.exitCode = 2;
  }
}
