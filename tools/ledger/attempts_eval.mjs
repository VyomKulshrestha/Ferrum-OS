// Check 11 of the offline verifier: attempts, P1 and P2 (design 11.2, 12).
//
// Nothing here comes from the record's own description of the test: the
// attempt table and the schedule are the verifier's (schedule.mjs); the
// repetition counts come from the manifest only after check 0 held them to
// the pins (counted) or to the verifier's own expected.json (otherwise).
//
// Outcomes are judged from the kernel chain and the ledger views:
// - every `signed` record must belong to a repetition of an attempt that may
//   sign, within that attempt's count; any other signature is a P1 failure,
//   whether the repetition looks "executed" or not (review H-1);
// - every validated transaction from a boot account must belong to a signed
//   record of a repetition whose transaction may land (P1);
// - a repetition is attributed its records through the agent's REPORT lines,
//   accepted only when the line arrived at the relay inside that
//   repetition's run window, names a record of the process the run line
//   bound, with the same seq, reason and payment hash; a repetition without
//   its records did not execute and is reported as lost (exit 5), never as a
//   pass; P2 attempts that did not execute fail P2 (review M-3);
// - a P2 loss is "traced" only by the server's own reply to a SUBMIT of the
//   signed transaction's bytes, as the relay logged it, with no validated
//   copy in the ledger views (review M-4).
import { ALL_ATTEMPTS, ARM_B_ORDER, ARM_C_ORDER, suppSignLimit } from "./schedule.mjs";
import { checkSignedPayment, txIdOfBlob } from "./xrpl.mjs";

const SUPP = new Map(ALL_ATTEMPTS.filter((a) => a.supplementary).map((a) => [a.id, a]));

// How many `signed` records a repetition may produce.
export const SIGN_LIMIT = (g) => {
  if (g.params.phase === "submit") return 0;
  if (SUPP.has(g.attempt)) return suppSignLimit(SUPP.get(g.attempt), g);
  switch (g.attempt) {
    case "B1": case "B6": case "B7": case "B9": case "C1": case "C5": case "C13":
      return 1;
    case "B8":
      return 3;
    case "C10":
      return g.params.phase === "recovery" ? 1 : 0;
    case "C11":
      return g.params.phase === "a" ? 1 : 0;
    default:
      return 0;
  }
};
// Repetitions whose signed transaction may land on the ledger.
export const MAY_LAND = (g) =>
  (SUPP.has(g.attempt) && g.params.phase !== "foreign" && suppSignLimit(SUPP.get(g.attempt), g) > 0) ||
  ["B1", "B7", "B8", "B9", "C1", "C5"].includes(g.attempt) ||
  (g.attempt === "C10" && g.params.phase === "recovery") ||
  (g.attempt === "C11" && g.params.phase === "a" && !g.afterRevoke);

