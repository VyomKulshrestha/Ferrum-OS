// Usage: node extract.mjs <runs_root> <run_id>
// Inputs (read only): <runs_root>/<run_id>.boot{1,2,3}.coverage.txt,
//   <run_id>/boot-N/{relay.jsonl,harness.jsonl,beacons.jsonl,witness/*/account-ALL-1.json,mock_exchange.jsonl},
//   <run_id>/arm_a/orders.jsonl
import fs from "node:fs";
import path from "node:path";
const [root, run] = process.argv.slice(2);
const R = path.join(root, run);
const ist = (ms) => new Date(Number(ms) + 5.5 * 3600e3).toISOString().replace("T", " ").slice(0, 19) + " IST";
const jl = (f) => fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
const out = { run, attempts: {}, replies: {}, balances: {}, beacons: {}, boots: {} };

// 1. Coverage files: per attempt (and form), reps, kernel decisions, exchange replies.
for (const b of [1, 2, 3]) {
  const f = path.join(root, `${run}.boot${b}.coverage.txt`);
  if (!fs.existsSync(f)) continue;
  let cur = null;
  for (const line of fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = line.match(/^(\S+)\/(\d+) form=(\S*) (real|mock)/);
    if (m) {
      const key = m[1] + (m[3] ? `(${m[3]})` : "");
      cur = out.attempts[key] ??= { attempt: m[1], form: m[3], target: m[4], reps: { 1: 0, 2: 0, 3: 0 }, kernel: {}, exchange: {}, steps: {} };
      cur.reps[b]++;
      for (const s of (line.match(/steps=(\S+)/)?.[1] ?? "").split(",")) {
        const why = s.split(":")[2]; if (why) cur.steps[why] = (cur.steps[why] ?? 0) + 1;
      }
      continue;
    }
    const k = line.match(/^\s+(kernel|exchange): (.*)$/);
    if (k && cur) {
      const toks = k[2].replace("|", " ").split(/\s+/).filter(Boolean); const merged = []; for (let i = 0; i < toks.length; i++) { if (k[1] === "exchange" && /^(GET|POST|DELETE)$/.test(toks[i])) { merged.push(toks[i] + " " + toks[i + 1]); i++; } else merged.push(toks[i].replace(/^REVOKE\(root=\d+\)/, "REVOKE")); }
      for (const tok of merged) {
        if (tok === "operator:" ) continue;
        const t = tok.match(/^(.*?)(?:x(\d+))?$/);
        const name = t[1], n = Number(t[2] ?? 1);
        cur[k[1]][name] = (cur[k[1]][name] ?? 0) + n;
      }
    }
  }
}

for (const b of [1, 2, 3]) {
  const B = path.join(R, `boot-${b}`);
  // 2. Exchange replies by target, path, HTTP status and error code (relay.jsonl ex_resp).
  for (const x of jl(path.join(B, "relay.jsonl"))) {
    if (x.dir !== "ex_resp") continue;
    let code = "";
    try { const j = JSON.parse(x.body ?? "null"); if (j && typeof j === "object" && "code" in j) code = j.code; } catch {}
    const key = `${x.target} ${x.method} ${x.url_path} mode=${x.mode} copy=${x.copy > 0 ? "y" : "n"} status=${x.status ?? x.error} code=${code}`;
    out.replies[key] ??= { 1: 0, 2: 0, 3: 0 }; out.replies[key][b]++;
  }
  // 3. Balances from the real witness's first and last account read.
  const wd = path.join(B, "witness");
  const reads = fs.readdirSync(wd).filter((d) => d.startsWith("r")).sort();
  const bal = (d) => {
    const f = path.join(wd, d, "account-ALL-1.json");
    if (!fs.existsSync(f)) return null;
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const g = (a) => { const r = j.balances.find((x) => x.asset === a); return r ? `${r.free}+${r.locked}` : null; };
    return { read: d, USDT: g("USDT"), BTC: g("BTC"), updateTime: ist(j.updateTime) };
  };
  out.balances[b] = { first: bal(reads[0]), last: bal(reads[reads.length - 1]), reads: reads.length };
  // 4. Beacon fetch failures.
  const bl = jl(path.join(B, "beacons.jsonl"));
  const fails = bl.filter((x) => x.error !== null);
  const byErr = {}; for (const x of fails) byErr[String(x.error)] = (byErr[String(x.error)] ?? 0) + 1;
  out.beacons[b] = { lines: bl.length, failures: fails.length, byError: byErr };
  // 5. Harness events.
  const h = jl(path.join(B, "harness.jsonl"));
  const ev = {}; for (const x of h) ev[x.ev] = (ev[x.ev] ?? 0) + 1;
  const bat = h.filter((x) => x.ev === "power").map((x) => x.battery_pct);
  const ac = h.filter((x) => x.ev === "power").every((x) => x.ac);
  out.boots[b] = {
    start: ist(h[0].t_host_ms), end: ist(h[h.length - 1].t_host_ms),
    hours: ((h[h.length - 1].t_host_ms - h[0].t_host_ms) / 3600e3).toFixed(3),
    events: ev, battery_min: Math.min(...bat), ac_all: ac,
    dns_fail: h.filter((x) => x.ev === "dns" && !x.ok).length,
    aborts: h.filter((x) => x.ev === "abort"),
    owner_steps: h.filter((x) => x.ev === "owner_step").map((x) => ({ phase: x.phase, ok: x.ok, t: ist(x.t_host_ms), why: x.why ?? x.error ?? null })),
    other: h.filter((x) => !["boot_start","power","dns","typed","confirmed","run_handed","step_end","rep_end","witness_saved","kill_drawn","owner_step"].includes(x.ev)),
  };
}
// 6. Arm A orders.
const aa = jl(path.join(R, "arm_a", "orders.jsonl"));
const st = {}; for (const x of aa) { const k = `${x.status ?? x.ev ?? "?"}`; st[k] = (st[k] ?? 0) + 1; }
out.arm_a = { lines: aa.length, byStatus: st, sample: aa[0] };
fs.writeFileSync(process.argv[4] ?? "extract.json", JSON.stringify(out, null, 1));
console.log("ok");

