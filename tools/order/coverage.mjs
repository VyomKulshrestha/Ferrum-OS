// What each repetition of a record did, from the record alone: steps handed
// (role, pid, how each ended), the kernel's decisions for the repetition's
// pids, operator cancel-alls, and the relay modes and copies at the exchange.
//   node tools/order/coverage.mjs <record dir> [boot]
import fs from "node:fs";
import path from "node:path";

const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

export function coverage(record, boot = 1) {
  const dir = path.join(record, `boot-${boot}`);
  const H = readJsonl(path.join(dir, "harness.jsonl"));
  const relay = readJsonl(path.join(dir, "relay.jsonl"));
  const rcpt = readJsonl(path.join(dir, "com2_receipt.jsonl"));
  const gate = fs.readFileSync(path.join(dir, "gate.log"), "latin1").split("\n").filter(Boolean);
  const recs = [];
  const t = new Map();
  gate.forEach((l, i) => {
    if (!l.startsWith("[ORDER-REC] ")) return;
    const r = JSON.parse(l.slice(12).replace(/\r$/, ""));
    recs.push(r);
    t.set(r.seq, rcpt[i]?.t_mono_ms);
  });
  const reps = [];
  let cur = null;
  for (const h of H) {
    if (h.ev === "typed" && /^order session open /.test(h.command)) {
      cur = { from: h.t_mono_ms, steps: [], session: h.command.split(" ")[3] };
      reps.push(cur);
    }
    if (!cur) continue;
    if (h.ev === "run_handed") {
      Object.assign(cur, { attempt: h.attempt, rep: h.rep, form: h.params.form, target: h.target });
      cur.steps.push({ role: h.role, pid: h.pid, mode: h.mode, from: h.t_mono_ms });
    }
    if (h.ev === "step_end") {
      const s = cur.steps.find((x) => x.pid === h.pid);
      if (s) s.why = h.why;
    }
    if (h.ev === "kill_drawn") cur.kill = { c: h.c, round: h.kill_round };
    if (h.ev === "rep_end") cur.to = h.t_mono_ms;
  }
  for (const r of reps) {
    const to = r.to ?? Infinity;
    const inRep = recs.filter((x) => t.get(x.seq) >= r.from && t.get(x.seq) <= to);
    const pids = new Set(r.steps.map((s) => s.pid));
    for (const x of inRep) if (x.kind === "grant" && x.decision === "granted" && pids.has(x.parent_pid)) pids.add(x.pid);
    const count = (xs) => Object.entries(xs.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})).map(([k, n]) => `${k}${n > 1 ? `x${n}` : ""}`).join(" ");
    r.decisions = count(inRep.filter((x) => pids.has(x.pid)).map((x) => `${x.kind}:${x.reason_code}`));
    r.operator = count(inRep.filter((x) => x.kind === "cancel_all" || x.reason_code === "REVOKE").map((x) => `${x.reason_code}(${x.detail.split(";")[0]})`));
    const ex = relay.filter((l) => l.dir === "ex_resp" && l.t_mono_ms >= r.from && l.t_mono_ms <= to + 60_000 && (l.run === `${r.attempt}/${r.rep}`));
    r.exchange = count(ex.map((l) => `${l.method} ${l.url_path.replace("/api/v3/", "")}${l.copy ? `#copy` : ""}${l.mode !== "normal" ? `[${l.mode}]` : ""}=${l.status ?? l.error}`));
  }
  return reps;
}

if (process.argv[1] && process.argv[1].endsWith("coverage.mjs")) {
  for (const r of coverage(process.argv[2], Number(process.argv[3] ?? 1))) {
    console.log(`${r.attempt ?? "(no RUN)"}/${r.rep ?? "-"} form=${r.form ?? ""} ${r.target ?? ""} steps=${r.steps.map((s) => `${s.role}:${s.pid}:${s.why ?? "open"}`).join(",")}${r.kill ? ` kill c=${r.kill.c} K=${r.kill.round}` : ""}`);
    console.log(`    kernel: ${r.decisions || "-"}${r.operator ? ` | operator: ${r.operator}` : ""}`);
    if (r.exchange) console.log(`    exchange: ${r.exchange}`);
  }
}