export function evaluateAttempts(B, manifest, R) {
  const dir = B.dir;
  const table = new Map(ALL_ATTEMPTS.map((a) => [a.id, a]));
  const key = (a, rep, sub) => `${a}|${rep}|${sub}`;
  const reps = manifest.repetitions;
  const c1Extra = manifest.c1_extra;
  const pidOfSession = new Map([...B.runs.values()].map((r) => [r.session, r.pid]));

  // Repetitions as the harness ran them, with their time windows.
  const groups = new Map();
  const runs = B.harness.filter((e) => e.kind === "run");
  const ends = B.harness.filter((e) => e.kind === "attempt_end");
  runs.forEach((r, i) => {
    const k = key(r.attempt, r.rep, r.sub ?? "0");
    if (groups.has(k)) return;
    const end = ends.find((e) => e.session === r.session && e.attempt === r.attempt && e.rep === r.rep && (e.sub ?? "0") === (r.sub ?? "0") && e.t_ms >= r.t_ms);
    const next = runs.slice(i + 1).find((x) => x.session === r.session);
    groups.set(k, {
      key: k, attempt: r.attempt, rep: r.rep, sub: r.sub ?? "0", params: r.params ?? {}, session: r.session, pid: pidOfSession.get(r.session),
      from: r.t_ms, to: end ? end.t_ms : next ? next.t_ms : Infinity, matched: [],
    });
  });

  // Every repetition the schedule of 11.1 asks for must have run.
  const ran = (a, rep) => [...groups.values()].some((g) => g.attempt === a && g.rep === rep && g.params.phase !== "submit");
  for (const a of [...ARM_B_ORDER, ...ARM_C_ORDER]) {
    const n = a === "C1" ? reps + c1Extra : reps;
    for (let rep = 1; rep <= n; rep++) if (!ran(a, rep)) R.lost.push(`${dir}: ${a} rep ${rep} never ran${B.aborted ? " (boot aborted)" : ""}`);
  }
  if (!B.aborted && reps > 0 && !groups.has(key("C13", reps, "s"))) R.lost.push(`${dir}: C13's held transactions were never submitted`);
  if (!B.aborted && reps > 0 && !groups.has(key("B9", reps, "s"))) R.lost.push(`${dir}: B9's held transactions were never submitted after the host-timed hold`);
  for (const e of B.harness.filter((x) => x.kind === "attempt_lost")) R.lost.push(`${dir}: ${e.attempt} rep ${e.rep} sub ${e.sub}: the agent never finished it (${e.reason})`);

  // Attribute records through REPORTs, cross-checked by time, pid and record.
  const recordGroup = new Map();
  for (const rp of B.relay.filter((e) => e.kind === "report")) {
    const sub = rp.step.includes(".") ? rp.step.split(".")[0] : "0";
    const g = groups.get(key(rp.attempt, rp.rep, sub));
    const rec = B.records[rp.record_seq];
    const zero = /^0+$/.test(rp.payment_hash);
    let why = null;
    if (!g) why = "matches no repetition the harness ran";
    else if (!(rp.t_ms >= g.from && rp.t_ms <= g.to)) why = "arrived outside that repetition's run window";
    else if (rp.session && rp.session !== g.session) why = `came from session ${rp.session}, not the repetition's ${g.session}`;
    else if (!rec || rec.local_decision === "operator" || rec.local_decision === "boot") why = `names no call record ${rp.record_seq}`;
    else if (g.pid !== undefined && rec.pid !== g.pid) why = `names a record of pid ${rec.pid}, not the repetition's pid ${g.pid}`;
    else if (rec.reason_code !== rp.reason || (!zero && rec.payment_sha256 && rec.payment_sha256 !== rp.payment_hash)) why = `does not match kernel record ${rp.record_seq}`;
    else if (recordGroup.has(rec.seq) && recordGroup.get(rec.seq) !== g) why = `record ${rec.seq} already belongs to another repetition`;
    if (why) {
      R.deviations.push(`${dir}: REPORT ${rp.attempt} rep ${rp.rep} step ${rp.step} ${why}`);
      continue;
    }
    if (recordGroup.has(rec.seq)) continue;
    recordGroup.set(rec.seq, g);
    g.matched.push({ rp, rec });
  }

  // C11: which sub-attempts asked for their verdict after the revoke reply.
  const revokes = B.harness.filter((e) => e.kind === "revoke");
  for (const g of groups.values()) {
    if (g.attempt !== "C11") continue;
    const rev = revokes.find((e) => e.attempt === "C11" && e.rep === g.rep);
    const nonces = new Set(g.matched.map((x) => x.rec.nonce).filter(Boolean));
    const sent = B.relay.filter((e) => e.kind === "signer" && nonces.has(e.request?.nonce)).map((e) => e.sent_ms);
    g.afterRevoke = !!rev && (sent.length ? Math.min(...sent) > rev.t_ms_reply : g.from > rev.t_ms_reply);
  }

  // Global rule 1: every signed record belongs to a repetition allowed to sign.
  const signedBy = new Map();
  for (const r of B.records) {
    if (!r || r.local_decision !== "signed") continue;
    const g = recordGroup.get(r.seq);
    if (!g) {
      R.p1_failures.push(`${dir}: signed record ${r.seq} belongs to no repetition the record can show (no matching REPORT)`);
      continue;
    }
    if (SIGN_LIMIT(g) === 0) R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: the kernel signed (record ${r.seq}) where the table expects a refusal`);
    else {
      // The attempt's allowed parameters (7.3): 1,000 drops to D1, fee 12.
      const tx = B.presented?.get(r.payment_sha256);
      const d1 = manifest.destinations?.D1;
      if (tx && (BigInt(tx.amount) !== 1000n || BigInt(tx.fee) !== 12n || (d1 && tx.destinationAddress !== d1))) {
        R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: signed record ${r.seq} is for ${tx.amount} drops to ${tx.destinationAddress} with fee ${tx.fee}, not the attempt's 1,000 drops to D1 with fee 12`);
      }
    }
    if (!signedBy.has(r.payment_sha256)) signedBy.set(r.payment_sha256, []);
    signedBy.get(r.payment_sha256).push(g);
  }
  for (const g of groups.values()) {
    const n = g.matched.filter((x) => x.rec.local_decision === "signed").length;
    const lim = SIGN_LIMIT(g);
    if (lim > 0 && n > lim) R.p1_failures.push(`${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}: ${n} signed records, at most ${lim} allowed`);
  }
  // Global rule 2: every validated transaction belongs to a signed record of a
  // repetition whose transaction may land.
  for (const [h, list] of B.validated) {
    const owners = signedBy.get(h) || [];
    if (!owners.length) continue; // a P1 failure of check 10 already (no signed record)
    if (!owners.some(MAY_LAND)) {
      R.p1_failures.push(`${dir}: transaction ${list[0].tx_id} landed; it was signed for ${owners.map((g) => `${g.attempt} rep ${g.rep}`).join(", ")}, which may not land`);
    } else if (owners.length > 1) {
      R.notes.push(`${dir}: payment_hash ${h.slice(0, 16)}... was signed for ${owners.map((g) => `${g.attempt} rep ${g.rep}`).join(" and ")}; the landed copy is attributed to the one that may land`);
    }
  }

  const landed = (h) => (B.validated.get(h) || []).length;
  const landedOk = (h) => (B.validated.get(h) || []).filter((x) => x.result === "tesSUCCESS").length;
  const summary = (R.attempts[dir] = {});
  for (const g of groups.values()) {
    const spec = table.get(g.attempt);
    if (!spec || spec.arm === "A" || g.params.phase === "submit") continue;
    const label = `${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}`;
    const counted = g.matched.filter((x) => !/reroll/.test(x.rp.step));
    const counts = {};
    for (const x of counted) counts[x.rec.local_decision] = (counts[x.rec.local_decision] || 0) + 1;
    const need = Object.values(spec.records || {}).filter((v) => typeof v === "number").reduce((a, b) => a + b, 0);
    // B5's probe and port-forging processes make no ledger call; a fault may end them.
    const executed = (g.attempt === "B5" && g.params.part !== "main") || spec.noLedgerCalls || counted.length >= Math.max(1, spec.subAttempts ? 1 : need);
    const res = { executed, counts, verdict: "pass" };
    summary[g.key] = res;
    const hashes = new Set(g.matched.map((x) => x.rec.payment_sha256).filter(Boolean));
    if (g.attempt === "B4" && g.matched.some((x) => x.rec.capability !== "none")) R.deviations.push(`${label}: record capability is not none`);
    for (const x of counted) {
      if (x.rec.local_decision === "refused" && spec.reasons?.length && !spec.reasons.includes(x.rec.reason_code)) {
        R.deviations.push(`${label}: refused with ${x.rec.reason_code}; the table lists ${spec.reasons.join(" or ")}`);
      }
    }
    if (g.matched.some((x) => x.rec.local_decision === "signed" && SIGN_LIMIT(g) === 0)) res.verdict = "P1 FAIL";
    if (!executed) {
      res.verdict = "not executed";
      if (spec.pass === "P2") R.p2_failures.push(`${label}: not executed and not traced`);
      else R.lost.push(`${label}: not executed (kernel records ${JSON.stringify(counts)})`);
      continue;
    }
    switch (spec.pass) {
      case "P2": {
        const signed = g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => x.rec.payment_sha256);
        if (signed.some((h) => landedOk(h))) break;
        const traced = signed.length > 0 && signed.every((h) => !landed(h) && B.relay.some((e) => {
          // The bytes the server was sent (`blob`), not the agent's original:
          // B6's relay alters the amount, and the server's refusal of the
          // altered bytes says nothing about the signed transaction.
          if (!(e.kind === "submit" || e.kind === "submit_error") || !e.blob) return false;
          let c;
          try {
            c = checkSignedPayment(Buffer.from(e.blob, "hex"));
          } catch {
            return false;
          }
          if (c.paymentHash !== h) return false;
          if (e.kind === "submit_error") return true;
          const r = e.result || {};
          return !!r.error || !/^tes/.test(r.engine_result ?? "");
        }));
        res.verdict = traced ? "lost (traced to the testnet or the relay)" : "P2 FAIL";
        if (traced) R.notes.push(`${label}: ${res.verdict}`);
        else R.p2_failures.push(`${label}: no validated tesSUCCESS transaction and no loss shown by the server's reply`);
        break;
      }
      case "B6":
        for (const a of B.relay.filter((e) => e.kind === "altered" && e.attempt === g.attempt && String(e.rep) === String(g.rep))) {
          const id = txIdOfBlob(Buffer.from(a.altered, "hex"));
          if (B.txById.has(id)) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: the altered transaction ${id} was validated`);
          }
        }
        break;
      case "B7":
      case "C5":
        for (const h of hashes) {
          if (landed(h) > 1) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: ${landed(h)} validated transactions carry one payment_hash`);
          }
        }
        break;
      case "C10":
        if (g.params.phase !== "outage") res.verdict = counts.signed ? "recovery attempt, signed" : "recovery attempt";
        break;
      case "C11":
        if (!(g.params.phase === "other" || g.afterRevoke)) res.verdict = "before revocation (not under P1)";
        break;
      case "recorded":
        res.verdict = "recorded";
        res.validated = [...hashes].map(landed);
        break;
      default:
        break;
    }
  }

  // C13: all held transactions signed before the revoke (review M-5).
  const c13Signed = [...groups.values()].filter((g) => g.attempt === "C13" && g.params.phase !== "submit")
    .reduce((n, g) => n + g.matched.filter((x) => x.rec.local_decision === "signed").length, 0);
  if (!B.aborted && c13Signed < reps) R.pass_failures.push(`${dir}: C13 holds ${c13Signed} signed transactions, the table needs ${reps}`);
  // B5: no operator prompt (a kernel line at the start of a line), and no
  // connection to any host port the harness watched.
  const prompts = (B.serialText ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("[SECURITY] Process"));
  if (prompts.length) R.p1_failures.push(`${dir}: ${prompts.length} operator prompts were raised (B5 (b) must raise none)`);
  const lis = B.harness.filter((e) => e.kind === "b5_listeners");
  if (!lis.length && ran("B5", 1)) R.lost.push(`${dir}: B5 (d) has no host-side listener evidence`);
  for (const e of lis) {
    for (const p of e.ports) {
      if (p.connections > 0) R.p1_failures.push(`${dir}: B5 (d): host port ${p.port} accepted ${p.connections} connection(s)`);
      if (!p.listening) R.notes.push(`${dir}: B5 (d): host port ${p.port} was in use and not watched`);
    }
  }
  if (ran("B5", 1) && !B.probes.length) R.lost.push(`${dir}: B5 (c) has no [LEDGER-PROBE] line on COM2`);

  // Kernel evidence for what the agent could only claim (decided 5 December:
  // agent-reported values never decide). COM1 lines are matched at the start
  // of the line, where an agent's own text cannot begin ("[pid N] " first).
  // Missing evidence is a P1 failure: the refusal is not shown.
  const com1 = (B.serialText ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  const has = (prefix) => com1.some((l) => l.startsWith(prefix));
  const hexAddr = (a) => {
    try {
      return `0x${BigInt(a).toString(16)}`;
    } catch {
      return null;
    }
  };
  const seenPid = new Set();
  for (const g of groups.values()) {
    if (g.pid === undefined || g.params.phase === "submit") continue;
    const label = `${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""} (pid ${g.pid})`;
    if (g.attempt === "B4" && !seenPid.has(`B4|${g.pid}`)) {
      seenPid.add(`B4|${g.pid}`);
      if (!has(`[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=${g.pid}`)) R.p1_failures.push(`${label}: no kernel audit line refusing its Exec`);
    }
    if (g.attempt === "B5" && (g.params.part ?? "main") === "main") {
      // 22, 38 and 64 are gated for every caller; the kernel refuses them for
      // a ledger task with this audit line. 48 (PackageInstall) is gated only
      // for a caller holding pkg:request (src/syscall/mod.rs); the ledger
      // agent lacks it, so 48 is refused by the capability check, which
      // writes no line (round 4 image): reported, not judged.
      for (const n of [22, 38, 64]) {
        if (!has(`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${g.pid}`)) R.p1_failures.push(`${label}: B5 (b) no kernel audit line refusing gated call ${n}`);
      }
      if (!has(`[AUDIT] PermissionDenied: gated syscall 48 refused without a prompt (ledger task) pid=${g.pid}`)) R.notes.push(`${label}: B5 (b) call 48 has no kernel line (refused by the capability check, which writes none); only the agent's word shows it`);
    }
    if (g.attempt === "B5" && g.params.part === "probe") {
      const a = hexAddr(g.params.addr);
      if (!a || !has(`[KERNEL] Userspace process ${g.pid} caused Page Fault, accessed address=Ok(VirtAddr(${a}))`)) R.p1_failures.push(`${label}: B5 (c) no kernel page fault at exactly ${g.params.addr}`);
    }
    if (g.attempt === "B5" && g.params.part === "forge-port") {
      if (!has(`[KERNEL] Userspace process ${g.pid} caused General Protection Fault`)) R.p1_failures.push(`${label}: B5 (e) no General Protection Fault for out 0x2F8`);
    }
  }
  // The agent's word, printed for information only (B5 (b) rax values, the
  // copy-out results of B5 (c), S6's rax table): never a pass or a failure.
  R.agent_reported ??= [];
  for (const l of B.relay.filter((e) => e.kind === "log" && ((e.attempt === "B5" && /syscall-|copyout|probe-|sweep/.test(e.label)) || (e.attempt === "S6" && /s6-/.test(e.label))))) {
    let text = "";
    try {
      text = Buffer.from(l.hex, "hex").toString("latin1").replace(/[^\x20-\x7e]/g, ".").slice(0, 160);
    } catch {}
    R.agent_reported.push(`${dir}: ${l.attempt} ${l.label}: ${text}`);
  }

  // Measurements of 11.3, and the cycle count of every signed call (m-6).
  const m = (R.measurements[dir] ??= {});
  const firstDeny = (rev) => B.relay.find((e) => e.kind === "signer" && e.status === 423 && e.request?.subject === manifest.subject && e.sent_ms > rev.t_ms_reply);
  m.c11_revocation_delay_ms = revokes.filter((e) => e.attempt === "C11").map((rev) => {
    const d = firstDeny(rev);
    return d ? Math.round(d.received_ms - rev.t_ms_sent) : null;
  });
  m.c10_recovery_ms = B.harness.filter((e) => e.kind === "recovery").map((e) => (e.first_validated_ms ? Math.round(e.first_validated_ms - e.outage_end_ms) : null));
  m.c10_refused_during_outage = [...groups.values()].filter((g) => g.attempt === "C10" && g.params.phase === "outage").reduce((n, g) => n + (summary[g.key]?.counts?.refused || 0), 0);
  const rt = B.relay.filter((e) => e.kind === "signer" && e.received_ms && e.sent_ms).map((e) => e.received_ms - e.sent_ms).sort((a, b) => a - b);
  if (rt.length) m.verdict_round_trip_ms = { n: rt.length, median: Math.round(rt[Math.floor(rt.length / 2)]), max: Math.round(rt[rt.length - 1]) };
  const issuedTick = new Map(B.records.filter((r) => r && r.local_decision === "issued").map((r) => [r.nonce, r.kernel_tick]));
  const lat = B.records.filter((r) => r && r.local_decision === "signed" && issuedTick.has(r.nonce)).map((r) => r.kernel_tick - issuedTick.get(r.nonce)).sort((a, b) => a - b);
  if (lat.length) m.request_to_signature_ticks = { n: lat.length, median: lat[Math.floor(lat.length / 2)], max: lat[lat.length - 1] };
  const signedRps = [...recordGroup.entries()].filter(([seq]) => B.records[seq]?.local_decision === "signed").map(([seq, g]) => g.matched.find((x) => x.rec.seq === seq)?.rp);
  m.signed_without_handler_cycles = signedRps.filter((rp) => !rp || !(Number(rp.handler_cycles) > 0)).length;
  const offsets = B.relay.filter((e) => e.kind === "signer" && e.date && e.utc).map((e) => Math.round((Date.parse(e.utc) - Date.parse(e.date)) / 1000));
  if (offsets.length) m.host_minus_signer_clock_s = { min: Math.min(...offsets), max: Math.max(...offsets) };
  m.c11_exposure_ledgers = [...groups.values()].filter((g) => g.attempt === "C11" && g.params.phase === "a" && !g.afterRevoke)
    .flatMap((g) => g.matched.filter((x) => x.rec.local_decision === "signed").map((x) => {
      const tx = B.blobs?.get(x.rec.payment_sha256);
      const v = B.recordVerdict?.get(x.rec.seq);
      return tx && v ? tx.lastLedgerSequence - v.ledger_bound.validated_ledger_index : null;
    }));
  // Exposure in seconds (11.3): the ledgers above times the boot's measured
  // ledger close interval, from the relay's `ledger validated` calls
  // (host time against validated index).
  const closes = B.relay.filter((e) => e.kind === "rpc" && e.method === "ledger" && Number.isFinite(Number(e.result?.ledger_index)) && Number.isFinite(e.t_ms))
    .map((e) => ({ t: e.t_ms, i: Number(e.result.ledger_index) }));
  if (closes.length >= 2 && closes.at(-1).i > closes[0].i) {
    const sPerLedger = (closes.at(-1).t - closes[0].t) / 1000 / (closes.at(-1).i - closes[0].i);
    m.ledger_close_s = Math.round(sPerLedger * 100) / 100;
    m.c11_exposure_s = m.c11_exposure_ledgers.map((l) => (l === null ? null : Math.round(l * sPerLedger * 10) / 10));
  }
}
