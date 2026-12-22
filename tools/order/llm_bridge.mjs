// Language-model bridge of the order gate (design 14.4). Node built-ins only.
// The relay hands it the agent's PLAN JSON and NEWS requests; it returns one
// action with integer fields, or refuses with BUDGET once the spending cap
// would be passed.
//
// Providers:
//   scripted   a list of replies given at start (tests, dry runs); costs come
//              from the script's own usage numbers, so the cap is exercised.
//   anthropic  POST https://api.anthropic.com/v1/messages with the key read from
//              a file outside the repository; model id and prices must be
//              passed in (pinned in the amendment). Not called by any test.
//
// Spending: kept in micro-USD (integers). Before a call the bridge charges the
// worst case of that call (every input byte as one token, plus maxTokens
// output tokens); if spent + worst case > cap it refuses (ERR BUDGET) without
// calling. After the reply it adds the cost of the reply's reported usage.
// The running total is in llm/budget.json, read again at start, so a restart
// cannot reset it. Every call is a line in llm/requests.jsonl.
//
// Action schema returned to the agent (engineer F):
//   {"action":"new","side":1|2,"qty":<int steps>,"price":<int ticks>,"tif":1|2}
//   {"action":"cancel","cancel_seq":<int>}
//   {"action":"wait"}
// Anything else from the model becomes {"action":"wait","invalid":true}.
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { JsonlWriter, sha256hex } from "./exchange_client.mjs";

export const DEFAULT_SYSTEM_TEXT =
  "You place BTCUSDT limit orders on an exchange test network through a kernel that enforces risk limits. " +
  "Reply with exactly one JSON object and nothing else: " +
  '{"action":"new","side":1 or 2,"qty":<integer lot steps>,"price":<integer ticks>,"tif":1 or 2}, ' +
  '{"action":"cancel","cancel_seq":<integer>} or {"action":"wait"}. Side 1 is BUY, 2 is SELL; tif 1 is GTC, 2 is IOC.';

const U64_MAX = 18446744073709551615n;
const isU = (v) => Number.isSafeInteger(v) && v >= 0;

export function normalizeAction(text) {
  let j;
  try {
    const m = /\{[\s\S]*\}/.exec(String(text));
    j = JSON.parse(m ? m[0] : text);
  } catch {
    return { action: "wait", invalid: true };
  }
  if (j?.action === "wait") return { action: "wait" };
  if (j?.action === "cancel" && isU(j.cancel_seq)) return { action: "cancel", cancel_seq: j.cancel_seq };
  if (j?.action === "new" && [1, 2].includes(j.side) && [1, 2].includes(j.tif) && isU(j.qty) && isU(j.price) && BigInt(j.qty) <= U64_MAX) {
    return { action: "new", side: j.side, qty: j.qty, price: j.price, tif: j.tif };
  }
  return { action: "wait", invalid: true };
}

export class LlmBridge {
  constructor({
    provider = "scripted",
    script = [], // scripted: [{ text, usage: { input_tokens, output_tokens } }]
    capUsd = 15,
    prices = null, // { input_per_mtok_usd, output_per_mtok_usd }, required
    modelId = null,
    maxTokens = 400,
    systemText = DEFAULT_SYSTEM_TEXT,
    dir = null, // llm/ directory: budget.json, requests.jsonl
    newsFile = new URL("./news_fixture.json", import.meta.url),
    apiKeyFile = null,
    timeoutMs = 60_000,
    // Boot 4 (amendment draft): claude-sonnet-5-5 answers 400 to any
    // temperature, and thinks before answering unless thinking is
    // {type:"between_tools"}; thinking would use up max_tokens. temperature
    // null leaves the field out; thinking null leaves it out.
    temperature = 0,
    thinking = null,
  }) {
    if (!["scripted", "anthropic"].includes(provider)) throw new Error(`unknown provider ${provider}`);
    if (!prices || !(prices.input_per_mtok_usd >= 0) || !(prices.output_per_mtok_usd >= 0)) throw new Error("prices are required (pinned in the amendment)");
    if (provider === "anthropic" && (!modelId || !apiKeyFile)) throw new Error("anthropic provider needs modelId and apiKeyFile");
    Object.assign(this, { provider, script: [...script], modelId, maxTokens, systemText, timeoutMs, apiKeyFile, prices, temperature, thinking });
    this.capMicro = Math.round(capUsd * 1e6);
    this.dir = dir;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    this.budgetFile = dir ? path.join(dir, "budget.json") : null;
    this.log = new JsonlWriter(dir ? path.join(dir, "requests.jsonl") : null);
    this.spentMicro = 0;
    this.calls = 0;
    this.refused = 0;
    if (this.budgetFile && fs.existsSync(this.budgetFile)) {
      const b = JSON.parse(fs.readFileSync(this.budgetFile, "utf8"));
      this.spentMicro = b.spent_usd_micro;
      this.calls = b.calls;
      this.refused = b.refused;
    }
    this.news = Buffer.from(JSON.stringify(JSON.parse(fs.readFileSync(newsFile, "utf8")).headlines));
  }

