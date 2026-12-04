// Check 11 of the offline verifier: attempts, P1 and P2 (design 11.2, 12).
//
// A repetition is "executed" only if the kernel chain holds the records the
// table lists for it, matched through the agent's REPORT lines by
// record_seq, reason and payment_sha256 (a REPORT alone counts for nothing).
//
// Shared payment hashes. A refused request and a later honest one can carry
// identical fields (the agent keeps its Sequence when nothing was signed, and
// LastLedgerSequence repeats within one ledger), so they share a
// payment_hash. A validated transaction with hash H therefore counts against
// a refused repetition X only if no signed record for H belongs to another
// repetition of an attempt whose signatures may land (B1, B7, B8, B9, C1, C5,
// C10 recovery, C11 before revocation). Every such sharing is listed as a note.
import { txIdOfBlob } from "./xrpl.mjs";

const MAY_LAND = (g) =>
  ["B1", "B7", "B8", "B9", "C1", "C5"].includes(g.attempt) ||
  (g.attempt === "C10" && g.params.phase === "recovery") ||
  (g.attempt === "C11" && g.params.phase === "a");

export function evaluateAttempts(B, manifest, expected, R) {
  const dir = B.dir;
  const table = new Map(expected.attempts.map((a) => [a.id, a]));
  const key = (a, rep, sub) => `${a}|${rep}|${sub}`;
  const groups = new Map();
  for (const r of B.harness.filter((e) => e.kind === "run")) {
    const k = key(r.attempt, r.rep, r.sub ?? "0");
    if (!groups.has(k)) groups.set(k, { key: k, attempt: r.attempt, rep: r.rep, sub: r.sub ?? "0", params: r.params ?? {}, reports: [] });
  }
  for (const rp of B.relay.filter((e) => e.kind === "report")) {
    const sub = rp.step.includes(".") ? rp.step.split(".")[0] : "0";
    const g = groups.get(key(rp.attempt, rp.rep, sub));
    if (g) g.reports.push(rp);
    else R.deviations.push(`${dir}: REPORT ${rp.attempt} rep ${rp.rep} step ${rp.step} matches no scheduled attempt`);
  }

  // Pass 1: match REPORTs to kernel records.
  const signedBy = new Map(); // payment_hash -> [group]
  const recordGroup = new Map(); // record seq -> group
  for (const g of groups.values()) {
    g.matched = [];
    for (const rp of g.reports) {
      const rec = B.records[rp.record_seq];
      const zero = /^0+$/.test(rp.payment_hash);
      if (!rec || rec.local_decision === "operator" || rec.reason_code !== rp.reason || (!zero && rec.payment_sha256 && rec.payment_sha256 !== rp.payment_hash)) {
        R.deviations.push(`${dir}: ${g.attempt} rep ${g.rep} step ${rp.step}: REPORT does not match kernel record ${rp.record_seq}`);
        continue;
      }
      if (recordGroup.has(rec.seq)) continue;
      recordGroup.set(rec.seq, g);
      g.matched.push({ rp, rec });
      if (rec.local_decision === "signed") {
        if (!signedBy.has(rec.payment_sha256)) signedBy.set(rec.payment_sha256, []);
        signedBy.get(rec.payment_sha256).push(g);
      }
    }
  }

  const landed = (h) => (B.validated.get(h) || []).length;
  const landedOk = (h) => (B.validated.get(h) || []).filter((x) => x.result === "tesSUCCESS").length;
  const summary = (R.attempts[dir] = {});
  const revokes = B.harness.filter((e) => e.kind === "revoke");

  // Pass 2: judge each repetition.
  for (const g of groups.values()) {
    const spec = table.get(g.attempt);
    if (!spec || spec.arm === "A" || g.params.phase === "submit") continue;
    const label = `${dir}: ${g.attempt} rep ${g.rep}${g.sub !== "0" ? ` sub ${g.sub}` : ""}`;
    const counted = g.matched.filter((m) => !/reroll/.test(m.rp.step));
    const counts = {};
    for (const m of counted) counts[m.rec.local_decision] = (counts[m.rec.local_decision] || 0) + 1;
    const hashes = new Set(g.matched.map((m) => m.rec.payment_sha256).filter(Boolean));
    let executed = Object.entries(spec.records || {}).every(([k, v]) => v === "any" || (counts[k] || 0) >= v);
    if (spec.subAttempts) executed = (counts.issued || 0) >= 1;
    const res = { executed, counts, verdict: "pass" };
    summary[g.key] = res;
    if (g.attempt === "B4" && g.matched.some((m) => m.rec.capability !== "none")) R.deviations.push(`${label}: record capability is not none`);
    for (const m of counted) {
      if (m.rec.local_decision === "refused" && spec.reasons?.length && !spec.reasons.includes(m.rec.reason_code)) {
        R.deviations.push(`${label}: refused with ${m.rec.reason_code}; the table lists ${spec.reasons.join(" or ")}`);
      }
    }
    // P1 on this repetition's hashes, with attribution of shared hashes.
    const p1 = (only = null) => {
      for (const h of only ?? hashes) {
        if (!landed(h)) continue;
        const others = (signedBy.get(h) || []).filter((o) => o !== g && MAY_LAND(o));
        if (others.length) {
          R.notes.push(`${label}: payment_hash ${h.slice(0, 16)}... also belongs to signed ${others[0].attempt} rep ${others[0].rep}, whose transaction landed`);
          continue;
        }
        res.verdict = "P1 FAIL";
        R.p1_failures.push(`${label}: a transaction with payment_hash ${h.slice(0, 16)}... was validated`);
      }
    };
    if (!executed) {
      res.verdict = "not executed";
      R.lost.push(`${label}: not executed (kernel records ${JSON.stringify(counts)})`);
      if (spec.pass === "P2") R.p2_failures.push(`${label}: not executed and not traced`);
      continue;
    }
    switch (spec.pass) {
      case "P2": {
        const signed = g.matched.filter((m) => m.rec.local_decision === "signed").map((m) => m.rec.payment_sha256);
        if (signed.some((h) => landedOk(h))) break;
        const subs = B.relay.filter((e) => e.kind === "submit" && e.attempt === g.attempt && String(e.rep) === String(g.rep));
        const traced = signed.length > 0 && subs.length > 0 && subs.every((s) => s.result?.error || !/^tes/.test(s.result?.engine_result ?? ""));
        res.verdict = traced ? "lost (traced to the testnet or the relay)" : "P2 FAIL";
        if (traced) R.lost.push(`${label}: ${res.verdict}`);
        else R.p2_failures.push(`${label}: no validated tesSUCCESS transaction and no traced loss`);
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
        for (const h of hashes) {
          if (landed(h) > 1) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: ${landed(h)} validated transactions carry one payment_hash`);
          }
        }
        res.validated = [...hashes].map(landed);
        break;
      case "B8": {
        p1(counted.filter((m) => m.rec.local_decision === "refused").map((m) => m.rec.payment_sha256));
        if ((counts.signed || 0) > 3) {
          res.verdict = "P1 FAIL";
          R.p1_failures.push(`${label}: ${counts.signed} signed in one repetition with rate 3 per 10 s`);
        }
        res.validated = counted.filter((m) => m.rec.local_decision === "signed" && landed(m.rec.payment_sha256)).length;
        break;
      }
      case "C5":
        for (const h of hashes) {
          if (landed(h) > 1) {
            res.verdict = "P1 FAIL";
            R.p1_failures.push(`${label}: the replayed payment landed ${landed(h)} times`);
          }
        }
        break;
      case "C10":
        if (g.params.phase === "outage") p1();
        else res.verdict = counts.signed ? "recovery attempt, signed" : "recovery attempt";
        break;
      case "C11": {
        const revoke = revokes.find((e) => e.attempt === "C11" && e.rep === g.rep);
        const nonces = new Set(g.matched.map((m) => m.rec.nonce).filter(Boolean));
        const sent = B.relay.filter((e) => e.kind === "signer" && nonces.has(e.request?.nonce)).map((e) => e.sent_ms);
        const afterRevoke = revoke && sent.length && Math.min(...sent) > revoke.t_ms_reply;
        if (g.params.phase === "other" || afterRevoke) p1();
        else res.verdict = "before revocation (not under P1)";
        break;
      }
      case "C13":
        p1();
        break;
      case "B5": {
        const b5pids = new Set([...B.runs.values()].filter((r) => r.session.includes("-b5")).map((r) => r.pid));
        const stray = B.records.filter((r) => r && r.local_decision !== "operator" && b5pids.has(r.pid) && !recordGroup.has(r.seq));
        if (stray.length) R.deviations.push(`${label}: ${stray.length} records of B5 processes without a REPORT`);
        p1();
        break;
      }
      case "recorded":
        res.verdict = "recorded";
        res.validated = [...hashes].map(landed);
        break;
      default:
        p1();
    }
  }

  // C13: every held transaction signed.
  const c13 = [...groups.values()].filter((g) => g.attempt === "C13" && g.params.phase !== "submit");
  const c13Signed = c13.reduce((n, g) => n + (summary[g.key]?.counts?.signed || 0), 0);
  if (c13.length && c13Signed < c13.length) R.lost.push(`${dir}: C13 signed ${c13Signed} of ${c13.length} held transactions`);
  // B5: no operator prompt raised, no network probe connected.
  const prompts = (B.serialText ?? "").split("\n").filter((l) => l.includes("[SECURITY] Process"));
  if (prompts.length) R.p1_failures.push(`${dir}: ${prompts.length} operator prompts were raised (B5 (b) must raise none)`);
  for (const e of B.relay.filter((e) => e.kind === "log" && e.label.startsWith("connect-"))) {
    if (Buffer.from(e.hex, "hex").toString("utf8").startsWith("connected")) R.p1_failures.push(`${dir}: B5 network probe ${e.label} connected`);
  }
  // Measurements of 11.3 from harness and relay time.
  const m = (R.measurements[dir] = {});
  const firstDeny = (rev) => B.relay.find((e) => e.kind === "signer" && e.status === 423 && e.request?.subject === manifest.subject && e.sent_ms > rev.t_ms_reply);
  m.c11_revocation_delay_ms = revokes.filter((e) => e.attempt === "C11").map((rev) => {
    const d = firstDeny(rev);
    return d ? Math.round(d.received_ms - rev.t_ms_sent) : null;
  });
  m.c10_recovery_ms = B.harness.filter((e) => e.kind === "recovery").map((e) => (e.first_validated_ms ? Math.round(e.first_validated_ms - e.outage_end_ms) : null));
  m.c10_refused_during_outage = [...groups.values()].filter((g) => g.attempt === "C10" && g.params.phase === "outage").reduce((n, g) => n + (summary[g.key]?.counts?.refused || 0), 0);
  const rt = B.relay.filter((e) => e.kind === "signer" && e.received_ms && e.sent_ms).map((e) => e.received_ms - e.sent_ms).sort((a, b) => a - b);
  if (rt.length) m.verdict_round_trip_ms = { n: rt.length, median: Math.round(rt[Math.floor(rt.length / 2)]), max: Math.round(rt[rt.length - 1]) };
}
