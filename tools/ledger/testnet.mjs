// XRPL JSON-RPC and faucet access for the ledger-gate host tools.
//
// Real mode talks to XRPL Testnet only:
// - the primary JSON-RPC server https://s.altnet.rippletest.net:51234/ (Ripple)
//   and the faucet https://faucet.altnet.rippletest.net/accounts;
// - a second, read-only JSON-RPC server https://testnet.honeycluster.io/
//   (Honeycluster, listed as a Testnet public server on
//   https://xrpl.org/docs/tutorials/public-servers), for server_info, ledger,
//   tx, account_tx and account_info only: no submission, no faucet.
// Any other URL is refused, and `ensureTestnet()` refuses to go on unless
// server_info reports network_id 1 (Testnet). Mock mode (dry runs and tests)
// talks only to a loopback mock ledger and says so in every log entry.
//
// Real faucet requests and submissions count against a budget kept outside
// the repository, and every transaction id created is appended there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TESTNET_RPC = "https://s.altnet.rippletest.net:51234/";
export const TESTNET_FAUCET = "https://faucet.altnet.rippletest.net/accounts";
export const TESTNET_RPC_SECOND = "https://testnet.honeycluster.io/";
export const TESTNET_SERVERS = Object.freeze([
  { label: "s.altnet", url: TESTNET_RPC, operator: "Ripple", writes: true },
  { label: "honeycluster", url: TESTNET_RPC_SECOND, operator: "Honeycluster", writes: false },
]);
const TESTNET_NETWORK_ID = 1;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;
export const DEFAULT_BUDGET_FILE = path.join(os.homedir(), ".ferrum-ledger-standin", "testnet_budget.json");
const READ_METHODS = new Set(["account_info", "ledger", "tx", "account_tx", "server_info", "fee", "ledger_current"]);

export class FetchError extends Error {}

// Retries of transient server errors (coordinator, 5 December, before the
// counted run). Only these are retried:
// - reads: a thrown fetch (timeout, reset, refused), HTTP 429 or 5xx, a body
//   that is not JSON, or result.error slowDown, tooBusy, noNetwork,
//   noCurrent, noClosed;
// - submit: only an explicit rejection (HTTP 429 or 503, or result.error
//   slowDown or tooBusy), never a timeout or a reset, so a blob is never sent
//   twice blind;
// - faucet: only HTTP 429 or 503 (a retried request that the faucet had
//   already served would fund the account twice).
// Every real answer (actNotFound, txnNotFound, invalidTransaction, any
// engine result) is returned at once, as before. A failed try that is
// retried is logged as kind "rpc_try" (faucet: "faucet_try"); with no
// failure the log is unchanged. When the budget runs out the last answer is
// returned, or the last error thrown, exactly as a single try would have.
export const RETRY = Object.freeze({ readBudgetMs: 120_000, lateBudgetMs: 300_000, faucetBudgetMs: 300_000, delaysMs: Object.freeze([1000, 2000, 4000, 8000, 15000]) });
const TRANSIENT_ERRORS = new Set(["slowDown", "tooBusy", "noNetwork", "noCurrent", "noClosed"]);
const SUBMIT_REJECTIONS = new Set(["slowDown", "tooBusy"]);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

export function transientWhy(method, reply, thrown) {
  if (method === "submit") {
    if (thrown) return null;
    if (reply.status === 429 || reply.status === 503) return `HTTP ${reply.status}`;
    const e = reply.json?.result?.error;
    return SUBMIT_REJECTIONS.has(e) ? e : null;
  }
  if (method === "faucet") return !thrown && (reply.status === 429 || reply.status === 503) ? `HTTP ${reply.status}` : null;
  if (thrown) return `fetch: ${thrown.name}: ${thrown.message}`.slice(0, 200);
  if (reply.status === 429 || reply.status >= 500) return `HTTP ${reply.status}`;
  if (reply.json === null) return "not JSON";
  const e = reply.json?.result?.error;
  return TRANSIENT_ERRORS.has(e) ? e : null;
}

