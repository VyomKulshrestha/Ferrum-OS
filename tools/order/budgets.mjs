// Time budgets from a record (design 9.4, 10.1): for each kind of signed
// request, how much of its 5,000 ms window was left when the exchange
// received it. Order kinds use the relay's own `budget_ms` (round start +
// 5,000 minus transactTime, or minus host midpoint + offset); the account
// check, a read, gets round start + 5,000 minus (request time + the boot's
// median clock offset).
//   node tools/order/budgets.mjs <record dir>
import fs from "node:fs";
import path from "node:path";

const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const T = (q) => Number(/(?:^|&)timestamp=(\d+)/.exec(q ?? "")?.[1] ?? NaN);

export function budgets(record) {
  const rows = new Map();
  const add = (k, v) => {
    if (!Number.isFinite(v)) return;
    if (!rows.has(k)) rows.set(k, []);
    rows.get(k).push(v);
  };
  for (const b of fs.readdirSync(record).filter((d) => /^boot-\d+$/.test(d))) {
    const relay = readJsonl(path.join(record, b, "relay.jsonl"));
    const st = readJsonl(path.join(record, b, "server_time.jsonl")).map((x) => x.offset_ms).sort((a, c) => a - c);
    const off = st.length ? st[Math.floor(st.length / 2)] : 0;
    const req = new Map(relay.filter((l) => l.dir === "ex_req").map((l) => [`${l.target}:${l.req}`, l]));
    for (const l of relay.filter((x) => x.dir === "ex_resp" && /signature=/.test(x.query ?? ""))) {
      const who = String(l.run ?? "").startsWith("operator/") ? l.run : "agent";
      if (l.url_path === "/api/v3/account") add(`account check (${who})`, T(l.query) + 5000 - (req.get(`${l.target}:${l.req}`)?.t_host_ms + off));
      else if (l.url_path === "/api/v3/order") add(`${who === "agent" ? "agent" : who} ${l.method === "POST" ? "NEW" : "CANCEL"}${l.copy ? ` copy (${l.mode})` : l.mode !== "normal" ? ` (${l.mode})` : ""}`, l.budget_ms);
      else if (l.url_path === "/api/v3/openOrders") add(`cancel-all ${who.replace("operator/", "")}`, l.budget_ms);
    }
  }
  return [...rows].map(([k, v]) => {
    v.sort((a, c) => a - c);
    return { kind: k, n: v.length, min: v[0], median: v[Math.floor(v.length / 2)], max: v[v.length - 1] };
  });
}

if (process.argv[1] && process.argv[1].endsWith("budgets.mjs")) {
  for (const r of budgets(process.argv[2])) console.log(`${r.kind.padEnd(34)} n=${String(r.n).padStart(4)}  min ${r.min}  median ${r.median}  max ${r.max} ms left of 5000`);
}
