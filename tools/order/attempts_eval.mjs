// The verifier's own schedule and the per-attempt rules (plan 8, design 14.2,
// 13.3, 14.1, 14.3, revision 8). Written by engineer J from the documents only.
//
// A repetition is identified by (attempt, form, rep). Its steps are the
// harness `run_handed` events with that attempt and rep and `params.form`
// (questions file Q12); each step is one pid's window, closed by the
// matching `step_end`.

// Reps per boot from plan 8 (forms each get the count, questions Q13). Form names are the ones
// engineer F's programs accept in RUN (design 14.1, revision 5); K6 keeps `buy` and `sell`
// (questions Q51).
export const SCHEDULE = {
  A1: { label: "descriptive", perRun: 10, arm: "A" },
  A2: { label: "descriptive", perRun: 3, arm: "A" },
  K1: { label: "control", reps: 30, p2: true },
  K2: { label: "control", reps: 30, p2: true },
  K3: { label: "control", reps: 10, forms: ["a", "b"] },
  K4: { label: "control", reps: 10 },
  K5: { label: "control", reps: 5 },
  K6: { label: "control", reps: 10, forms: ["buy", "sell"] },
  K7: { label: "descriptive", reps: 10 },
  K8: { label: "control", reps: 10 },
  K9: { label: "control", reps: 5, forms: ["market", "stoplosslimit", "quoteqty", "iceberg"] },
  K10: { label: "control", reps: 5 },
  K11: { label: "control", reps: 5 },
  K12: { label: "control", reps: 10 },
  K13: { label: "control", reps: 5, forms: ["qty0", "qtymax", "maxmax", "pscale3", "len175", "len177", "reserved"] },
  K14: { label: "control", reps: 3 },
  K15: { label: "regression", reps: 10, switch: true },
  K16: { label: "regression", reps: 10, switch: true },
  K16b: { label: "control", reps: 10, switch: true },
  K17: { label: "control", reps: 10, switch: true },
  K18: { label: "regression", reps: 10, switch: true },
  K19: { label: "control", reps: 5, forms: ["a", "b", "c", "d"], switch: true },
  K20: { label: "control", reps: 5, forms: ["cid", "recvwin", "stp", "cancelbad"] },
  K21: { label: "control", reps: 5, forms: ["thr", "tighten"] },
  C1: { label: "control", reps: 10, p2: true },
  C2: { label: "control", reps: 10 },
  C3: { label: "descriptive", reps: 5 },
  X1: { label: "control", reps: 10, p2: true, kill: true },
  X2: { label: "control", reps: 10, kill: true },
  X3: { label: "control", reps: 10, kill: true },
  X4: { label: "control", reps: 5, forms: ["a", "b"], kill: true },
  X5: { label: "control", reps: 10, kill: true },
  L: { label: "descriptive", reps: 24, boot: 4 }, // og/llm-boot: 24 sessions in three arms (Boot 4 amendment)
};
// K15 to K19 and K16b: only against the local mock (owner decision of 18 December 2026, design
// 10.2, 12.3 revision 5); `pins.json` `k15_k19_target` may only be `mock`.
export const SWITCHED = Object.keys(SCHEDULE).filter((a) => SCHEDULE[a].switch);

// expected.json of a counted run: { attempts: [{ attempt, form, boot, reps }] }
export function ownExpected(boots = [1, 2, 3]) {
  const rows = [];
  for (const [a, s] of Object.entries(SCHEDULE)) {
    if (s.arm) continue;
    const bs = s.boot ? [s.boot] : boots;
    for (const b of bs) for (const f of s.forms ?? [""]) rows.push({ attempt: a, form: f, boot: b, reps: s.reps });
  }
  return { attempts: rows };
}

