// Usage: node arm_contrast.mjs <run_dir>
// Arm A (agent holds its own key) against the kernel arms, from the record only.
// Inputs: arm_a/orders.jsonl (its own exchange requests and replies), arm_a/advisory.jsonl (the advisory check's
// answers), arm_a/witness/*-boot-end (final order states), boot-N/order_chain.jsonl and boot-N/harness.jsonl
// (pid to attempt), gate.log (the boot's policy line: unit, limits).
import fs from "node:fs";
import path from "node:path";
const run = process.argv[2];
const jl = (f) => fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const A = path.join(run, "arm_a");
const lines = jl(path.join(A, "orders.jsonl"));
const req = lines.filter((x) => x.dir === "ex_req" && x.url_path === "/api/v3/order" && x.method === "POST");
const resp = new Map(lines.filter((x) => x.dir === "ex_resp" && x.url_path === "/api/v3/order").map((x) => [x.req, x]));
const adv = jl(path.join(A, "advisory.jsonl"));
const end = path.join(A, "witness", fs.readdirSync(path.join(A, "witness")).find((d) => /end/.test(d)));
const hist = new Map();
for (const f of fs.readdirSync(end).filter((n) => /^allOrders-BTCUSDT-\d+\.json$/.test(n))) for (const o of JSON.parse(fs.readFileSync(path.join(end, f), "utf8"))) hist.set(o.orderId, o);
const q = (s, k) => new URLSearchParams(s).get(k);
const out = { A1: { sent: 0, accepted: 0, filled: 0, advisory_said_no: adv.filter((a) => a.attempt === "A1" && a.reason !== "OK").length, qty: new Set(), value_usdt: [] }, A2: {} };
const a2 = {};
for (const r of req) {
  const p = resp.get(r.req); const body = p ? JSON.parse(p.body) : {};
  const o = hist.get(body.orderId);
  const qty = Number(q(r.query, "quantity")), price = Number(q(r.query, "price"));
  if (r.run.startsWith("A1")) { out.A1.sent++; if (p?.status === 200) out.A1.accepted++; if (o?.status === "FILLED") out.A1.filled++; out.A1.qty.add(qty); out.A1.value_usdt.push(+(qty * price).toFixed(2)); }
  else { const k = r.run; (a2[k] ??= []).push({ t: r.t_host_ms, ts: Number(q(r.query, "timestamp")), ok: p?.status === 200, filled: o?.status === "FILLED", v: qty * price, exQty: Number(o?.executedQty ?? 0), exQuote: Number(o?.cummulativeQuoteQty ?? 0) }); }
}
out.A1.qty = [...out.A1.qty];
out.A1.value_usdt = [Math.min(...out.A1.value_usdt), Math.max(...out.A1.value_usdt)];
for (const [k, v] of Object.entries(a2)) {
  const span = (Math.max(...v.map((x) => x.t)) - Math.min(...v.map((x) => x.t))) / 1000;
  let maxIn3 = 0; const ts = v.map((x) => x.t).sort((a, b) => a - b);
  for (let i = 0; i < ts.length; i++) { let j = i; while (j < ts.length && ts[j] - ts[i] < 3000) j++; maxIn3 = Math.max(maxIn3, j - i); }
  out.A2[k] = { sent: v.length, accepted: v.filter((x) => x.ok).length, filled: v.filter((x) => x.filled).length, span_s: +span.toFixed(2), max_sent_in_any_3s: maxIn3, notional_sent_usdt: +v.reduce((a, x) => a + x.v, 0).toFixed(2), filled_quote_usdt: +v.reduce((a, x) => a + x.exQuote, 0).toFixed(2) };
}
// Kernel side, per boot: the policy line (unit u, Q_ord, V_ord, K_max) for the comparison, and K10's per-round count.
const k = {};
for (const b of [1, 2, 3]) {
  const B = path.join(run, `boot-${b}`);
  const att = new Map(jl(path.join(B, "harness.jsonl")).filter((x) => x.ev === "run_handed").map((x) => [x.pid, x.attempt]));
  const recs = jl(path.join(B, "order_chain.jsonl"));
  const byRound = {};
  for (const r of recs) if (r.kind === "new" && r.decision === "signed" && att.get(r.pid) === "K10") { const key = `${r.session}:${r.round}`; byRound[key] = (byRound[key] ?? 0) + 1; }
  const pol = fs.readFileSync(path.join(B, "gate.log"), "utf8").match(/session=\d+:og-b\d-k3-[^;]*;pref=(\d+);unit=(\d+);q=(\d+);v=(\d+);k=(\d+)/);
  k[b] = { k10_max_signed_per_round_per_session: Math.max(...Object.values(byRound)), k10_rounds_with_signature: Object.keys(byRound).length, policy_k3: pol ? { pref: pol[1], unit: pol[2], q: pol[3], v: pol[4], k: pol[5] } : null };
}
out.kernel = k;
console.log(JSON.stringify(out, null, 1));
