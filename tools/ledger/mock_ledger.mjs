// MOCK XRPL LEDGER for the dry runs and tests. NOT XRPL. It serves the
// JSON-RPC methods the tools use (submit, account_info, ledger, tx,
// account_tx, server_info, fee, ledger_current) and a faucet at /accounts on
// a loopback port, closes a ledger every `closeMs`, applies Payments signed
// with a valid Ed25519 signature in Sequence order, and returns the engine
// results the attempts rely on (tesSUCCESS, tefPAST_SEQ, tefALREADY,
// tefMAX_LEDGER, terPRE_SEQ, invalidTransaction). Every reply carries
// "mock": true. The second "server" for check 10 is the same state served
// under /second/.
import crypto from "node:crypto";
import http from "node:http";
import { checkSignedPayment, addressFromAccountId } from "./xrpl.mjs";
import { mockMeta } from "./xrpl_meta.mjs";

const RESULT_CODE = { tesSUCCESS: 0, tecUNFUNDED_PAYMENT: 104, tecNO_DST_INSUF_XRP: 123 };

export class MockLedger {
  constructor({ closeMs = 300, startIndex = 1_000_000, faucetDrops = 100_000_000n } = {}) {
    this.closeMs = closeMs;
    this.validated = startIndex;
    this.startIndex = startIndex;
    this.secondLag = 0;
    this.hiddenFromSecond = new Set();
    this.closeTimes = new Map([[startIndex, Date.now()]]);
    this.accounts = new Map(); // address -> { balance, sequence, txs: [ids] }
    this.txs = new Map(); // id -> { blob, decoded, ledger_index, result, meta, validated }
    this.pending = []; // ids in arrival order
    this.faucetDrops = faucetDrops;
  }