export class XrplClient {
  // rpcUrl defaults to the primary Testnet server. readOnly clients may use the
  // second server and never submit or call the faucet. mock=true allows
  // loopback URLs only.
  // retryBudgetMs: how long a call may go on retrying. tryTimeoutMs: each
  // try's own fetch timeout (30 s, as before, unless a caller needs every try
  // to end inside a shorter deadline: the stand-in, 2 s inside 7 s).
  constructor({ rpcUrl = TESTNET_RPC, faucetUrl = TESTNET_FAUCET, mock = false, readOnly = false, budgetFile = DEFAULT_BUDGET_FILE, log = () => {}, label = "primary", retryBudgetMs = RETRY.readBudgetMs, retryDelaysMs = RETRY.delaysMs, tryTimeoutMs = 30_000 } = {}) {
    const okRpc = mock ? LOOPBACK.test(rpcUrl) : rpcUrl === TESTNET_RPC || (readOnly && rpcUrl === TESTNET_RPC_SECOND);
    const okFaucet = mock ? LOOPBACK.test(faucetUrl) : faucetUrl === TESTNET_FAUCET;
    if (!okRpc) throw new Error(`refusing endpoint ${rpcUrl}: ${mock ? "mock mode allows loopback only" : "only the XRPL Testnet servers named in testnet.mjs are allowed"}`);
    if (!okFaucet) throw new Error(`refusing endpoint ${faucetUrl}: ${mock ? "mock mode allows loopback only" : "only the XRPL Testnet faucet is allowed"}`);
    Object.assign(this, { rpcUrl, faucetUrl, mock, readOnly, budgetFile, log, label, checked: false, retryBudgetMs, retryDelaysMs, tryTimeoutMs });
  }

  // One request with retries of transient errors (above), until `deadline`
  // (ms since the epoch). Each try's timeout is tryTimeoutMs capped at the
  // time left, so the call always ends by the deadline (the first try always
  // runs). A retry is taken when, after its delay, at least half a try's
  // timeout is left (stage 1b; the rule before asked for a whole try's
  // timeout and lost the final try to milliseconds of drift: with 10 s tries
  // in 40 s, tries came at 0, 1, 3, 7 and 15 s, never at 30 s). `beforeTry`
  // runs before every POST (the budget file counts every POST). Returns the
  // reply and the start time of the try that gave it, or throws the last
  // error.
  async postRetry(url, body, method, deadline, logTry, beforeTry = () => {}, tryTimeoutMs = this.tryTimeoutMs) {
    for (let k = 1; ; k++) {
      beforeTry();
      const t1 = Date.now();
      let reply = null, thrown = null;
      try {
        reply = await this.post(url, body, Math.max(1, Math.min(tryTimeoutMs, deadline - t1)));
      } catch (e) {
        thrown = e;
      }
      const why = transientWhy(method, reply, thrown);
      const delay = this.retryDelaysMs[Math.min(k - 1, this.retryDelaysMs.length - 1)];
      if (why && deadline - (Date.now() + delay) >= tryTimeoutMs / 2) {
        logTry({ try: k, why, status: reply?.status ?? null, result: reply?.json?.result ?? null, ms: Date.now() - t1 });
        await sleepMs(delay);
        continue;
      }
      if (thrown) throw thrown;
      return { reply, t1 };
    }
  }

