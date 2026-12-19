// Witness reader of the order gate (design 11, 10.5). Its own process (CLI at
// the end) with its own read-only key (USER_DATA only): it saves the account's
// order and trade history as the exchange sends it, hashes every reply, and
// resolves every lost reply from the full history, never from a lookup by id.
//
// Reads: allOrders and myTrades for BTCUSDT and ETHUSDT over windows of at most
// 24 h, from 24 h before the boot start to now, plus the account (balances,
// for the reset check). Paging (P-11 still open): the first page of a window
// by startTime/endTime with limit 1000; when a page is full the next page is
// asked by orderId (fromId for trades) alone and filtered to the window here,
// which works whatever P-11 answers.
//
// Read names (design 11, revision 4): r<NNN> or r<NNN>-<label> from one counter
// per process that counts every read in the order it starts (boot start,
// periodic, lost-reply, boot end), so name order is time order.
//
// Snapshot: <bootDir>/<out>/<read>/<endpoint>-<symbol>-<page>.json (out is
// "witness", or "witness_mock" for the mock witness of 12.3), the reply
// body byte for byte; harness event witness_saved {read, file, sha256} for
// each. onPublish (owner decision R2-W, OFF by default): called with
// { read, files: [{ file, sha256 }] } after each read, for a hook that would
// push the hash list to a public run-journal branch.
//
// Lost replies (design 10.5): resolved at T + 5 s + 30 s on the exchange clock
// (T = the request's timestamp = its round start); a failed read is tried again
// at 60 s and 120 s after the first; after the third failure the result is
// `failed` (lost). One line per resolution in lookups.jsonl:
//   {client_order_id, kind, read, found, result, attempt_no}
// kind new:        found = every orderId with that clientOrderId; 0 not_landed, 1 landed, more replayed
// kind cancel:     landed when every order with the id is CANCELED, else not_landed
// kind cancel_all: client_order_id "cancel_all@<T>"; the set is every boot
//                  order (clientOrderId prefix) with time <= T - 1000 not already
//                  FILLED, EXPIRED or CANCELED by then; landed when the set is
//                  non-empty and all of it is CANCELED, else not_landed
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ExchangeClient, JsonlWriter, banActive, sha256hex, sleep } from "./exchange_client.mjs";

const DAY = 86_400_000;
const pct = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
const FRESH = { BTC: "1.00000000", USDT: "10000.00000000" };