  start() {
    this.timer = setInterval(() => this.close(), this.closeMs);
  }
  // No ledger closes until resume(); requests are answered as usual.
  pause() {
    clearInterval(this.timer);
    this.timer = null;
  }
  resume() {
    if (!this.timer && !this.stopped) this.start();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  close() {
    const index = this.validated + 1;
    const keep = [];
    let txIndex = 0;
    for (const id of this.pending) {
      const t = this.txs.get(id);
      const d = t.decoded;
      const acct = this.accounts.get(d.accountAddress);
      if (!acct || (d.lastLedgerSequence !== null && d.lastLedgerSequence < index)) {
        t.dropped = "tefMAX_LEDGER";
        continue;
      }
      if (d.sequence > acct.sequence) {
        keep.push(id);
        continue;
      }
      if (d.sequence < acct.sequence) {
        t.dropped = "tefPAST_SEQ";
        continue;
      }
      let result = "tesSUCCESS";
      const dest = this.accounts.get(d.destinationAddress);
      if (acct.balance < d.amount + d.fee) result = "tecUNFUNDED_PAYMENT";
      else if (!dest) result = "tecNO_DST_INSUF_XRP";
      acct.balance -= d.fee;
      acct.sequence += 1;
      if (result === "tesSUCCESS") {
        acct.balance -= d.amount;
        dest.balance += d.amount;
        dest.txs.push(id);
      }
      acct.txs.push(id);
      Object.assign(t, { ledger_index: index, result, meta: mockMeta(txIndex++, RESULT_CODE[result]), validated: true });
    }
    this.pending = keep;
    this.validated = index;
    this.closeTimes.set(index, Date.now());
  }

  fund(address) {
    const a = this.accounts.get(address) ?? { balance: 0n, sequence: this.validated, txs: [] };
    a.balance += this.faucetDrops;
    this.accounts.set(address, a);
    return crypto.randomBytes(32).toString("hex").toUpperCase();
  }

  submit(blobHex) {
    let d;
    try {
      d = checkSignedPayment(Buffer.from(blobHex, "hex"));
    } catch (e) {
      return { error: "invalidTransaction", error_exception: `fails local checks: ${e.message}`, mock: true };
    }
    const id = d.txId;
    const tx_json = { hash: id, Sequence: d.sequence, LastLedgerSequence: d.lastLedgerSequence };
    const reply = (engine_result) => ({ engine_result, tx_blob: blobHex.toUpperCase(), tx_json, accepted: engine_result === "tesSUCCESS", mock: true });
    const known = this.txs.get(id);
    if (known?.validated) return reply("tefPAST_SEQ");
    if (known && !known.dropped) return reply("tefALREADY");
    const acct = this.accounts.get(d.accountAddress);
    if (!acct) return reply("terNO_ACCOUNT");
    if (d.sequence < acct.sequence) return reply("tefPAST_SEQ");
    if (d.lastLedgerSequence !== null && d.lastLedgerSequence <= this.validated) return reply("tefMAX_LEDGER");
    // As rippled's open ledger: a Sequence that follows the account's queued
    // transactions without a gap is accepted (tesSUCCESS); only a gap gives
    // terPRE_SEQ. (Before 5 December the mock compared with the validated
    // Sequence alone, so the second of two back-to-back payments got
    // terPRE_SEQ: seen as B7 after B1, B8, C11 and S4 on the real image.)
    let open = acct.sequence;
    const queued = this.pending.map((x) => this.txs.get(x).decoded).filter((x) => x.accountAddress === d.accountAddress).map((x) => x.sequence);
    while (queued.includes(open)) open++;
    this.txs.set(id, { id, blob: blobHex.toUpperCase(), decoded: d, validated: false });
    this.pending.push(id);
    return reply(d.sequence > open ? "terPRE_SEQ" : "tesSUCCESS");
  }

  // `view` "second" is the second server: it lags `secondLag` ledgers behind,
  // and test hooks can hide transactions from it (`hiddenFromSecond`).
  rpc(method, p = {}, view = "first") {
    const m = { mock: true };
    const second = view === "second";
    const validated = second ? this.validated - (this.secondLag ?? 0) : this.validated;
    const visible = (t) => t.validated && t.ledger_index <= validated && !(second && this.hiddenFromSecond?.has(t.id));
    switch (method) {
      case "server_info":
        return { info: { network_id: 1, build_version: "MOCK-LEDGER", complete_ledgers: `${this.startIndex}-${validated}`, validated_ledger: { seq: validated } }, ...m };
      case "fee":
        return { drops: { open_ledger_fee: "10", base_fee: "10" }, ...m };
      case "ledger_current":
        return { ledger_current_index: this.validated + 1, ...m };
      case "ledger":
        return {
          ledger_index: validated, validated: true,
          ledger: { ledger_index: String(validated), close_time: Math.floor((this.closeTimes.get(validated) ?? Date.now()) / 1000) - 946684800 },
          ...m,
        };
      case "account_info": {
        const a = this.accounts.get(p.account);
        if (!a) return { error: "actNotFound", ...m };
        let seq = a.sequence;
        if (p.ledger_index === "current") {
          const queued = this.pending.map((id) => this.txs.get(id).decoded).filter((d) => d.accountAddress === p.account).map((d) => d.sequence);
          while (queued.includes(seq)) seq++;
        }
        return { account_data: { Account: p.account, Balance: a.balance.toString(), Sequence: seq }, ledger_current_index: this.validated + 1, ...m };
      }
      case "tx": {
        const t = this.txs.get(String(p.transaction).toUpperCase());
        if (!t || !visible(t)) return { error: "txnNotFound", ...m };
        // Binary `tx` replies carry the blob as `tx`, as rippled 3.5 does.
        return { tx: t.blob, meta: t.meta, hash: p.transaction.toUpperCase(), ledger_index: t.ledger_index, validated: true, ...m };
      }
      case "account_tx": {
        const a = this.accounts.get(p.account);
        if (!a) return { error: "actNotFound", ...m };
        const start = p.marker ? Number(p.marker) : 0;
        const limit = p.limit ?? 200;
        const max = Number.isInteger(p.ledger_index_max) && p.ledger_index_max >= 0 ? Math.min(p.ledger_index_max, validated) : validated;
        const all = a.txs.filter((id) => visible(this.txs.get(id)) && this.txs.get(id).ledger_index <= max);
        if (this.failAccountTx) return { error: this.failAccountTx, ...m };
        const ids = all.slice(start, start + limit);
        const transactions = ids.map((id) => {
          const t = this.txs.get(id);
          return { tx_blob: t.blob, meta: t.meta, ledger_index: t.ledger_index, validated: true };
        });
        const r = { account: p.account, transactions, ...m };
        if (start + limit < all.length) r.marker = String(start + limit);
        return r;
      }
      case "submit":
        return this.submit(String(p.tx_blob));
      default:
        return { error: "unknownCmd", ...m };
    }
  }

  listen(port = 0) {
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
        // Injected transient errors (tests of testnet.mjs's retries): the
        // first queued fault whose method (or "faucet") and path prefix match
        // is used once; it answers before the request is processed.
        const method = req.url.endsWith("/accounts") ? "faucet" : body.method;
        const p0 = (body.params || [])[0] ?? {};
        // `every: n` fails only each n-th matching request.
        const fi = (this.faults ??= []).findIndex((f) => f.method === method && (!f.prefix || req.url.startsWith(f.prefix))
          && Object.entries(f.params ?? {}).every(([k, v]) => p0[k] === v)
          && (!f.every || (f.seen = (f.seen ?? 0) + 1) % f.every === 0));
        if (fi >= 0) {
          const f = this.faults[fi];
          if (!(f.count > 1)) this.faults.splice(fi, 1);
          else f.count -= 1;
          (this.faultLog ??= []).push({ method, url: req.url, kind: f.kind });
          if (f.kind === "drop") return req.socket.destroy();
          if (f.kind === "hang") await new Promise((r) => setTimeout(r, f.ms ?? 12_000));
          else if (f.kind === "slowDown") return res.end(JSON.stringify({ result: { error: "slowDown", status: "error" } }));
          else if (f.kind === "html") return res.end("<html>busy</html>");
          else {
            res.writeHead(Number(f.kind));
            return res.end("Server is overloaded");
          }
        }
        let out;
        if (req.url.endsWith("/accounts")) {
          const address = body.destination || addressFromAccountId(crypto.randomBytes(20));
          const hash = this.fund(address);
          out = { account: { classicAddress: address, address }, amount: Number(this.faucetDrops / 1_000_000n), transactionHash: hash, mock: true };
        } else {
          if (res.destroyed) return;
          const second = req.url.startsWith("/second/");
          // The second view is read-only, as the real second server is used.
          out = { result: second && body.method === "submit" ? { error: "notAllowed", mock: true } : this.rpc(body.method, (body.params || [])[0], second ? "second" : "first") };
        }
        const text = JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(text);
      });
    });
    return new Promise((resolve) => this.server.listen(port, "127.0.0.1", () => resolve(this.server.address().port)));
  }
}