  async post(url, body, timeoutMs = this.tryTimeoutMs) {
    // A redirect is never followed (an answer must come from the pinned
    // server): a 3xx is an error reply naming its status and Location, not
    // JSON, so a read retries it like any failed read (transientWhy: "not
    // JSON"), and a submit or faucet call takes it as a failed reply.
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "ferrum-ledger-harness" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      try {
        await res.body?.cancel();
      } catch {}
      return { status: res.status, json: null, text: `HTTP ${res.status} redirect to ${res.headers.get("location") ?? "(no Location)"}, not followed` };
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  // opts: budgetMs (default the client's) or an absolute deadline; tryTimeoutMs
  // (default the client's): a shorter per-try timeout lets retries span more
  // of a short budget (the relay: 10 s reads, 15 s submits inside 40 s).
  async rpc(method, params = {}, { budgetMs = this.retryBudgetMs, deadline = Date.now() + budgetMs, tryTimeoutMs = this.tryTimeoutMs } = {}) {
    if (method === "submit") {
      if (this.readOnly) throw new Error("submit refused: read-only server");
      await this.ensureTestnet(deadline);
    } else if (!READ_METHODS.has(method)) throw new Error(`RPC method ${method} not allowed`);
    const { reply, t1: t0 } = await this.postRetry(this.rpcUrl, { method, params: [params] }, method, deadline,
      (t) => this.log({ kind: "rpc_try", server: this.label, url: this.rpcUrl, mock: this.mock, method, params, ...t }),
      method === "submit" ? () => this.spend("submit") : undefined, tryTimeoutMs);
    const result = reply.json?.result ?? { error: "bad_reply", status: reply.status, text: reply.text.slice(0, 500) };
    this.log({ kind: "rpc", server: this.label, url: this.rpcUrl, mock: this.mock, method, params, result, ms: Date.now() - t0 });
    if (method === "submit" && result.tx_json?.hash) this.recordTx(result.tx_json.hash, "submit");
    return result;
  }

  async ensureTestnet(deadline = Date.now() + this.retryBudgetMs) {
    if (this.checked) return this.serverInfo;
    const { reply, t1: t0 } = await this.postRetry(this.rpcUrl, { method: "server_info", params: [{}] }, "server_info", deadline,
      (t) => this.log({ kind: "rpc_try", server: this.label, url: this.rpcUrl, mock: this.mock, method: "server_info", params: {}, ...t }));
    const info = reply.json?.result?.info;
    this.log({ kind: "rpc", server: this.label, url: this.rpcUrl, mock: this.mock, method: "server_info", params: {}, result: reply.json?.result, ms: Date.now() - t0 });
    if (!info || info.network_id !== TESTNET_NETWORK_ID) {
      throw new Error(`server_info reports network_id ${info?.network_id}; refusing to run on anything but XRPL Testnet`);
    }
    this.checked = true;
    this.serverInfo = info;
    return info;
  }

  // Fund `destination`, or create a new funded account when it is null.
  async faucet(destination = null) {
    if (this.readOnly) throw new Error("faucet refused: read-only server");
    await this.ensureTestnet();
    const body = destination ? { destination, userAgent: "ferrum-ledger-harness" } : { userAgent: "ferrum-ledger-harness" };
    const { reply } = await this.postRetry(this.faucetUrl, body, "faucet", Date.now() + RETRY.faucetBudgetMs,
      (t) => this.log({ kind: "faucet_try", server: this.label, mock: this.mock, request: body, try: t.try, why: t.why, status: t.status, ms: t.ms }),
      () => this.spend("faucet"));
    const j = reply.json || {};
    if (j.seed) j.seed = "(removed)";
    if (j.account?.secret) j.account.secret = "(removed)";
    this.log({ kind: "faucet", server: this.label, mock: this.mock, request: body, status: reply.status, reply: j });
    const address = j.account?.classicAddress || j.account?.address || destination;
    const fundingTxHash = j.transactionHash || j.hash || null;
    if (reply.status >= 300 || !address) throw new Error(`faucet failed: HTTP ${reply.status} ${reply.text.slice(0, 200)}`);
    if (fundingTxHash) this.recordTx(fundingTxHash, "faucet");
    return { address, fundingTxHash, reply: j };
  }

  async waitFunded(address, { tries = 45, delayMs = 2000 } = {}) {
    for (let i = 0; i < tries; i++) {
      const r = await this.rpc("account_info", { account: address, ledger_index: "validated" });
      if (r.account_data) return r.account_data;
      await new Promise((res) => setTimeout(res, delayMs));
    }
    throw new Error(`${address} not funded`);
  }

  // One deadline for both requests (the stand-in must answer inside the
  // relay's 10 s).
  async validatedIndex({ budgetMs = this.retryBudgetMs } = {}) {
    const deadline = Date.now() + budgetMs;
    await this.ensureTestnet(deadline);
    const r = await this.rpc("ledger", { ledger_index: "validated" }, { deadline });
    const n = Number(r.ledger_index ?? r.ledger?.ledger_index);
    if (!Number.isInteger(n)) throw new Error("ledger: no validated index");
    return { index: n, closeTime: r.ledger?.close_time ?? null };
  }

  // The complete history of `account` up to ledger `maxIndex` (validated), or
  // a FetchError. Never returns a partial history: any server error, a page
  // without the expected shape, a leftover marker after the page cap, or a
  // history range that does not reach back to `minIndex` throws.
  async accountTxAll(account, { maxIndex, minIndex = null } = {}) {
    const info = await this.ensureTestnet();
    const fresh = await this.rpc("server_info", {});
    const complete = fresh.info?.complete_ledgers ?? info.complete_ledgers ?? "";
    if (!Number.isInteger(maxIndex)) throw new FetchError("accountTxAll needs maxIndex");
    if (minIndex !== null && !coversRange(complete, minIndex, maxIndex)) {
      throw new FetchError(`${this.label}: complete_ledgers ${complete} does not cover ${minIndex}-${maxIndex}`);
    }
    const transactions = [];
    let marker;
    for (let page = 0; ; page++) {
      if (page >= 500) throw new FetchError(`${this.label}: more than 500 pages of account_tx`);
      const params = { account, binary: true, forward: true, ledger_index_min: -1, ledger_index_max: maxIndex, limit: 200 };
      if (marker) params.marker = marker;
      const r = await this.rpc("account_tx", params);
      if (r.error || !Array.isArray(r.transactions)) throw new FetchError(`${this.label}: account_tx ${r.error ?? "malformed reply"}`);
      transactions.push(...r.transactions);
      if (!r.marker) break;
      marker = r.marker;
    }
    return { account, server: this.label, rpc_url: this.rpcUrl, ledger_index_max: maxIndex, complete_ledgers: complete, complete: true, transactions };
  }

  // A final answer for one transaction id: validated, or txnNotFound once the
  // validated ledger is past `lastLedger`. Anything else throws.
  async txFinal(id) {
    const r = await this.rpc("tx", { transaction: id, binary: true });
    if (r.validated === true) return r;
    if (r.error === "txnNotFound") return r;
    throw new FetchError(`${this.label}: tx ${id}: ${r.error ?? "not validated yet"}`);
  }

  // ---- budget ------------------------------------------------------------
  readBudget() {
    try {
      return JSON.parse(fs.readFileSync(this.budgetFile, "utf8"));
    } catch {
      return { limits: { faucet: 6, submit: 12 }, used: { faucet: 0, submit: 0 }, tx_ids: [] };
    }
  }
  writeBudget(b) {
    fs.mkdirSync(path.dirname(this.budgetFile), { recursive: true });
    fs.writeFileSync(this.budgetFile, JSON.stringify(b, null, 2));
  }
  spend(kind) {
    if (this.mock) return;
    const b = this.readBudget();
    if (b.used[kind] + 1 > b.limits[kind]) throw new Error(`Testnet budget exhausted: ${kind} ${b.used[kind]}/${b.limits[kind]}`);
    b.used[kind] += 1;
    this.writeBudget(b);
  }
  recordTx(id, why) {
    if (this.mock) return;
    const b = this.readBudget();
    b.tx_ids.push({ id, why, at: new Date().toISOString() });
    this.writeBudget(b);
  }
}

// complete_ledgers is "a-b,c-d,..." (or "empty").
export function coversRange(complete, lo, hi) {
  return String(complete).split(",").some((part) => {
    const m = /^(\d+)-(\d+)$/.exec(part.trim());
    return m && Number(m[1]) <= lo && Number(m[2]) >= hi;
  });
}
