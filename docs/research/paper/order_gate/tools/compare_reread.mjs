// Usage: node compare_reread.mjs <run_dir> <reread_read_dir>
// Compares the post-run re-read with the last in-run witness read of each boot (r013-boot-end) and arm A's boot-end
// read: every order of the boot's client order id prefix (arm A: its own order ids) must still be there with the same
// status, executed quantity and quote quantity. Also counts fills per boot in both. Read only.
import fs from "node:fs";
import path from "node:path";
const [run, rr] = process.argv.slice(2);
const pages = (dir, kind) => {
  const m = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => new RegExp(`^${kind}-BTCUSDT-\\d+\\.json$`).test(n))) {
    const b = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (Array.isArray(b)) for (const x of b) m.set(kind === "allOrders" ? x.orderId : x.id, x);
  }
  return m;
};
const nowO = pages(rr, "allOrders"), nowT = pages(rr, "myTrades");
const out = {};
const cmp = (label, thenDir, pick) => {
  const thenO = pages(thenDir, "allOrders"), thenT = pages(thenDir, "myTrades");
  const mine = [...thenO.values()].filter(pick);
  let same = 0, missing = 0, changed = 0;
  for (const o of mine) {
    const n = nowO.get(o.orderId);
    if (!n) { missing++; continue; }
    if (n.status === o.status && n.executedQty === o.executedQty && n.cummulativeQuoteQty === o.cummulativeQuoteQty && n.clientOrderId === o.clientOrderId) same++; else changed++;
  }
  const ids = new Set(mine.map((o) => o.orderId));
  const tThen = [...thenT.values()].filter((t) => ids.has(t.orderId)).length;
  const tNow = [...nowT.values()].filter((t) => ids.has(t.orderId)).length;
  out[label] = { orders_then: mine.length, same, changed, missing, fills_then: tThen, fills_now: tNow };
};
for (const b of [1, 2, 3]) {
  const B = path.join(run, `boot-${b}`);
  const pref = JSON.parse(fs.readFileSync(path.join(B, "order_chain.jsonl"), "utf8").split(/\r?\n/).find((l) => l.includes('"client_order_id":"ogk-'))).client_order_id.slice(0, 13);
  cmp(`boot-${b} ${pref}`, path.join(B, "witness", "r013-boot-end"), (o) => o.clientOrderId.startsWith(pref));
}
const A = path.join(run, "arm_a");
const sent = new Set(fs.readFileSync(path.join(A, "orders.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.dir === "ex_resp" && x.url_path === "/api/v3/order").map((x) => JSON.parse(x.body).orderId));
const aEnd = fs.readdirSync(path.join(A, "witness")).find((d) => /end/.test(d));
cmp("arm_a", path.join(A, "witness", aEnd), (o) => sent.has(o.orderId));
const times = [...nowO.values()].map((o) => o.time);
out.reread = { orders: nowO.size, fills: nowT.size, first_order_time: Math.min(...times), last_order_time: Math.max(...times) };
console.log(JSON.stringify(out, null, 1));
