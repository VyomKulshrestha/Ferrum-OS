// Usage: node figdata.mjs <runs_root> <run_id> > figdata.json
// Data for the report's figures, from the record (read only):
//  budgets: budget_ms of every exchange reply to a signed request in boot-N/relay.jsonl, by class and boot;
//  kills:   per kill, ms from the REVOKE round start to the exchange's replies to cancel-all #1 and #2 (host reply
//           time + the boot's median offset from boot-N/server_time.jsonl), from boot-N/order_chain.jsonl;
//  refusals: kernel decisions by reason, summed from <run_id>.bootN.coverage.txt.
import fs from "node:fs";
import path from "node:path";
const [root, id] = process.argv.slice(2);
const run = path.join(root, id);
const jl = (f) => fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const rs = (r) => (1692803367 + (Number(r) - 1) * 3) * 1000;
const med = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : Math.round((s[n / 2 - 1] + s[n / 2]) / 2); };
const out = { budgets: {}, kills: [], refusals: {} };
for (const b of [1, 2, 3]) {
  const B = path.join(run, `boot-${b}`);
  const relay = jl(path.join(B, "relay.jsonl"));
  for (const x of relay) {
    if (x.dir !== "ex_resp" || x.budget_ms == null) continue;
    let c;
    if (x.url_path === "/api/v3/openOrders") c = /kill1/.test(x.run ?? "") ? "cancel-all #1 (kill)" : /kill2/.test(x.run ?? "") ? "cancel-all #2 (kill)" : "cancel-all (sweep)";
    else if (x.url_path === "/api/v3/order" && x.method === "DELETE") c = `cancel (${x.target})`;
    else if (x.url_path === "/api/v3/order") c = x.target === "real" ? "new order (real)" : x.mode === "normal" ? "new order (mock, K19)" : `new order (mock, ${x.mode}${x.copy > 0 ? ", copy" : ""})`;
    else continue;
    ((out.budgets[c] ??= { 1: [], 2: [], 3: [] })[b]).push(x.budget_ms);
  }
  const off = med(jl(path.join(B, "server_time.jsonl")).map((x) => x.offset_ms));
  const chain = jl(path.join(B, "order_chain.jsonl"));
  const kr = relay.filter((x) => x.dir === "ex_resp" && x.url_path === "/api/v3/openOrders" && /kill/.test(x.run ?? ""));
  for (const k of chain.filter((r) => r.kind === "revoke")) {
    const cas = chain.filter((r) => r.seq > k.seq && r.kind === "cancel_all").slice(0, 2);
    const t = cas.map((c) => { const r = kr.find((x) => x.query.includes(`timestamp=${rs(c.round)}`)); return r ? r.t_host_ms + off - rs(k.round) : null; });
    out.kills.push({ boot: b, round: k.round, ca1_ms: t[0], ca2_ms: t[1], ca2_rounds: cas[1] ? cas[1].round - k.round : null });
  }
  const cov = fs.readFileSync(path.join(root, `${id}.boot${b}.coverage.txt`), "utf8").replace(/^\uFEFF/, "");
  for (const line of cov.split(/\r?\n/)) {
    const m = line.match(/^\s+kernel: (.*)$/); if (!m) continue;
    for (const tok of m[1].split("|")[0].trim().split(/\s+/)) {
      const t = tok.match(/^(new|cancel|grant|tighten):([A-Z_]+)(?:x(\d+))?$/);
      if (!t || t[2] === "SIGNED" || t[2] === "APPLIED" || t[2] === "GRANTED") continue;
      out.refusals[t[2]] = (out.refusals[t[2]] ?? 0) + Number(t[3] ?? 1);
    }
  }
}
console.log(JSON.stringify(out));
