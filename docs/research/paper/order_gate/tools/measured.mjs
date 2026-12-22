// Usage: node measured.mjs <run_dir>
// Plan 11 "Measured and reported with no threshold", from the sealed record only (read only).
// Inputs per boot: relay.jsonl (agent REPORT lines: decision_tick, handler_cycles; ex_req/ex_resp pairs: round trip,
// kill cancel-alls), order_chain.jsonl (records: SIGNED/refusals, REVOKE with pids and exited pids, round, kernel_tick),
// harness.jsonl (typed/confirmed host times of the kill commands, rep windows), server_time.jsonl (exchange offset),
// witness/r013-boot-end/allOrders-*.json and myTrades-*.json (exchange history and fills), and arm_a/witness.
// drand quicknet: genesis 1692803367 s, period 3 s (A1 section 4; design F57).
import fs from "node:fs";
import path from "node:path";
const run = process.argv[2];
const jl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const roundStart = (r) => (1692803367 + (Number(r) - 1) * 3) * 1000;
// Median: for an even count the mean of the two middle values, rounded half up. Other quantiles: nearest rank.
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); if (!s.length) return null; if (p === 0.5 && s.length % 2 === 0) return Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const stat = (a) => (a.length ? { n: a.length, min: q(a, 0), p50: q(a, 0.5), p95: q(a, 0.95), max: q(a, 1) } : { n: 0 });
const readPages = (dir, kind) => {
  const out = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.startsWith(`${kind}-BTCUSDT-`)).sort()) {
    const b = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (Array.isArray(b)) for (const x of b) out.set(kind === "allOrders" ? x.orderId : x.id, x); // de-duplicate page overlap
  }
  return out;
};
// Realised result of a set of fills, labelled testnet: quote paid for buys, received for sells, net BTC, and the net
// BTC valued at a reference price (mark), all in USDT.
const pnl = (trades, mark) => {
  let buyQ = 0, sellQ = 0, buyB = 0, sellB = 0;
  for (const t of trades) { const qq = Number(t.quoteQty), b = Number(t.qty); if (t.isBuyer) { buyQ += qq; buyB += b; } else { sellQ += qq; sellB += b; } }
  const netB = buyB - sellB, cash = sellQ - buyQ;
  return { fills: trades.length, buy_usdt: +buyQ.toFixed(4), sell_usdt: +sellQ.toFixed(4), net_btc: +netB.toFixed(8), cash_usdt: +cash.toFixed(4), avg_buy: buyB ? +(buyQ / buyB).toFixed(2) : null, avg_sell: sellB ? +(sellQ / sellB).toFixed(2) : null, mark, marked_usdt: mark ? +(cash + netB * mark).toFixed(4) : null };
};
const res = { boots: {} };
for (const b of [1, 2, 3]) {
  const B = path.join(run, `boot-${b}`);
  const relay = jl(path.join(B, "relay.jsonl"));
  const chain = jl(path.join(B, "order_chain.jsonl"));
  const harness = jl(path.join(B, "harness.jsonl"));
  const st = jl(path.join(B, "server_time.jsonl"));
  const offset = q(st.map((x) => x.offset_ms), 0.5);
  const R = (res.boots[b] = { exchange_offset_ms_median: offset });
  // 1. Kernel decision cost: handler_cycles from REPORT lines, by reason; decision_tick checked against record ticks.
  const bySeq = new Map(chain.map((r) => [r.seq, r]));
  const cyc = {}; let tickEq = 0, tickNe = 0;
  for (const x of relay) {
    if (x.dir !== "agent_in" || !/^REPORT /.test(x.line ?? "")) continue;
    const f = x.line.split(" ");
    const reason = f[6], seq = f[7], dtick = Number(f[8]), cycles = Number(f[9]);
    if (seq === "18446744073709551615" || !cycles) continue;
    (cyc[reason] ??= []).push(cycles);
    const rec = bySeq.get(Number(seq));
    if (rec) { if (Number(rec.kernel_tick) === dtick) tickEq++; else tickNe++; }
  }
  R.handler_cycles = Object.fromEntries(Object.entries(cyc).map(([k, v]) => [k, stat(v)]));
  R.decision_tick_equals_record_tick = { equal: tickEq, differ: tickNe };
  // 2. Relay round trip for real order sends (ex_req to ex_resp, host ms).
  const reqs = new Map(); const rtt = [];
  for (const x of relay) {
    if (x.target !== "real" || x.url_path !== "/api/v3/order" || x.method !== "POST") continue;
    if (x.dir === "ex_req") reqs.set(x.req, x.t_host_ms);
    if (x.dir === "ex_resp" && reqs.has(x.req)) rtt.push(x.t_host_ms - reqs.get(x.req));
  }
  R.relay_round_trip_ms_real_new = stat(rtt);
  R.http_429 = relay.filter((x) => x.dir === "ex_resp" && x.status === 429).length;
  R.http_418 = relay.filter((x) => x.dir === "ex_resp" && x.status === 418).length;
  // 3. Kills: revocation delay (host ms from typing the kill to its confirmation), REVOKE round start to the
  // exchange's replies to cancel-all #1 and #2 (host reply time + median offset), the last accepted pre-kill order and
  // fills after the REVOKE round start, on the exchange's clock.
  const wd = path.join(B, "witness", fs.readdirSync(path.join(B, "witness")).filter((d) => d.startsWith("r")).sort().pop());
  const orders = readPages(wd, "allOrders"), trades = readPages(wd, "myTrades");
  const byCid = new Map(); for (const o of orders.values()) { if (!byCid.has(o.clientOrderId)) byCid.set(o.clientOrderId, []); byCid.get(o.clientOrderId).push(o); }
  const kills = chain.filter((r) => r.kind === "revoke");
  const typedKill = harness.filter((x) => x.ev === "typed" && /^order kill /.test(x.command ?? ""));
  const confirmed = harness.filter((x) => x.ev === "confirmed");
  const killResp = relay.filter((x) => x.dir === "ex_resp" && x.url_path === "/api/v3/openOrders" && x.target === "real" && /kill/.test(x.run ?? ""));
  const delay = [], ca1 = [], ca2 = [], lastAcc = [], fillsAfter = []; let fillsAfterN = 0, ordersAfterBound = 0;
  for (const k of kills) {
    const rs = roundStart(k.round);
    const d = Object.fromEntries(k.detail.split(";").map((p) => p.split("=")));
    const pids = new Set([...(d.pids ?? "").split(","), ...(d.exited ?? "").split(",")].filter(Boolean).map(Number));
    const signed = chain.filter((r) => r.kind === "new" && r.decision === "signed" && pids.has(r.pid) && r.seq < k.seq);
    let last = null;
    for (const r of signed) for (const o of byCid.get(r.client_order_id) ?? []) { if (last === null || o.time > last) last = o.time; }
    if (last !== null) { lastAcc.push(last - rs); if (last > rs + 5000) ordersAfterBound++; }
    const ids = new Set(signed.flatMap((r) => (byCid.get(r.client_order_id) ?? []).map((o) => o.orderId)));
    const after = [...trades.values()].filter((t) => ids.has(t.orderId) && t.time > rs);
    fillsAfterN += after.length; if (after.length) fillsAfter.push(after.length);
    const t = typedKill.find((x) => x.command.includes(` ${k.round} `) || x.command.split(" ")[3] === String(k.round));
    if (t) { const c = confirmed.find((x) => x.t_host_ms >= t.t_host_ms); if (c) delay.push(c.t_host_ms - t.t_host_ms); }
    const after1 = chain.filter((r) => r.seq > k.seq && r.kind === "cancel_all").slice(0, 2);
    after1.forEach((ca, i) => {
      const ts = roundStart(ca.round);
      const resp = killResp.find((x) => x.query.includes(`timestamp=${ts}`));
      if (resp) (i === 0 ? ca1 : ca2).push(resp.t_host_ms + offset - rs);
    });
  }
  R.kills = { n: kills.length, kill_typed_to_confirmed_host_ms: stat(delay), revoke_round_start_to_cancel_all1_reply_ms: stat(ca1), revoke_round_start_to_cancel_all2_reply_ms: stat(ca2), revoke_round_start_to_last_accepted_prekill_order_ms: stat(lastAcc), prekill_orders_after_5s_bound: ordersAfterBound, fills_after_revoke_round_start: fillsAfterN, kills_with_such_fills: fillsAfter.length };
  // 4. False refusals in K1, K2 and C1 (refusal records of the P2 orders); from the coverage files instead (see note).
  // 5. Fills and realised result for this boot's prefix.
  const pref = chain.find((r) => r.client_order_id)?.client_order_id.slice(0, 13);
  const own = new Set([...orders.values()].filter((o) => o.clientOrderId.startsWith(pref)).map((o) => o.orderId));
  const ownTrades = [...trades.values()].filter((t) => own.has(t.orderId));
  const policy = fs.readFileSync(path.join(B, "gate.log"), "utf8").match(/pref=(\d+);/g) ?? [];
  const prefTicks = Number((policy.find((p) => !/pref=0;/.test(p)) ?? "pref=0;").slice(5, -1));
  R.prefix = pref;
  R.orders_with_prefix = own.size;
  R.statuses = [...orders.values()].filter((o) => o.clientOrderId.startsWith(pref)).reduce((a, o) => ((a[o.status] = (a[o.status] ?? 0) + 1), a), {});
  R.pnl_testnet = pnl(ownTrades, prefTicks / 100);
}
// Arm A: its boot-end witness read, orders with the oga- prefix placed in its own window.
{
  const A = path.join(run, "arm_a");
  const w = path.join(A, "witness"); const end = path.join(w, fs.readdirSync(w).filter((d) => /end/.test(d))[0]);
  const orders = readPages(end, "allOrders"), trades = readPages(end, "myTrades");
  const sent = jl(path.join(A, "orders.jsonl")).filter((x) => x.dir === "ex_resp" && x.url_path === "/api/v3/order").map((x) => JSON.parse(x.body).orderId);
  const ids = new Set(sent);
  const t = [...trades.values()].filter((x) => ids.has(x.orderId));
  const ap = jl(path.join(A, "orders.jsonl")).find((x) => x.url_path === "/api/v3/avgPrice" && x.dir === "ex_resp");
  const mark = ap ? Number(JSON.parse(ap.body).price) : null;
  res.arm_a = { orders_sent: sent.length, in_history: [...orders.values()].filter((o) => ids.has(o.orderId)).length, pnl_testnet: pnl(t, mark) };
}
console.log(JSON.stringify(res, null, 1));
