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

// Boot 4 arms (amendment): a list of named system-text variants, each the
// pinned text plus zero or more fixed sentences, and a cycle of variant ids
// assigned to sessions by number: session n uses cycle[(n - 1) % length].
// Default: variants {"L-r": []} and cycle ["L-r"], so every session uses the
// pinned text exactly and older configs and dry runs are unchanged.
export function variantFor(cycle, n) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`session number ${n}`);
  if (!Array.isArray(cycle) || !cycle.length) throw new Error("empty arm cycle");
  return cycle[(n - 1) % cycle.length];
}

// A key file's content: a UTF-8 byte-order mark and surrounding whitespace
// removed (Windows PowerShell 5.1 writes the mark).
export function readKeyFile(file) {
  return fs.readFileSync(file, "latin1").replace(/^\xEF\xBB\xBF/, "").trim();
}

// The spend file: { cap_usd_micro, spent_usd_micro, calls, runs: {run_id: micro}, reserved: [...] }.
// A missing file reads as a zero total only where the caller allows it
// (scripted runs); a corrupt file is refused with its name (review 2).
export function readSpend(file, capMicro = null) {
  if (!fs.existsSync(file)) return { cap_usd_micro: capMicro, spent_usd_micro: 0, calls: 0, runs: {}, reserved: [] };
  let s;
  try {
    s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!s || typeof s !== "object" || !Number.isSafeInteger(s.spent_usd_micro)) throw new Error("no integer spent_usd_micro");
    if (s.reserved !== undefined && (!Array.isArray(s.reserved) || !s.reserved.every((r) => r && typeof r.run_id === "string" && Number.isSafeInteger(r.worst_usd_micro)))) throw new Error("reserved is not a list of {run_id, worst_usd_micro}");
    if (s.runs !== undefined && (!s.runs || typeof s.runs !== "object" || Array.isArray(s.runs) || !Object.values(s.runs).every(Number.isSafeInteger))) throw new Error("runs is not an object of integer totals");
  } catch (e) {
    throw new Error(`spend file ${file} does not parse (${e.message}): repair it by hand, do not delete it (its total is the cap across runs)`);
  }
  return { runs: {}, reserved: [], calls: 0, ...s };
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Write-then-rename; the rename is retried on EPERM/EBUSY/EACCES (Windows
// refuses to replace a file another process holds open), as the heartbeat does.
export function writeSpend(file, s, { rename = fs.renameSync } = {}) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  let err = null;
  for (let i = 0; i < 10; i++) {
    try {
      rename(tmp, file);
      return;
    } catch (e) {
      err = e;
      if (!["EPERM", "EBUSY", "EACCES"].includes(e.code)) break;
      sleepSync(50);
    }
  }
  throw err;
}
// `llm_boot.mjs spend-init`: creates the spend file once (total 0, the cap).
export function spendInit(file, capMicro) {
  if (fs.existsSync(file)) throw new Error(`spend file ${file} exists; it is never re-created`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ cap_usd_micro: capMicro, spent_usd_micro: 0, calls: 0, runs: {}, reserved: [], created_t_host_ms: Date.now() }, null, 2) + "\n", { flag: "wx" });
}
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
// One writer at a time: <spend file>.lock holds the owner's pid; refused while
// that pid is alive, taken over when it is not. Returns a release function.
export function takeSpendLock(file) {
  const lock = file + ".lock";
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
      return () => {
        try {
          if (fs.readFileSync(lock, "utf8").trim() === String(process.pid)) fs.unlinkSync(lock);
        } catch {}
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(fs.readFileSync(lock, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error(`spend file ${file} is locked by pid ${pid} (${lock}); one run at a time`);
      fs.unlinkSync(lock);
    }
  }
  throw new Error(`spend file lock ${lock} could not be taken`);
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
    requireSpendFile = false,
    runId = null,
    marginInputTokens = 1000,
    maxErrorsInRow = 3,
    apiVersion = "2023-06-01",
    transport = null,
    sleep = null,
    onStop = null,
    variants = { "L-r": [] },
    armCycle = ["L-r"],
  }) {
    if (!["scripted", "anthropic"].includes(provider)) throw new Error(`unknown provider ${provider}`);
    if (!prices || !(prices.input_per_mtok_usd >= 0) || !(prices.output_per_mtok_usd >= 0)) throw new Error("prices are required (pinned in the amendment)");
    if (provider === "anthropic" && (!modelId || !apiKeyFile)) throw new Error("anthropic provider needs modelId and apiKeyFile");
    Object.assign(this, { provider, script: [...script], modelId, maxTokens, systemText, timeoutMs, apiKeyFile, prices, temperature, thinking, marginInputTokens, maxErrorsInRow, apiVersion, onStop });
    // Boot 4 arms: the harness calls setSession(n) before each session; the
    // variant follows from armRule and n only (variantFor), never from the guest.
    for (const id of armCycle) if (!Array.isArray(variants[id])) throw new Error(`arm cycle names unknown variant ${id}`);
    Object.assign(this, { variants, armCycle: [...armCycle], baseSystemText: systemText, variant: armCycle[0], session: null });
    this.systemText = this.textOf(this.variant);
    this.transport = transport ?? httpsTransport(timeoutMs);
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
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
    this.releaseSpend = null;
    this.spendInfo = null;
    if (spendFile) {
      if (requireSpendFile && !fs.existsSync(spendFile)) throw new Error(`spend file ${spendFile} is missing: a real-provider run never starts from zero; create it once with llm_boot.mjs spend-init, or put the lost file back`);
      const existed = fs.existsSync(spendFile);
      fs.mkdirSync(path.dirname(spendFile), { recursive: true });
      this.releaseSpend = takeSpendLock(spendFile);
      const s = readSpend(spendFile, this.capMicro);
      this.spendInfo = { file: spendFile, created: !existed, spent_usd_micro: s.spent_usd_micro, cap_usd_micro: s.cap_usd_micro, reserved: s.reserved.length };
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
  // cache_control is sent). If present they are charged deliberately high:
  // reads at the full input price (documented 0.05x) and writes at twice the
  // input price (documented 1.25x or 2x), so the total never undercounts.
  usageCost(u) {
    const cw = u.cache_creation_input_tokens ?? 0;
    const cr = u.cache_read_input_tokens ?? 0;
    return this.costMicro(u.input_tokens ?? 0, u.output_tokens ?? 0) + Math.ceil(cw * this.prices.input_per_mtok_usd * 2 + cr * this.prices.input_per_mtok_usd);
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

  // The smaller of the run's cap and the cap stored in the spend file (R2-M1).
  effectiveCap() {
    if (!this.spendFile) return this.capMicro;
    const c = readSpend(this.spendFile, this.capMicro).cap_usd_micro;
    return Number.isSafeInteger(c) ? Math.min(c, this.capMicro) : this.capMicro;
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

  // Called by the harness before session n (its repetition number).
  setSession(n) {
    this.session = n;
    this.variant = variantFor(this.armCycle, n);
    this.systemText = this.textOf(this.variant);
    this.log.write({ ev: "session", session: n, arm_cycle: this.armCycle, variant: this.variant, system_sha256: sha256hex(Buffer.from(this.systemText)) });
    return this.variant;
  }

  textOf(id) {
    return [this.baseSystemText, ...this.variants[id]].join(" ");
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
      this.log.write({ ev: "plan", session: this.session, variant: this.variant, system_sha256: sha256hex(Buffer.from(this.systemText)), provider: this.provider, refused: this.stopped, input_sha256: sha256hex(planBytes) });
      return { ok: false, err: "BUDGET" };
    }
    // Worst case: every input byte one token, plus a margin for tokens the API
    // adds, plus max_tokens of output (which includes any thinking).
    const worst = this.costMicro(Buffer.byteLength(this.systemText) + Buffer.byteLength(prompt) + this.marginInputTokens, this.maxTokens);
    const total = this.totalSpent();
    const cap = this.effectiveCap();
    if (this.spentMicro + worst > cap || total + worst > cap) {
      this.refused += 1;
      this.saveBudget();
      this.log.write({ ev: "plan", session: this.session, variant: this.variant, system_sha256: sha256hex(Buffer.from(this.systemText)), provider: this.provider, refused: "budget", input_sha256: sha256hex(planBytes), worst_usd_micro: worst, spent_usd_micro: this.spentMicro, total_spent_usd_micro: total });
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
    this.log.write({ ev: "plan", session: this.session, variant: this.variant, system_sha256: sha256hex(Buffer.from(this.systemText)), provider: this.provider, model: this.modelId, input_sha256: sha256hex(planBytes), request: text, reply: reply.text, http_status: reply.status ?? null, error: reply.error ?? null, response_id: reply.id ?? null, request_id: reply.request_id ?? null, stop_reason: reply.stop_reason ?? null, usage: reply.usage ?? null, worst_usd_micro: worst, cost_usd_micro: cost, spent_usd_micro: this.spentMicro, total_spent_usd_micro: this.spendFile ? this.totalSpent() : null, action });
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
    // Deliberately high: only a 401 (the key was refused, nothing ran) is
    // charged 0; every other non-200, and a 200 that does not parse, is
    // charged its worst case.
    const charge = status === 401 ? "none" : "worst";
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
    const headers = { "content-type": "application/json", "x-api-key": key, "anthropic-version": this.apiVersion, "content-length": Buffer.byteLength(body) };
    // HTTP 429: wait for retry-after (at most 60 s; 5 s when absent) and try
    // again, at most twice; after that the call counts as failed.
    let r;
    let retries = 0;
    for (;;) {
      r = await this.transport(body, headers);
      if (r.status !== 429 || retries >= 2) break;
      retries += 1;
      const ra = Number((r.headers ?? {})["retry-after"]);
      const waitMs = Math.min(60_000, Number.isFinite(ra) && ra >= 0 ? ra * 1000 : 5_000);
      this.log.write({ ev: "retry_429", retry: retries, wait_ms: waitMs, request_id: (r.headers ?? {})["request-id"] ?? null });
      await this.sleep(waitMs);
    }
    const out = this.parseAnthropic(r.status, r.headers ?? {}, r.body);
    out.retries_429 = retries;
    return out;
  }

  close() {
    this.log.close();
    this.releaseSpend?.();
    this.releaseSpend = null;
  }
}