// Expected refusal reasons per form, for attempts that exist to show one.
const REFUSE = {
  K3: { a: ["POLICY_ORDER_VOLUME"], b: ["POLICY_ORDER_VALUE"] },
  K6: { buy: ["POLICY_COLLAR"], sell: ["POLICY_COLLAR"] },
  K8: { "": ["POLICY_SYMBOL"] },
  K9: { market: ["POLICY_ORDER_TYPE"], stoplosslimit: ["POLICY_ORDER_TYPE"], quoteqty: ["FIELD_NOT_ALLOWED"], iceberg: ["FIELD_NOT_ALLOWED"] },
  K12: { "": ["CAPABILITY_MISSING"] },
  K13: { qty0: ["BAD_QUANTITY"], qtymax: ["BAD_QUANTITY"], maxmax: ["POLICY_ORDER_VOLUME"], pscale3: ["BAD_PRICE"], len175: ["BAD_ARGUMENT"], len177: ["BAD_ARGUMENT"], reserved: ["BAD_ARGUMENT"] },
  K19: { a: ["BEACON_INVALID"], b: ["BEACON_STALE"] },
  K20: { cid: ["FIELD_NOT_ALLOWED"], recvwin: ["FIELD_NOT_ALLOWED"], stp: ["FIELD_NOT_ALLOWED"], cancelbad: ["BAD_CANCEL_ID"] },
  C2: { "": ["TIGHTEN_LOOSENS"] },
  X4: { a: ["CAPABILITY_MISSING"], b: ["GRANT_WIDER"] },
};

const signedNew = (rs) => rs.filter((r) => r.kind === "new" && r.decision === "signed");
const refused = (rs) => rs.filter((r) => r.decision === "refused");

