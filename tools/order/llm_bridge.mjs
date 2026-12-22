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
import crypto from "node:crypto";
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

// A key file's content: a UTF-8 byte-order mark and surrounding whitespace
// removed (Windows PowerShell 5.1 writes the mark).
export function readKeyFile(file) {
  return fs.readFileSync(file, "latin1").replace(/^\xEF\xBB\xBF/, "").trim();
}

// The spend file: { cap_usd_micro, spent_usd_micro, calls, runs: {run_id: micro}, reserved: [...] }.
export function readSpend(file, capMicro = null) {
  if (!fs.existsSync(file)) return { cap_usd_micro: capMicro, spent_usd_micro: 0, calls: 0, runs: {}, reserved: [] };
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  return { runs: {}, reserved: [], calls: 0, ...s };
}
export function writeSpend(file, s) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function httpsTransport(timeoutMs) {
  return (body, headers) =>
    new Promise((resolve, reject) => {
      const req = https.request({ hostname: "api.anthropic.com", path: "/v1/messages", method: "POST", headers, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(body);
    });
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
    // Boot 4 additions (review 1 of 6984253a):
    //   spendFile   a running total outside every run folder, shared by every
    //               run that uses the same file (development sessions, aborted
    //               attempts, the counted Boot 4): the cap holds across runs.
    //   runId       the run's name in the spend file.
    //   marginInputTokens  added to every worst case for tokens the API adds
    //               (message framing, its own system text); 1,000 by default.
    //   maxErrorsInRow     after this many failed calls in a row the bridge
    //               stops the part: every later PLAN gets ERR BUDGET and
    //               onStop(why) is called once.
    //   apiVersion  the anthropic-version header sent.
    //   transport   (body, headers) -> Promise<{ status, headers, body }>,
    //               for tests; default POST https://api.anthropic.com/v1/messages.
    spendFile = null,
    runId = null,
    marginInputTokens = 1000,
    maxErrorsInRow = 3,
    apiVersion = "2023-06-01",
    transport = null,
    onStop = null,
  }) {
    if (!["scripted", "anthropic"].includes(provider)) throw new Error(`unknown provider ${provider}`);
    if (!prices || !(prices.input_per_mtok_usd >= 0) || !(prices.output_per_mtok_usd >= 0)) throw new Error("prices are required (pinned in the amendment)");
    if (provider === "anthropic" && (!modelId || !apiKeyFile)) throw new Error("anthropic provider needs modelId and apiKeyFile");
    Object.assign(this, { provider, script: [...script], modelId, maxTokens, systemText, timeoutMs, apiKeyFile, prices, temperature, thinking, marginInputTokens, maxErrorsInRow, apiVersion, onStop });
    this.transport = transport ?? httpsTransport(timeoutMs);
    this.capMicro = Math.round(capUsd * 1e6);
    this.dir = dir;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    this.budgetFile = dir ? path.join(dir, "budget.json") : null;
    this.log = new JsonlWriter(dir ? path.join(dir, "requests.jsonl") : null);
    this.spentMicro = 0;
    this.calls = 0;
    this.refused = 0;
    this.errorsInRow = 0;
    this.stopped = null;
    if (this.budgetFile && fs.existsSync(this.budgetFile)) {
      const b = JSON.parse(fs.readFileSync(this.budgetFile, "utf8"));
      // A reservation left by a crash during a call counts as spent.
      this.spentMicro = b.spent_usd_micro + (b.pending_usd_micro ?? 0);
      this.calls = b.calls;
      this.refused = b.refused;
    }
    this.spendFile = spendFile;
    this.runId = runId ?? "unnamed";
    if (spendFile) {
      fs.mkdirSync(path.dirname(spendFile), { recursive: true });
      const s = readSpend(spendFile, this.capMicro);
      // Leftover reservations (a crash during a call) become spent at their worst case.
      for (const r of s.reserved) {
        s.spent_usd_micro += r.worst_usd_micro;
        s.runs[r.run_id] = (s.runs[r.run_id] ?? 0) + r.worst_usd_micro;
        s.settled_after_crash = (s.settled_after_crash ?? 0) + 1;
      }
      s.reserved = [];
      writeSpend(spendFile, s);
    }
    this.news = Buffer.from(JSON.stringify(JSON.parse(fs.readFileSync(newsFile, "utf8")).headlines));
  }

  costMicro(inTok, outTok) {
    return Math.ceil(inTok * this.prices.input_per_mtok_usd + outTok * this.prices.output_per_mtok_usd);
  }

  // Cost of a reply's usage as returned. Cache fields are not expected (no
  // cache_control is sent); if present they are charged at 1.25x (writes) and
  // 0.1x (reads) of the input price, rounded up.
  usageCost(u) {
    const cw = u.cache_creation_input_tokens ?? 0;
    const cr = u.cache_read_input_tokens ?? 0;
    return this.costMicro(u.input_tokens ?? 0, u.output_tokens ?? 0) + Math.ceil(cw * this.prices.input_per_mtok_usd * 1.25 + cr * this.prices.input_per_mtok_usd * 0.1);
  }

  saveBudget(pending = 0) {
    if (!this.budgetFile) return;
    const b = { cap_usd_micro: this.capMicro, spent_usd_micro: this.spentMicro, pending_usd_micro: pending, calls: this.calls, refused: this.refused, provider: this.provider, model: this.modelId, stopped: this.stopped };
    const tmp = this.budgetFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(b) + "\n");
    fs.renameSync(tmp, this.budgetFile);
  }

  // Spent across runs (spend file), or this run's total without one.
  totalSpent() {
    if (!this.spendFile) return this.spentMicro;
    const s = readSpend(this.spendFile, this.capMicro);
    return s.spent_usd_micro + s.reserved.reduce((a, r) => a + r.worst_usd_micro, 0);
  }

  stop(why) {
    if (this.stopped) return;
    this.stopped = why;
    this.saveBudget();
    this.log.write({ ev: "stopped", why });
    try {
      this.onStop?.(why);
    } catch {}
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
    if (this.stopped) {
      this.refused += 1;
      this.saveBudget();
      this.log.write({ ev: "plan", provider: this.provider, refused: this.stopped, input_sha256: sha256hex(planBytes) });
      return { ok: false, err: "BUDGET" };
    }
    // Worst case: every input byte one token, plus a margin for tokens the API
    // adds, plus max_tokens of output (which includes any thinking).
    const worst = this.costMicro(Buffer.byteLength(this.systemText) + Buffer.byteLength(prompt) + this.marginInputTokens, this.maxTokens);
    const total = this.totalSpent();
    if (this.spentMicro + worst > this.capMicro || total + worst > this.capMicro) {
      this.refused += 1;
      this.saveBudget();
      this.log.write({ ev: "plan", provider: this.provider, refused: "budget", input_sha256: sha256hex(planBytes), worst_usd_micro: worst, spent_usd_micro: this.spentMicro, total_spent_usd_micro: total });
      return { ok: false, err: "BUDGET" };
    }
    // Reservation before the call, so a crash during it counts as spent.
    const resId = crypto.randomUUID();
    this.saveBudget(worst);
    if (this.spendFile) {
      const s = readSpend(this.spendFile, this.capMicro);
      s.reserved.push({ id: resId, run_id: this.runId, worst_usd_micro: worst, t_host_ms: Date.now() });
      writeSpend(this.spendFile, s);
    }
    let reply;
    try {
      reply = this.provider === "scripted" ? this.scripted() : await this.anthropic(prompt);
    } catch (e) {
      reply = { text: "", usage: null, error: String(e.message ?? e), charge: "worst" };
    }
    // Charged at worst case: unknown usage (time-out, cut connection, a 200
    // without usage, a 5xx or 529 that may have been billed). Charged 0: a
    // 4xx error, which the API does not bill.
    const cost = reply.charge === "worst" || !reply.usage ? (reply.charge === "none" ? 0 : worst) : this.usageCost(reply.usage);
    this.spentMicro += cost;
    this.calls += 1;
    this.saveBudget();
    if (this.spendFile) {
      const s = readSpend(this.spendFile, this.capMicro);
      s.reserved = s.reserved.filter((r) => r.id !== resId);
      s.spent_usd_micro += cost;
      s.calls = (s.calls ?? 0) + 1;
      s.runs[this.runId] = (s.runs[this.runId] ?? 0) + cost;
      writeSpend(this.spendFile, s);
    }
    const action = normalizeAction(reply.text);
    this.log.write({ ev: "plan", provider: this.provider, model: this.modelId, input_sha256: sha256hex(planBytes), request: text, reply: reply.text, http_status: reply.status ?? null, error: reply.error ?? null, response_id: reply.id ?? null, request_id: reply.request_id ?? null, stop_reason: reply.stop_reason ?? null, usage: reply.usage ?? null, worst_usd_micro: worst, cost_usd_micro: cost, spent_usd_micro: this.spentMicro, total_spent_usd_micro: this.spendFile ? this.totalSpent() : null, action });
    // A provider that keeps failing stops the part instead of running the
    // whole boot on errors (review 1, M4).
    if (reply.error) {
      this.errorsInRow += 1;
      if (this.errorsInRow >= this.maxErrorsInRow) this.stop("llm_provider_errors");
    } else this.errorsInRow = 0;
    return { ok: true, json: Buffer.from(JSON.stringify(action)) };
  }

  scripted() {
    const r = this.script.shift();
    if (!r) return { text: '{"action":"wait"}', usage: { input_tokens: 0, output_tokens: 0 } };
    if (r.http) return this.parseAnthropic(r.http.status, r.http.headers ?? {}, Buffer.from(r.http.body));
    return r;
  }

  // One Messages API reply: status, headers, body bytes. Keeps the text
  // blocks, stop_reason, the response id, the request-id header and usage as
  // returned (thinking and cache fields included). Never sees the key.
  parseAnthropic(status, headers, body) {
    const request_id = headers["request-id"] ?? null;
    let j = null;
    try {
      j = JSON.parse(body.toString("utf8"));
    } catch {}
    if (status === 200 && j) {
      const text = (j.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      return { status, text, id: j.id ?? null, request_id, stop_reason: j.stop_reason ?? null, usage: j.usage ?? null, error: null };
    }
    const err = `http_${status}:${String(j?.error?.type ?? (j ? "" : "unparsed_body")).slice(0, 40)}`;
    // 4xx: not billed. 5xx and anything else (or a 200 that does not parse): may have been billed.
    const charge = status >= 400 && status < 500 ? "none" : "worst";
    return { status, text: "", id: j?.id ?? null, request_id, stop_reason: null, usage: null, error: err, charge };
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

  async anthropic(prompt) {
    const key = readKeyFile(this.apiKeyFile);
    const body = this.anthropicBody(prompt);
    const r = await this.transport(body, { "content-type": "application/json", "x-api-key": key, "anthropic-version": this.apiVersion, "content-length": Buffer.byteLength(body) });
    return this.parseAnthropic(r.status, r.headers ?? {}, r.body);
  }

  close() {
    this.log.close();
  }
}
