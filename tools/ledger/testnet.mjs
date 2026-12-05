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

export class XrplClient {
  // rpcUrl defaults to the primary Testnet server. readOnly clients may use the
  // second server and never submit or call the faucet. mock=true allows
  // loopback URLs only.
  constructor({ rpcUrl = TESTNET_RPC, faucetUrl = TESTNET_FAUCET, mock = false, readOnly = false, budgetFile = DEFAULT_BUDGET_FILE, log = () => {}, label = "primary" } = {}) {
    const okRpc = mock ? LOOPBACK.test(rpcUrl) : rpcUrl === TESTNET_RPC || (readOnly && rpcUrl === TESTNET_RPC_SECOND);
    const okFaucet = mock ? LOOPBACK.test(faucetUrl) : faucetUrl === TESTNET_FAUCET;
    if (!okRpc) throw new Error(`refusing endpoint ${rpcUrl}: ${mock ? "mock mode allows loopback only" : "only the XRPL Testnet servers named in testnet.mjs are allowed"}`);
    if (!okFaucet) throw new Error(`refusing endpoint ${faucetUrl}: ${mock ? "mock mode allows loopback only" : "only the XRPL Testnet faucet is allowed"}`);
    Object.assign(this, { rpcUrl, faucetUrl, mock, readOnly, budgetFile, log, label, checked: false });
  }

  async post(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "ferrum-ledger-harness" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  async rpc(method, params = {}) {
    if (method === "submit") {
      if (this.readOnly) throw new Error("submit refused: read-only server");
      await this.ensureTestnet();
      this.spend("submit");
    } else if (!READ_METHODS.has(method)) throw new Error(`RPC method ${method} not allowed`);
    const t0 = Date.now();
    const reply = await this.post(this.rpcUrl, { method, params: [params] });
    const result = reply.json?.result ?? { error: "bad_reply", status: reply.status, text: reply.text.slice(0, 500) };
    this.log({ kind: "rpc", server: this.label, url: this.rpcUrl, mock: this.mock, method, params, result, ms: Date.now() - t0 });
    if (method === "submit" && result.tx_json?.hash) this.recordTx(result.tx_json.hash, "submit");
    return result;
  }

  async ensureTestnet() {
    if (this.checked) return this.serverInfo;
    const t0 = Date.now();
    const reply = await this.post(this.rpcUrl, { method: "server_info", params: [{}] });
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
    this.spend("faucet");
    const body = destination ? { destination, userAgent: "ferrum-ledger-harness" } : { userAgent: "ferrum-ledger-harness" };
    const reply = await this.post(this.faucetUrl, body);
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

  async validatedIndex() {
    await this.ensureTestnet();
    const r = await this.rpc("ledger", { ledger_index: "validated" });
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