export class Witness {
  constructor({
    baseUrl,
    target = "real",
    keyFile, // PKCS#8 PEM of the read-only Ed25519 key
    apiKeyFile,
    bootDir,
    out = "witness", // folder under bootDir (design 11, 12.3)
    bootStartMs,
    cidPrefix = null, // "ogk-<8 hex>-", for cancel-all resolution
    symbols = ["BTCUSDT", "ETHUSDT"],
    harnessLog = () => {}, // harness.jsonl events
    lookupsLog = () => {}, // lookups.jsonl lines
    trafficLog = () => {}, // the witness's own exchange traffic (not in 13.1; optional)
    onPublish = null,
    onReset = () => {},
    banFile = null,
    clientOpts = {},
    lostDelayMs = 35_000,
    lostRetryMs = [60_000, 120_000],
    clock = () => Date.now(),
  }) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(out)) throw new Error("--out must be a plain folder name");
    Object.assign(this, { target, bootDir, out, bootStartMs, cidPrefix, symbols, harnessLog, lookupsLog, onPublish, onReset, banFile, lostDelayMs, lostRetryMs, clock });
    this.key = crypto.createPrivateKey(fs.readFileSync(keyFile));
    if (this.key.asymmetricKeyType !== "ed25519") throw new Error("witness key must be Ed25519");
    this.client = new ExchangeClient({ target, baseUrl, apiKeyFile, log: trafficLog, banFile, clock, ...clientOpts });
    this.readNo = 0;
    this.seenOrders = new Set();
    this.lastFresh = null;
    this.lost = new Map(); // key -> item
    this.timers = new Set();
    this.pendingLost = new Set();
  }

  async start() {
    await this.client.measureOffset(3);
  }

  signedQuery(params) {
    const payload = `${params}&recvWindow=5000&timestamp=${Math.round(this.client.exchangeNow())}`;
    const sig = crypto.sign(null, Buffer.from(payload, "ascii"), this.key).toString("base64");
    return `${payload}&signature=${pct(sig)}`;
  }

  async get(p, params) {
    if (banActive(this.banFile, "*", this.clock())) return { error: "STOPPED" };
    return this.client.read({ path: p, query: this.signedQuery(params), signed: true, ctx: { why: "witness" } });
  }

  save(readDir, name, o, files, read) {
    const file = path.join(readDir, name);
    const bytes = o.raw ?? Buffer.from(o.body ?? "", "utf8");
    fs.writeFileSync(file, bytes);
    const sha = sha256hex(bytes);
    const rel = path.relative(this.bootDir, file).split(path.sep).join("/");
    files.push({ file: rel, sha256: sha });
    this.harnessLog({ ev: "witness_saved", read, file: rel, sha256: sha });
  }

  // One full read. Returns { read, ok, files, orders, trades, account }.
  readName(label) {
    const n = `r${String(++this.readNo).padStart(3, "0")}`;
    return label ? `${n}-${label}` : n;
  }

  async read(label = null) {
    const read = this.readName(label);
    const readDir = path.join(this.bootDir, this.out, read);
    fs.mkdirSync(readDir, { recursive: true });
    const files = [];
    const orders = [];
    const trades = [];
    let ok = true;
    const end = Math.round(this.client.exchangeNow()) + 1000;
    for (const sym of this.symbols) {
      for (const [ep, p, idName, fromName] of [
        ["allOrders", "/api/v3/allOrders", "orderId", "orderId"],
        ["myTrades", "/api/v3/myTrades", "id", "fromId"],
      ]) {
        let page = 0;
        for (let ws = this.bootStartMs - DAY; ws < end && ok; ws += DAY) {
          const we = Math.min(ws + DAY - 1, end);
          let params = `symbol=${sym}&startTime=${ws}&endTime=${we}&limit=1000`;
          for (;;) {
            const o = await this.get(p, params);
            if (o.error || o.status !== 200) {
              ok = false;
              break;
            }
            page += 1;
            this.save(readDir, `${ep}-${sym}-${page}.json`, o, files, read);
            let list;
            try {
              list = JSON.parse(o.body);
            } catch {
              ok = false;
              break;
            }
            const inWin = list.filter((x) => (x.time ?? 0) >= ws && (x.time ?? 0) <= we);
            (ep === "allOrders" ? orders : trades).push(...inWin);
            if (list.length < 1000 || list.some((x) => x.time > we)) break;
            params = `symbol=${sym}&${fromName}=${list[list.length - 1][idName] + 1}&limit=1000`;
          }
        }
      }
    }
    let account = null;
    if (ok) {
      const o = await this.get("/api/v3/account", "omitZeroBalances=true");
      if (o.error || o.status !== 200) ok = false;
      else {
        this.save(readDir, "account-ALL-1.json", o, files, read);
        try {
          account = JSON.parse(o.body);
        } catch {}
      }
    }
    if (ok) this.checkReset(read, orders, account);
    const summary = { read, ok, files, orders, trades, account };
    if (this.onPublish) {
      try {
        await this.onPublish({ read, files });
      } catch (e) {
        this.harnessLog({ ev: "witness_publish_failed", read, error: String(e?.message ?? e) });
      }
    }
    return summary;
  }

  checkReset(read, orders, account) {
    const ids = new Set(orders.map((o) => `${o.symbol}:${o.orderId}`));
    const missing = [...this.seenOrders].filter((k) => !ids.has(k));
    for (const k of ids) this.seenOrders.add(k);
    const bal = Object.fromEntries((account?.balances ?? []).map((b) => [b.asset, b.free]));
    const fresh = bal.BTC === FRESH.BTC && bal.USDT === FRESH.USDT;
    const fromFresh = this.lastFresh === false && fresh;
    this.lastFresh = fresh;
    if (missing.length || fromFresh) this.onReset({ read, missing, balances_fresh: fromFresh });
  }

  // ---------------------------------------------------------- lost replies
  enqueueLost(item) {
    const key = item.kind === "cancel_all" ? `cancel_all@${item.T}` : `${item.kind}:${item.cid}`;
    if (this.lost.has(key)) return;
    this.lost.set(key, { ...item, key, attempt_no: 0 });
    const due = item.T + this.lostDelayMs - (this.client.offsetMs ?? 0);
    this.schedule(key, due - this.clock());
  }
  schedule(key, ms) {
    const p = new Promise((resolve) => {
      const t = setTimeout(async () => {
        this.timers.delete(t);
        await this.resolveLost(key).catch(() => {});
        resolve();
      }, Math.max(0, ms));
      this.timers.add(t);
    });
    this.pendingLost.add(p);
    p.finally(() => this.pendingLost.delete(p));
  }
  async whenResolved(timeoutMs = 600_000) {
    const deadline = this.clock() + timeoutMs;
    while (this.pendingLost.size) {
      if (this.clock() > deadline) return false;
      await Promise.race([...this.pendingLost, sleep(100)]);
    }
    return true;
  }

  async resolveLost(key) {
    const it = this.lost.get(key);
    it.attempt_no += 1;
    const r = await this.read("lost");
    const ref = it.kind === "cancel_all" ? key : it.cid;
    if (!r.ok) {
      if (it.attempt_no <= this.lostRetryMs.length) {
        const first = it.T + this.lostDelayMs - (this.client.offsetMs ?? 0);
        this.lookupsLog({ client_order_id: ref, kind: it.kind, read: r.read, found: [], result: "failed", attempt_no: it.attempt_no });
        this.schedule(key, first + this.lostRetryMs[it.attempt_no - 1] - this.clock());
        return;
      }
      this.lookupsLog({ client_order_id: ref, kind: it.kind, read: r.read, found: [], result: "failed", attempt_no: it.attempt_no });
      return;
    }
    const res = classifyLost(it, r.orders, this.cidPrefix);
    this.lookupsLog({ client_order_id: ref, kind: it.kind, read: r.read, found: res.found, result: res.result, attempt_no: it.attempt_no });
  }

  // Lost replies from relay.jsonl alone: order kinds with no reply, a 5xx,
  // -1007, 429 or 418, for this witness's target.
  scanRelayLog(file) {
    if (!fs.existsSync(file)) return 0;
    let n = 0;
    for (const t of fs.readFileSync(file, "utf8").split("\n")) {
      if (!t) continue;
      const l = JSON.parse(t);
      const item = lostItemOf(l, this.target);
      if (item) {
        n += 1;
        this.enqueueLost(item);
      }
    }
    return n;
  }

  async close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    await this.client.close();
  }
}

