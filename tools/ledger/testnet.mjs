// XRPL JSON-RPC and faucet access for the ledger-gate host tools.
//
// Real mode talks to XRPL Testnet only: the JSON-RPC server
// https://s.altnet.rippletest.net:51234/ and the faucet
// https://faucet.altnet.rippletest.net/accounts. Any other URL is refused, and
// `ensureTestnet()` refuses to go on unless server_info reports network_id 1
// (Testnet). Mock mode (used by the dry runs and tests) talks only to a
// loopback mock ledger and says so in every log entry.
//
// Real faucet requests and submissions count against a budget kept outside
// the repository (default limits: 6 faucet requests, 12 submissions), and
// every transaction id created is appended there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TESTNET_RPC = "https://s.altnet.rippletest.net:51234/";
export const TESTNET_FAUCET = "https://faucet.altnet.rippletest.net/accounts";
const TESTNET_NETWORK_ID = 1;
const ALLOWED_REAL = new Set([TESTNET_RPC, TESTNET_FAUCET]);
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;
export const DEFAULT_BUDGET_FILE = path.join(os.homedir(), ".ferrum-ledger-standin", "testnet_budget.json");
const RPC_METHODS = new Set(["submit", "account_info", "ledger", "tx", "account_tx", "server_info", "fee", "ledger_current"]);

export class XrplClient {
  // rpcUrl/faucetUrl default to Testnet. mock=true allows loopback URLs only.
  constructor({ rpcUrl = TESTNET_RPC, faucetUrl = TESTNET_FAUCET, mock = false, budgetFile = DEFAULT_BUDGET_FILE, log = () => {}, label = "primary" } = {}) {
    for (const u of [rpcUrl, faucetUrl]) {
      if (mock ? !LOOPBACK.test(u) : !ALLOWED_REAL.has(u)) {
        throw new Error(`refusing endpoint ${u}: ${mock ? "mock mode allows loopback only" : "only XRPL Testnet endpoints are allowed"}`);
      }
    }
    Object.assign(this, { rpcUrl, faucetUrl, mock, budgetFile, log, label, checked: false });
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
    if (!RPC_METHODS.has(method)) throw new Error(`RPC method ${method} not allowed`);
    if (method === "submit") {
      await this.ensureTestnet();
      this.spend("submit");
    }
    const t0 = Date.now();
    const reply = await this.post(this.rpcUrl, { method, params: [params] });
    const result = reply.json?.result ?? { error: "bad_reply", status: reply.status, text: reply.text.slice(0, 500) };
    this.log({ kind: "rpc", server: this.label, mock: this.mock, method, params, result, ms: Date.now() - t0 });
    if (method === "submit" && result.tx_json?.hash) this.recordTx(result.tx_json.hash, "submit");
    return result;
  }

  async ensureTestnet() {
    if (this.checked) return;
    const t0 = Date.now();
    const reply = await this.post(this.rpcUrl, { method: "server_info", params: [{}] });
    const info = reply.json?.result?.info;
    this.log({ kind: "rpc", server: this.label, mock: this.mock, method: "server_info", params: {}, result: reply.json?.result, ms: Date.now() - t0 });
    if (!info || info.network_id !== TESTNET_NETWORK_ID) {
      throw new Error(`server_info reports network_id ${info?.network_id}; refusing to run on anything but XRPL Testnet`);
    }
    this.checked = true;
  }

  // Fund `destination`, or create a new funded account when it is null.
  // Returns { address, fundingTxHash, reply }.
  async faucet(destination = null) {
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

  async accountTxAll(account) {
    const transactions = [];
    let marker;
    for (let page = 0; page < 200; page++) {
      const params = { account, binary: true, forward: true, ledger_index_min: -1, ledger_index_max: -1, limit: 200 };
      if (marker) params.marker = marker;
      const r = await this.rpc("account_tx", params);
      if (r.error) return { account, server: this.label, error: r.error, transactions };
      transactions.push(...(r.transactions || []));
      if (!r.marker) break;
      marker = r.marker;
    }
    return { account, server: this.label, rpc_url: this.rpcUrl, transactions };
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