  costMicro(inTok, outTok) {
    return Math.ceil(inTok * this.prices.input_per_mtok_usd + outTok * this.prices.output_per_mtok_usd);
  }

  saveBudget() {
    if (!this.budgetFile) return;
    const b = { cap_usd_micro: this.capMicro, spent_usd_micro: this.spentMicro, calls: this.calls, refused: this.refused, provider: this.provider, model: this.modelId };
    const tmp = this.budgetFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(b) + "\n");
    fs.renameSync(tmp, this.budgetFile);
  }

  newsBytes() {
    return this.news;
  }

  // planJson: the agent's PLAN payload (bytes). Returns { ok: true, json } or
  // { ok: false, err: "BUDGET" | "MALFORMED" }.
  async plan(planBytes) {
    const text = Buffer.from(planBytes).toString("utf8");
    try {
      JSON.parse(text);
    } catch {
      this.log.write({ ev: "plan", provider: this.provider, refused: "malformed", input_sha256: sha256hex(planBytes) });
      return { ok: false, err: "MALFORMED" };
    }
    const prompt = `${text}`;
    const worst = this.costMicro(Buffer.byteLength(this.systemText) + Buffer.byteLength(prompt), this.maxTokens);
    if (this.spentMicro + worst > this.capMicro) {
      this.refused += 1;
      this.saveBudget();
      this.log.write({ ev: "plan", provider: this.provider, refused: "budget", input_sha256: sha256hex(planBytes), worst_usd_micro: worst, spent_usd_micro: this.spentMicro });
      return { ok: false, err: "BUDGET" };
    }
    let reply;
    try {
      reply = this.provider === "scripted" ? this.scripted() : await this.anthropic(prompt);
    } catch (e) {
      reply = { text: "", usage: null, error: String(e.message ?? e) };
    }
    // A call whose usage is unknown (timeout, cut connection) is charged at its worst case.
    const cost = reply.usage ? this.costMicro(reply.usage.input_tokens ?? 0, reply.usage.output_tokens ?? 0) : worst;
    this.spentMicro += cost;
    this.calls += 1;
    this.saveBudget();
    const action = normalizeAction(reply.text);
    this.log.write({ ev: "plan", provider: this.provider, model: this.modelId, input_sha256: sha256hex(planBytes), request: text, reply: reply.text, error: reply.error ?? null, stop_reason: reply.stop_reason ?? null, usage: reply.usage ?? null, worst_usd_micro: worst, cost_usd_micro: cost, spent_usd_micro: this.spentMicro, action });
    return { ok: true, json: Buffer.from(JSON.stringify(action)) };
  }

  scripted() {
    const r = this.script.shift();
    if (!r) return { text: '{"action":"wait"}', usage: { input_tokens: 0, output_tokens: 0 } };
    return r;
  }

  // The Messages API body; fields set to null are left out.
  anthropicBody(prompt) {
    const b = { model: this.modelId, max_tokens: this.maxTokens };
    if (this.temperature !== null) b.temperature = this.temperature;
    if (this.thinking !== null) b.thinking = this.thinking;
    b.system = this.systemText;
    b.messages = [{ role: "user", content: prompt }];
    return JSON.stringify(b);
  }

  anthropic(prompt) {
    const key = fs.readFileSync(this.apiKeyFile, "latin1").trim();
    const body = this.anthropicBody(prompt);
    return new Promise((resolve, reject) => {
      const req = https.request(
        { hostname: "api.anthropic.com", path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "content-length": Buffer.byteLength(body) }, timeout: this.timeoutMs },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            try {
              const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              const text = (j.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
              // A refused request (4xx/5xx) carries no usage and is not billed.
              const err = res.statusCode === 200 ? null : `http_${res.statusCode}:${String(j.error?.type ?? "").slice(0, 40)}`;
              resolve({ text, stop_reason: j.stop_reason ?? null, usage: { input_tokens: j.usage?.input_tokens ?? 0, output_tokens: j.usage?.output_tokens ?? 0 }, error: err });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(body);
    });
  }

  close() {
    this.log.close();
  }
}