export function lostItemOf(l, target) {
  if (l.dir !== "ex_resp" || l.target !== target) return null;
  let code = null;
  try {
    code = JSON.parse(l.body ?? "null")?.code ?? null;
  } catch {}
  const lost = l.status === null || l.status >= 500 || l.status === 429 || l.status === 418 || code === -1007;
  if (!lost) return null;
  const q = l.query ?? "";
  const pv = (n) => /(?:^|&)NAME=([^&]*)/.source.replace("NAME", n);
  const get = (n) => new RegExp(pv(n)).exec(q)?.[1] ?? null;
  const T = Number(get("timestamp"));
  if (l.method === "POST" && l.url_path === "/api/v3/order") return { kind: "new", cid: get("newClientOrderId"), T, req: l.req };
  if (l.method === "DELETE" && l.url_path === "/api/v3/order") return { kind: "cancel", cid: get("origClientOrderId"), T, req: l.req };
  if (l.method === "DELETE" && l.url_path === "/api/v3/openOrders") return { kind: "cancel_all", cid: null, T, req: l.req };
  return null;
}

export function classifyLost(it, orders, cidPrefix) {
  if (it.kind === "new" || it.kind === "cancel") {
    const xs = orders.filter((o) => o.clientOrderId === it.cid).sort((a, b) => a.time - b.time || a.orderId - b.orderId);
    const found = xs.map((o) => o.orderId);
    if (it.kind === "new") return { found, result: xs.length === 0 ? "not_landed" : xs.length === 1 ? "landed" : "replayed" };
    return { found, result: xs.length > 0 && xs.every((o) => o.status === "CANCELED") ? "landed" : "not_landed" };
  }
  const edge = it.T - 1000;
  const set = orders.filter((o) => (!cidPrefix || String(o.clientOrderId).startsWith(cidPrefix)) && o.symbol === "BTCUSDT" && o.time <= edge && !(["FILLED", "EXPIRED", "CANCELED"].includes(o.status) && (o.updateTime ?? o.time) <= edge));
  return { found: set.map((o) => o.orderId), result: set.length > 0 && set.every((o) => o.status === "CANCELED") ? "landed" : "not_landed" };
}