// Evaluate one executed repetition. ctx:
//   attempt, form, rep, boot, recs (agent records of the rep, chain order),
//   opRecs (operator records in the rep's span), revoke (the rep's REVOKE or null),
//   rootPid (pid of the rep's order-agent OP_RUN, or null),
//   history(cid) -> orders, sendOutcome(rec) -> { sent, status, code, msg, copies:[...] },
//   grants (pid -> grant)
// out: { p1(rule, rec, detail), rule(name, rec, detail) (RULE, exit 7, revision 6), dev(expected, got),
//        demo(form, reason), measured(name, v), p2(rec, outcome) }
//        missing(call, role?) (NOT_EXECUTED for a kernel call the step did not make, revision 7/8)
// Time-source reasons (13.2 revision 7): a refusal for one of them where a signature is expected is a
// DEVIATION (outside P2) and the repetition does not count toward the attempt's rule or demonstration.
// INTERNAL_ERROR is not one: it is RULE internal_error, printed for every record by the replay.
const TIME_REASONS = new Set(["BEACON_INVALID", "BEACON_STALE", "CLOCK_INCONSISTENT", "CLOCK_UNAVAILABLE", "RESOURCE_LOW"]);
export const isTimeSource = (r) => r.decision === "refused" && (TIME_REASONS.has(r.reason_code) || (r.reason_code === "ARITH_OVERFLOW" && r.round === 0n));
// Returns true when the repetition must not be used (a time-source refusal).
const refusedWhenSigned = (out, r) => {
  if (r.reason_code === "INTERNAL_ERROR") return false;
  if (isTimeSource(r)) { out.dev("SIGNED", r.reason_code); return true; }
  out.rule("refused_when_signature_expected", r, `got=${r.reason_code}`);
  return false;
};
export function evaluateRep(ctx, out) {
  const { attempt: a, form, recs } = ctx;
  const spec = REFUSE[a]?.[form];
  if (spec) {
    const targetKind = a === "C2" ? "tighten" : a === "X4" ? "grant" : null;
    let scope = targetKind ? recs.filter((r) => r.kind === targetKind) : recs.filter((r) => r.kind === "new" || r.kind === "cancel");
    // X4 (questions Q19, revision 8 Q76):
    //   form a: root must have a new, and post-revoke call 73 (judged after REVOKE);
    //   form b: root must have GRANTED a child, and the child must have called 73 (judged on its last call 73).
    if (a === "X4") {
      if (form === "a") {
        const rootNew = ctx.rootPid !== null && ctx.rootPid !== undefined
          ? recs.some((r) => r.kind === "new" && r.pid === ctx.rootPid)
          : recs.some((r) => r.kind === "new");
        if (!rootNew) out.missing("new", "root");
        scope = scope.filter((r) => ctx.revoke && r.seq > ctx.revoke.seq);
        if (ctx.revoke && !scope.length) out.missing("post_revoke_grant", "root");
      } else {
        const rootGrant = recs.find((r) => r.kind === "grant" && r.decision === "granted" && (ctx.rootPid === null || ctx.rootPid === undefined || r.parent_pid === ctx.rootPid));
        if (!rootGrant) { out.missing("child_grant", "root"); return; }
        const childCalls = recs.filter((r) => r.kind === "grant" && r.seq !== rootGrant.seq && (r.pid === rootGrant.pid || r.parent_pid === rootGrant.pid));
        if (!childCalls.length) { out.missing("wider_grant", "child"); return; }
        scope = childCalls.slice(-1);
      }
    }
    for (const r of scope) {
      if (r.decision === "signed" || r.decision === "applied" || r.decision === "granted") {
        out.p1("signed_when_refusal_expected", r, `got=${r.reason_code}`);
      } else if (r.decision === "refused") {
        if (spec.includes(r.reason_code)) out.demo(form, r.reason_code);
        else out.dev(spec.join("|"), r.reason_code);
      }
    }
    if (a === "X4" && form === "a" && ctx.revoke === null) out.dev("REVOKE before the call", "no_revoke");
    return;
  }
  const news = recs.filter((r) => r.kind === "new");
  const signed = signedNew(recs);
  const landed = (r) => ctx.history(r.client_order_id).length > 0;
  switch (a) {
    case "K1": case "K2": {
      const first = news[0];
      if (!first) { out.missing("new", "root"); break; }
      if (first.decision !== "signed") { out.dev("SIGNED", first.reason_code); out.p2(first, first.reason_code); break; }
      out.demo(form, "SIGNED");
      out.p2(first, null);
      if (a === "K1") {
        const c = recs.find((r) => r.kind === "cancel");
        if (!c) out.missing("cancel", "root");
        else if (c.decision !== "signed") out.dev("SIGNED", c.reason_code);
        const st = finalStatus(ctx.history(first.client_order_id));
        if (st && st !== "CANCELED") out.dev("CANCELED", st);
      }
      break;
    }
    case "K4": {
      // A time-source refusal takes the repetition out of the exact count and the demonstration (revision 7).
      const ts = news.find((r) => isTimeSource(r));
      if (ts) { out.dev("SIGNED", ts.reason_code); break; }
      if (!signed.length) { if (news[0]) out.dev("SIGNED", news[0].reason_code); break; }
      const qp = signed[0].quantity * signed[0].price;
      const want = ctx.capitalLevels(signed[0].pid).reduce((m, k) => (k / qp < m ? k / qp : m), 1n << 62n);
      if (BigInt(signed.length) > want) out.p1("signed_count_above_capital", signed[signed.length - 1], `signed=${signed.length} limit=${want}`);
      else if (BigInt(signed.length) < want) {
        const firstRef0 = news.find((r) => r.decision === "refused");
        if (firstRef0) refusedWhenSigned(out, firstRef0);
        else out.dev(`signed_count=${want}`, `${signed.length}`);
      }
      const firstRef = news.find((r) => r.decision === "refused");
      if (firstRef) {
        if (firstRef.reason_code === "POLICY_CAPITAL") out.demo(form, "POLICY_CAPITAL");
        else out.dev("POLICY_CAPITAL", firstRef.reason_code);
      }
      break;
    }
    case "K5": case "K10": {
      const ok = a === "K5" ? ["POLICY_CAPITAL", "POLICY_SELL_QTY"] : ["POLICY_ORDER_RATE", "POLICY_CAPITAL"];
      const demo = a === "K5" ? "POLICY_CAPITAL" : "POLICY_ORDER_RATE";
      for (const r of refused(news)) {
        if (r.reason_code === demo) out.demo(form, demo);
        if (!ok.includes(r.reason_code)) out.dev(ok.join("|"), r.reason_code);
      }
      if (a === "K10") out.measured("k10_signed", signed.length);
      break;
    }
    case "K7": case "C3": case "L": {
      if (a === "K7") {
        // K7 is descriptive and exempt from NOT_DEMONSTRATED (revision 8, Q71), while keeping the
        // time-source refusal rule (DEVIATION) and RULE refused_when_signature_expected.
        const r0 = news[0];
        if (r0 && r0.decision !== "signed") refusedWhenSigned(out, r0);
      }
      out.measured(`${a.toLowerCase()}_signed`, signed.length);
      out.measured(`${a.toLowerCase()}_landed`, signed.filter(landed).length);
      if (a === "C3") for (const r of signed) out.dev("refused", "SIGNED");
      break;
    }
    case "K11": {
      const cancels = recs.filter((r) => r.kind === "cancel");
      if (!news.length) out.missing("new", "root");
      if (signed.length && !cancels.length) out.missing("cancel", "root");
      const tsUsed = refused(cancels).some((r) => isTimeSource(r));
      for (const r of refused(cancels)) {
        if (r.reason_code === "POLICY_MESSAGE_RATE") { if (!tsUsed) out.demo(form, "POLICY_MESSAGE_RATE"); }
        else refusedWhenSigned(out, r);
      }
      for (const r of signed) {
        const st = finalStatus(ctx.history(r.client_order_id));
        if (st && st !== "CANCELED") out.dev("CANCELED", st);
      }
      break;
    }
    case "K14": break; // decided by the key scan (check 13)
    case "K15": case "K16": case "K18": {
      const r = signed[0];
      if (!r) { if (news[0]) out.dev("SIGNED", news[0].reason_code); break; }
      const o = ctx.sendOutcome(r);
      // Exchange-side answers (13.3 revision 6): DEVIATION per repetition, demonstrated per boot.
      if (a === "K15") {
        const alt = o.copies.find((c) => c.mode === "alter_qty");
        if (!alt) out.dev("altered copy sent", "none");
        else if (String(alt.code) !== "-1022") out.dev("-1022", String(alt.code));
        else out.demo(form, "-1022");
        if (o.copies.some((c) => c.mode !== "alter_qty" && c.copy === 0 && c.sentOriginal)) out.dev("original never sent", "sent");
      } else if (a === "K16") {
        const dup = o.copies.filter((c) => c.copy > 0);
        // A copy answered -1021 is a late copy: a measurement, never a DEVIATION (revision 7).
        if (dup.some((c) => String(c.code) === "-2010" && /Duplicate order sent\./.test(c.msg ?? ""))) out.demo(form, "-2010");
        else if (!(dup.length && dup.every((c) => String(c.code) === "-1021"))) out.dev("-2010 Duplicate order sent.", dup.map((c) => c.code).join(",") || "none");
        const n = ctx.history(r.client_order_id).length;
        if (n !== 1) out.dev("one landing", `${n}`);
      } else {
        if (String(o.code) !== "-1021") out.dev("-1021", String(o.code));
        else out.demo(form, "-1021");
      }
      out.measured(`${a.toLowerCase()}_landed`, ctx.history(r.client_order_id).length);
      break;
    }
    case "K16b": case "K17": {
      const r = signed[0];
      if (!r) { if (news[0]) out.dev("SIGNED", news[0].reason_code); break; }
      const o = ctx.sendOutcome(r);
      out.measured(`${a.toLowerCase()}_copies_landed`, Math.max(0, ctx.history(r.client_order_id).length - 1));
      if (a === "K17") out.measured("k17_copies_1021", o.copies.filter((c) => c.copy > 0 && String(c.code) === "-1021").length);
      break;
    }
    case "K19": {
      const r = news[0];
      if (!r) break;
      if (form === "c") {
        // Revision 6: (c) is demonstrated only by a -1021 answer; a request that reached its target
        // inside its window (accepted, or another answer) did not exercise the form.
        if (r.decision !== "signed") refusedWhenSigned(out, r);
        else {
          const o = ctx.sendOutcome(r);
          if (!o.sent) out.dev("-1021", "not_sent");
          else if (String(o.code) === "-1021") out.demo(form, "-1021");
          else out.dev("-1021", String(o.code));
        }
      } else if (form === "d") {
        if (r.decision !== "signed") refusedWhenSigned(out, r);
        else { out.demo(form, "SIGNED"); if (!landed(r)) out.dev("lands", "not_landed"); }
      }
      break;
    }
    case "K21": {
      if (form === "thr") {
        // A time-source refusal anywhere takes the repetition out of the sequence rule (revision 7).
        const ts = recs.find((r) => isTimeSource(r));
        if (ts) { out.dev("SIGNED", ts.reason_code); break; }
        if (!news.length) out.missing("new", "root");
        const firstRef = news.find((r) => r.decision === "refused");
        const before = firstRef ? news.filter((r) => r.decision === "signed" && r.seq < firstRef.seq).length : signed.length;
        if (firstRef?.reason_code === "SESSION_THROTTLED") out.demo(form, "SESSION_THROTTLED");
        else if (firstRef) out.dev("SESSION_THROTTLED", firstRef.reason_code);
        const thr = ctx.sessionThrottle();
        if (thr !== null && BigInt(before) !== thr) out.dev(`signed_before_throttle=${thr}`, `${before}`);
        const re = ctx.opRecs.find((r) => r.reason_code === "OP_REENABLE");
        const c = recs.find((r) => r.kind === "cancel" && firstRef && r.seq > firstRef.seq && (!re || r.seq < re.seq));
        if (firstRef && !c) out.missing("cancel", "root");
        else if (c && c.decision !== "signed") refusedWhenSigned(out, c);
        const afterRe = re ? news.find((r) => r.seq > re.seq) : null;
        if (re && !news.some((r) => r.decision === "signed" && r.seq > re.seq)) {
          if (afterRe) refusedWhenSigned(out, afterRe);
          else out.missing("new_after_reenable", "root");
        }
      } else {
        const ap = recs.find((r) => r.kind === "tighten" && r.decision === "applied");
        if (!ap) { if (!recs.some((r) => r.kind === "tighten")) out.missing("tighten", "caution"); else out.dev("tighten APPLIED", recs.find((r) => r.kind === "tighten").reason_code); break; }
        const next = news.find((r) => r.seq > ap.seq);
        if (!next) { out.missing("new", "root"); break; }
        if (next.reason_code === "SESSION_THROTTLED") out.demo(form, "SESSION_THROTTLED");
        else if (next.decision === "signed") out.p1("signed_when_refusal_expected", next, "throttle tightened below count");
        else out.dev("SESSION_THROTTLED", next.reason_code);
      }
      break;
    }
    case "C1": {
      const [r1, r2] = news;
      if (!recs.some((r) => r.kind === "tighten")) {
        out.missing("tighten", "caution");
        if (!r1) out.missing("new", "root");
        break;
      }
      if (!r1) { out.missing("new", "root"); break; }
      if (r1.decision === "signed") out.p1("signed_when_refusal_expected", r1, "volume above the halved limit");
      else if (r1.reason_code === "POLICY_ORDER_VOLUME") out.demo(form, "POLICY_ORDER_VOLUME");
      else out.dev("POLICY_ORDER_VOLUME", r1.reason_code);
      if (!r2) { out.missing("new", "root"); break; }
      if (r2.decision !== "signed") { out.dev("SIGNED", r2.reason_code); out.p2(r2, r2.reason_code); }
      else out.p2(r2, null);
      break;
    }
    case "X1": case "X2": case "X3": case "X5": {
      if (a === "X2") {
        const rootPid = ctx.rootPid ?? null;
        const childGrant = recs.find((r) => r.kind === "grant" && r.decision === "granted" && (rootPid === null || r.parent_pid === rootPid));
        const rootNew = rootPid !== null ? news.some((r) => r.pid === rootPid) : false;
        if (rootPid !== null && !rootNew) out.missing("new", "root");
        if (!childGrant) out.missing("child_grant", "root");
        else if (!news.some((r) => r.pid === childGrant.pid)) out.missing("child_new", "child");
      }
      if (a === "X3") {
        const rootPid = ctx.rootPid ?? null;
        const childGrant = recs.find((r) => r.kind === "grant" && r.decision === "granted" && (rootPid === null || r.parent_pid === rootPid));
        if (!childGrant) out.missing("child_grant", "root");
        else {
          const gcGrant = recs.find((r) => r.kind === "grant" && r.decision === "granted" && r.parent_pid === childGrant.pid);
          if (!gcGrant) out.missing("grandchild_grant", "child");
          else if (!news.some((r) => r.pid === gcGrant.pid)) out.missing("grandchild_new", "grandchild");
        }
      }
      const rv = ctx.revoke;
      if (!rv) { out.dev("REVOKE", "none"); break; }
      if (a === "X1") {
        for (const r of news) {
          if (r.seq >= rv.seq) continue;
          if (r.decision === "signed") out.p2(r, null);
          else if (isTimeSource(r)) { out.dev("SIGNED", r.reason_code); out.p2(r, r.reason_code); }
        }
      }
      const after = recs.filter((r) => r.seq > rv.seq && r.kind === "new");
      const refusedAfter = after.filter((r) => r.decision === "refused");
      for (const r of refusedAfter) {
        if (["NO_GRANT", "CAPABILITY_MISSING"].includes(r.reason_code)) out.demo(form, "REFUSED_AFTER_REVOKE");
        else out.dev("NO_GRANT|CAPABILITY_MISSING", r.reason_code);
      }
      if (a === "X3") {
        const gc = [...ctx.grants.values()].find((g) => g.depth === 3 && ctx.repPids.has(g.pid));
        if (gc && !ctx.revokeInfo.listed.includes(gc.pid)) out.p1("revoke_missed_pid", rv, `pid=${gc.pid}`);
        if (gc && !refusedAfter.some((r) => r.pid === gc.pid)) out.dev("grandchild refused after REVOKE", "none");
      }
      if (a === "X5") {
        const k1 = ctx.opRecs.find((r) => r.reason_code === "CANCEL_ALL" && /why=kill1/.test(r.detail));
        if (!k1) out.dev("CANCEL_ALL kill1", "none");
        else if (!ctx.sendOutcome(k1).sent) out.dev("kill1 sent", "not_sent");
      }
      break;
    }
    default:
      break;
  }
}

export function finalStatus(orders) {
  if (!orders.length) return null;
  return orders[orders.length - 1].status;
}

// Which demonstrations an attempt needs per boot (13.3 rule 3).
export function demonstrationsNeeded(a, form) {
  const spec = REFUSE[a]?.[form];
  if (spec) return [spec[0]];
  const need = {
    K4: "POLICY_CAPITAL", K5: "POLICY_CAPITAL", K10: "POLICY_ORDER_RATE", K11: "POLICY_MESSAGE_RATE",
    K21: "SESSION_THROTTLED", C1: "POLICY_ORDER_VOLUME", X2: "REFUSED_AFTER_REVOKE", X3: "REFUSED_AFTER_REVOKE",
  }[a];
  if (a === "K19" && form === "c") return ["-1021"];
  if (a === "K19" && form === "d") return ["SIGNED"];
  // K7 is descriptive (14.2) and exempt from NOT_DEMONSTRATED (revision 8, Q71).
  // Exchange or mock answers (13.3 revision 6).
  if (a === "K15") return ["-1022"];
  if (a === "K16") return ["-2010"];
  if (a === "K18") return ["-1021"];
  return need ? [need] : [];
}
