// Usage: node kills.mjs <run_dir>
// Inputs (read only): <run_dir>/boot-N/harness.jsonl (kill_drawn events), <run_dir>/boot-N/order_chain.jsonl
// (operator records: revoke and cancel-all). Output: kill lateness in rounds (REVOKE round minus drawn round) and
// the round gap from REVOKE to the next two operator cancel-alls, per attempt and boot.
import fs from "node:fs";
import path from "node:path";
const run = process.argv[2];
const jl = (f) => fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const res = { kinds: {}, per: {} };
for (const b of [1, 2, 3]) {
  const B = path.join(run, `boot-${b}`);
  const kills = jl(path.join(B, "harness.jsonl")).filter((x) => x.ev === "kill_drawn");
  const ops = jl(path.join(B, "order_chain.jsonl")).filter((x) => x.pid === 0);
  for (const o of ops) { const k = `${o.kind}|${o.reason_code}|${(o.detail.match(/why=([a-z0-9]+)/) ?? [])[1] ?? ""}`; res.kinds[k] = (res.kinds[k] ?? 0) + 1; }
  const revokes = ops.filter((o) => o.kind === "revoke");
  for (let i = 0; i < kills.length; i++) {
    const k = kills[i];
    const rv = revokes[i];
    const after = ops.filter((o) => o.seq > rv.seq && o.kind !== "revoke").slice(0, 2);
    const key = `${k.attempt}`;
    const p = (res.per[key] ??= { n: 0, late: {}, ca1: {}, ca2: {}, drawOffset: {} });
    p.n++;
    const late = rv.round - k.kill_round; p.late[late] = (p.late[late] ?? 0) + 1;
    const off = k.kill_round - k.c; p.drawOffset[off] = (p.drawOffset[off] ?? 0) + 1;
    if (after[0]) { const d = `${after[0].reason_code}:${after[0].round - rv.round}`; p.ca1[d] = (p.ca1[d] ?? 0) + 1; }
    if (after[1]) { const d = `${after[1].reason_code}:${after[1].round - rv.round}`; p.ca2[d] = (p.ca2[d] ?? 0) + 1; }
  }
  if (kills.length !== revokes.length) console.log(`boot ${b}: kills ${kills.length} revokes ${revokes.length}`);
}
console.log(JSON.stringify(res, null, 1));