// "witness" -> lookups.jsonl, "witness_mock" -> lookups_mock.jsonl (design 11).
export function lookupsFileFor(out) {
  return out === "witness" ? "lookups.jsonl" : `lookups${out.replace(/^witness/, "")}.jsonl`;
}

// ------------------------------------------------------------------ CLI
// node tools/order/witness.mjs --base-url <url> --target real|mock --key <pem>
//   --api-key-file <file> --boot-dir <dir> --boot-start-ms <ms> [--cid-prefix ogk-xxxxxxxx-]
//   [--every-ms 600000] [--relay-log <boot>/relay.jsonl] [--ban-file <file>]
//   [--stop-file <file>] [--publish-hook <module exporting default async fn>]
//   [--out witness|witness_mock] (lookups then go to lookups.jsonl or lookups_mock.jsonl)
// Reads at start ("boot-start"), every --every-ms, resolves lost replies from
// the relay log (polled every 5 s, and once more after the stop file), and on
// --stop-file appearing (or SIGINT) takes the "boot-end" read and exits.
async function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
  for (const k of ["base-url", "key", "api-key-file", "boot-dir", "boot-start-ms"]) if (!a[k]) throw new Error(`missing --${k}`);
  const harness = new JsonlWriter(path.join(a["boot-dir"], "harness.jsonl"));
  const out = a.out ?? "witness";
  const lookups = new JsonlWriter(path.join(a["boot-dir"], lookupsFileFor(out)));
  fs.mkdirSync(path.join(a["boot-dir"], out), { recursive: true });
  const traffic = new JsonlWriter(path.join(a["boot-dir"], out, "traffic.jsonl"));
  let onPublish = null;
  if (a["publish-hook"]) onPublish = (await import(new URL(`file:///${path.resolve(a["publish-hook"]).replace(/\\/g, "/")}`))).default;
  let stop = false;
  let resetSeen = false; // after a suspected reset the witness stops without a boot-end read (design 11)
  const w = new Witness({
    baseUrl: a["base-url"],
    target: a.target ?? "real",
    keyFile: a.key,
    apiKeyFile: a["api-key-file"],
    bootDir: a["boot-dir"],
    out,
    bootStartMs: Number(a["boot-start-ms"]),
    cidPrefix: a["cid-prefix"] ?? null,
    harnessLog: (o) => harness.write(o),
    lookupsLog: (o) => lookups.write(o),
    trafficLog: (o) => traffic.write(o),
    banFile: a["ban-file"] ?? null,
    onPublish,
    onReset: (r) => {
      harness.write({ ev: "abort", why: `reset_suspected:${r.read}` });
      stop = true;
      resetSeen = true;
    },
  });
  process.on("SIGINT", () => (stop = true));
  await w.start();
  await w.read("boot-start");
  const every = Number(a["every-ms"] ?? 600_000);
  let next = Date.now() + every;
  while (!stop && !(a["stop-file"] && fs.existsSync(a["stop-file"])) && !w.client.ended) {
    if (a["relay-log"]) w.scanRelayLog(a["relay-log"]);
    if (Date.now() >= next) {
      await w.read();
      next += every;
    }
    await sleep(5000);
  }
  // Revision 5 (design 11): one more scan after the stop file, so a lost reply
  // from the last seconds of the boot is still queued and resolved.
  if (a["relay-log"] && !resetSeen) w.scanRelayLog(a["relay-log"]);
  if (!w.client.ended && !resetSeen) await w.read("boot-end");
  await w.whenResolved(200_000);
  await w.close();
  for (const x of [harness, lookups, traffic]) x.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(String(e?.stack ?? e));
    process.exit(2);
  });
}
