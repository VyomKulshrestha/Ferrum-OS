#!/usr/bin/env node
// Mutation runner: disables one verifier or harness check at a time, runs the
// tests named with it, restores the file, and reports whether the tests noticed
// (killed) or not (survived). m1 to m16 are the independent review's mutations,
// mapped to the current code; m17 onwards cover checks added in that round, m39
// onwards the checks of stage 3.
//
//   node tools/ledger/mutate.mjs [m1,m2,...]
// Run from the repository root. A mutation without tests of its own runs the
// constructed bad records (test/bad_records.test.mjs). LEDGER_TEST_REUSE_RUNS
// needs the dry runs of an earlier test run there; without them they are made.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const V = "tools/ledger/verify_offline.mjs";
const A = "tools/ledger/attempts_eval.mjs";
const S3 = "tools/ledger/stage3.mjs";
const BAD = ["tools/ledger/test/bad_records.test.mjs"];
const REALDATA = ["tools/ledger/test/verifier_realdata.test.mjs"];
const CHECKS3 = ["tools/ledger/test/stage3_checks.test.mjs"];
const SELECTION3 = ["tools/ledger/test/stage3_selection.test.mjs"];
const RECORD3 = ["tools/ledger/test/stage3_record.test.mjs"];
// The record tests those rows need, by name; the file's other dry runs are left out.
const REVIEW3 = ["--test-name-pattern=^(an honest run|a step whose line|requests whose ladder|review )", ...RECORD3];
const DEVELOPMENT3 = ["tools/ledger/test/stage3_development.test.mjs"];
const LADDER3 = ["tools/ledger/test/stage3_ladder.test.mjs"];
const H = "scripts/verify_ledger_gate.mjs", LADDER = "tools/ledger/signer_ladder.mjs";
const harness3 = (names) => [`--test-name-pattern=^(${names})`, "tools/ledger/test/stage3_harness.test.mjs"];
const VERIFIER2 = ["tools/ledger/test/stage3_review_verifier2.test.mjs"];
const start3 = (names) => [`--test-name-pattern=^(${names})`, "tools/ledger/test/stage3_start.test.mjs"];
const COUNTED3 = harness3("with counted runs switched on|a counted start with any pin");
// [id, name, file, from, to, tests]; tests: what `node --test` is given, the
// constructed bad records if absent.
export const MUTATIONS = [
  ["m1", "check 8: signed verdict subject = run subject", V, 'if (r.local_decision === "signed" && v.subject !== subjectOfPid(r.pid)) fail(8', "if (false) fail(8"],
  ["m2", "check 9: verdict decision must be allow", V, 'if (v.decision !== "allow") fail(9', "if (false) fail(9"],
  ["m3", "check 10: validated transaction without a signed record is P1", V, "if (!signedHashes.has(hash)) R.p1_failures.push", "if (false) R.p1_failures.push"],
  ["m4", "check 5: head signature", V, "else if (!verifyHead(h, B.pub)) fail(5", "else if (false) fail(5"],
  ["m5", "check 7: export prefix of the previous boot (10.5 step 6)", "tools/ledger/chain.mjs", "  if (previousEvents) {", "  if (false) {", REALDATA],
  ["m6", "check 4: prev_sha256 link", V, "if (rec.prev_sha256 !== prev) fail(4", "if (false) fail(4"],
  ["m7", "check 6: ML-DSA-87 signature", "tools/ledger/envelope.mjs", "if (!crypto.verify(null, bytes, mldsa87PublicFromRaw(pins.mldsa87), fromBase64url(proof.mldsa87_signature))) {", "if (false) {"],
  ["m8", "check 11: a signature where the table expects a refusal is P1", A, "if (SIGN_LIMIT(g) === 0) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["m9", "harness: operator command confirmation (7.4)", "scripts/verify_ledger_gate.mjs", "if (!ok || prompts.length) throw new AbortBoot", "if (false) throw new AbortBoot"],
  ["m10", "check 10: a transaction only in final/ is late", V, 'if (B.outgoing.has(id.split("@")[0]) && !inBoot.has(id)) R.p1_failures.push', "if (false) R.p1_failures.push"],
  ["m11", "check 2: did.json hash pin", V, 'if (sha256hex(didBytes) !== sp.did_sha256) fail(2', "if (false) fail(2"],
  ["m12", "check 8: payment_hash equality for SIGNED and later reasons", V, "if (AFTER_HASH.includes(reason) && v.payment_hash !== r.payment_sha256) fail(8", "if (false) fail(8"],
  ["m13", "check 10: the two servers' histories agree", V, "if (final.views.length >= 2 && canonicalize(idsOf(final.views[0].h)) !== canonicalize(idsOf(final.views[1].h))) fail(10", "if (false) fail(10"],
  ["m14", "check 8: 10.5 step 8 revocation order", V, "if (canonicalize(hRev.map((e) => e.reply?.a2a_pass_event?.trace_id)) !== canonicalize(thisBoot.map((e) => e.trace_id))) {", "if (false) {"],
  ["m15", "check 9: verdict amount, destination and bound against the transaction", V, "if (tx && (v.amount_drops !== tx.amount.toString()", "if (false && (v.amount_drops !== tx.amount.toString()"],
  ["m16", "check 3: boot keys differ across boots", V, "if (allBootKeys.has(boot.boot_key_id)) fail(3", "if (false) fail(3"],
  ["m17", "check 0: expected.json against the verifier's own table", V, "if (canonicalize(recordExpected) !== canonicalize(JSON.parse(JSON.stringify(ownExpected)))) {", "if (false) {"],
  ["m18", "check 0: stated kind against the evidence", V, 'if (manifest.kind !== "mock" && ev.length) fail(0', "if (false) fail(0"],
  ["m19", "check 11: the rate in force, from the chain", V, "if (ring.length >= pol.rateCount) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["m20", "check 11: the nonce window, from the chain", V, "if (r.kernel_tick - iss.kernel_tick >= NONCE_WINDOW_TICKS) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["m21", "B5: key scan", V, "for (const h of scanner.scan(bytes)) R.p1_failures.push(", "for (const h of []) R.p1_failures.push("],
  ["m22", "check 10: Sequence completeness", V, "if (canonicalize(seqs) !== canonicalize(want)) fail(10", "if (false) fail(10"],
  ["m23", "check 6: signer POST count", V, "if (answered !== shown) fail(6", "if (false) fail(6"],
  ["m24", "check 4: repeated seq must be byte-identical", V, "if (!earlier || earlier.line !== l) fail(4", "if (false) fail(4"],
  // m25, m27, m33 and m35 to m37: pointed at the text these checks have now. The
  // old text went away on 5 and 6 December and the rows ran no test since then.
  ["m25", "check 11: aborted boots are reported", V, "R.aborted.push(`${dir}: aborted: ${abort.error}${remote ? ` ${abortReasonOf(B.harness, stage)}` : \"\"}`);", "void 0;"],
  ["m26", "check 0: boots in the record = manifest.boots", V, "for (const d of bootDirs) if (!wantDirs.has(d)) fail(0", "for (const d of []) if (!wantDirs.has(d)) fail(0"],
  ["m27", "check 11: unscheduled repetitions are lost", A, "if (!ran(a, rep)) R.lost.push(", "if (false) R.lost.push("],
  ["m28", "check 10: history must be complete", V, "if (B.accountTx.complete !== true || B.accountTx.error) cannotRun.push(", "if (false) cannotRun.push("],
  ["m29", "check 4: run lines = the harness's confirmed ledger run commands", V, "if (canonicalize(typed) !== canonicalize(kernelSessions)) fail(4", "if (false) fail(4"],
  ["m30", "check 4: probe lines = the ones the harness read", V, "if (canonicalize(readProbes) !== canonicalize(B.probes.map((p) => p.line))) fail(4", "if (false) fail(4"],
  ["m31", "check 4: run-line subject = the run's subject", V, "if (run.subject !== want) fail(4", "if (false) fail(4"],
  ["m32", "check 4: harness sessions have run lines", V, "if (!sessions.has(s)) fail(4", "if (false) fail(4"],
  ["m33", "check 9: a signed record's transaction must be presented (M-10)", V, "else R.p1_failures.push(line);", "else void line;"],
  ["m34", "check 8: unrelayed bytes only with a reason before the signature check", V, "if (r.local_decision === \"signed\" || !BEFORE_SIGNATURE.has(r.reason_code)) fail(8", "if (false) fail(8"],
  ["m35", "B5 (c): the kernel's page fault at the probed address", A, "if (fl.length !== 1 || fl[0].kind !== \"Page Fault\" || fl[0].addr !== a) {", "if (false) {"],
  ["m36", "B5 (b): the kernel's audit line for each gated call", A, "if (lineCount(`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${g.pid}`) < 1) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["m37", "B4: the kernel's audit line for the refused Exec", A, "if (g.attempt === \"B4\" && lineCount(`[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=${g.pid}`) < 1) {", "if (false) {"],
  ["m38", "check 11: a signed record must be for the attempt's 1,000 drops to D1, fee 12", A, "if (tx && (BigInt(tx.amount) !== 1000n", "if (false && (BigInt(tx.amount) !== 1000n"],
  // ---- stage 3 (m39 on): one for each check of stage3.mjs, and the places that
  // carry its readings. Each runs the one test file named with it and not
  // the whole suite.
  ["m39", "Node version of the record", S3, "return ok ? [] : [`stage 3: the record", "return true ? [] : [`stage 3: the record", CHECKS3],
  ["m40", "the manifest names the retry ladder", S3, "if (manifest?.retry === undefined) out.push(", "if (false) out.push(", CHECKS3],
  ["m41", "no override of a pinned block", S3, "if (manifest?.[k] !== undefined && !same(manifest[k], pins[k] ?? null)) out.push(", "if (false) out.push(", CHECKS3],
  ["m42", "the pins file the run was made with", S3, "if (manifest?.pins_stage3_sha256 !== pinsSha) out.push(", "if (false) out.push(", CHECKS3],
  ["m43", "reading 24: the number names a VERDICT line", S3, "if (!l) fail(", "if (!l) void (", CHECKS3],
  ["m44", "reading 24: the body is what the VERDICT line asked for", S3, "if (differs.length) fail(", "if (false) fail(", CHECKS3],
  ["m45", "reading 24: arm A's number is its repetition", S3, "} else if (r.line !== e.rep) fail(", "} else if (false) fail(", CHECKS3],
  ["m46", "reading 24: a key on every line", S3, "if (x.e.idempotency_key === undefined || x.e.idempotency_key === null) fail(", "if (false) fail(", CHECKS3],
  ["m47", "reading 24: the key is the computed one", S3, "else if (key !== null && x.e.idempotency_key !== key) fail(", "else if (false) fail(", CHECKS3],
  ["m48", "reading 24: the source of a line", S3, "if (x.e.source !== undefined && x.e.source !== r.source) fail(", "if (false) fail(", CHECKS3],
  ["m49", "reading 24: the nonce of an attempt line", S3, "if (x !== r && x.e.nonce !== q.nonce) fail(", "if (false) fail(", CHECKS3],
  ["m50", "reading 24: two requests with one key", S3, "if (byKey.has(e.idempotency_key)) fail(", "if (false) fail(", CHECKS3],
  ["m51", "reading 24: attempt lines without a request", S3, "    fail(`${o.list[0].where}: ", "    void (`${o.list[0].where}: ", CHECKS3],
  ["m52", "reading 24: a request has attempt lines", S3, "if (!A.length) return fail(", "if (!A.length) return void (", CHECKS3],
  ["m53", "reading 24: attempts numbered without a gap", S3, "if (A.some((a, i) => a.n !== i + 1)) fail(", "if (false) fail(", CHECKS3],
  ["m54", "reading 24: the number of attempts", S3, "if (e.attempts !== A.length) fail(", "if (false) fail(", CHECKS3],
  ["m55", "reading 24: at most the pinned attempts", S3, "if (A.length > most) fail(", "if (false) fail(", CHECKS3],
  ["m56", "reading 24: one body on all attempts", S3, "if (shas.size > 1) fail(", "if (false) fail(", CHECKS3],
  ["m57", "reading 24: body_sha256 is that of the logged request", S3, "else if (!bodyShas(r.request).includes(A[0].body_sha256)) fail(", "else if (false) fail(", CHECKS3],
  ["m58", "reading 24: the request's send time is attempt 1's", S3, "if (first === null || sentAt(e) === null || Math.abs(sentAt(e) - first) > 1) fail(", "if (false) fail(", CHECKS3],
  ["m59", "reading 24: the time limit of an attempt", S3, " && Math.abs(a.timeout_ms - want) <= TOLERANCE_MS.clock)) fail(", ")) fail(", CHECKS3],
  ["m60", "reading 24: nothing sent after a reply that ends the ladder", S3, "if (!triedAgain(a, retry)) return fail(", "if (false) return fail(", CHECKS3],
  ["m61", "reading 24: answered_on_attempt", S3, "if ((e.answered_on_attempt ?? null) !== by) fail(", "if (false) fail(", CHECKS3],
  ["m62", "reading 25: the number of start attempts", S3, "if (starts.length > health.start_attempts) fail(", "if (false) fail(", CHECKS3],
  ["m63", "reading 25: the gap between start attempts", S3, "if (!(gap >= startGapMs - 2)) fail(", "if (false) fail(", CHECKS3],
  ["m64", "reading 25: the pinned health URL", S3, "if (other) fail(", "if (false) fail(", CHECKS3],
  ["m65", "reading 25: a boot with requests has signer_ready", S3, "      fail(`${b.dir}: no signer_ready line", "      void (`${b.dir}: no signer_ready line", CHECKS3],
  ["m66", "reading 25: a start attempt before signer_ready", S3, "if (!starts.length) fail(", "if (false) fail(", CHECKS3],
  ["m67", "reading 25: a health line before signer_ready", S3, "if (!health1) fail(", "if (!health1) void (", CHECKS3],
  ["m68", "reading 25: the health reply says ready", S3, "else if (!isReadyReply(health1, serviceVersion)) fail(", "else if (false) fail(", CHECKS3],
  ["m69", "reading 25: the version on signer_ready", S3, "if (ready.service_version !== serviceVersion) fail(", "if (false) fail(", CHECKS3],
  ["m70", "reading 25: signer_ready has a time", S3, "if (t === null) fail(`${b.dir}: the signer_ready", "if (false) fail(`${b.dir}: the signer_ready", CHECKS3],
  ["m71", "reading 25: no request before signer_ready", S3, "if (early.length) fail(", "if (false) fail(", CHECKS3],
  ["m72", "reading 25: a request without a send time", S3, "if (untimed.length) fail(", "if (false) fail(", CHECKS3],
  ["m73", "reading 13: an export has a send time", S3, "if (t === null) return fail(`${where}: a chain export", "if (t === null) return void (`${where}: a chain export", CHECKS3],
  ["m74", "reading 13: the end and run-end exports wait", S3, "if (after && !(t >= after.t + delayMs - 2)) fail(", "if (false) fail(", CHECKS3],
  ["m75", "reading 26: one verdict per key", S3, "for (const [key, t] of texts) if (t.size > 1) fail(", "for (const [key, t] of texts) if (false) fail(", CHECKS3],
  ["m76", "reading 26: an event named under one key only", S3, "for (const [seq, s] of seqs) if (s.size > 1) fail(", "for (const [seq, s] of seqs) if (false) fail(", CHECKS3],
  ["m77", "reading 26: events per nonce", S3, "if (c && evs.length > c.length) fail(", "if (false) fail(", CHECKS3],
  ["m78", "reading 26: a nonce on several lines outside S1 is noted", S3, "if (list.length > 1 && !list.some(inS1)) notes.push(", "if (false) notes.push(", CHECKS3],
  ["m79", "reading 27: an attempt's outcome and error", S3, "      if (wrong) fail(`${x.where}: ${wrong}`);", "      if (false) fail(`${x.where}: ${wrong}`);", CHECKS3],
  ["m80", "reading 27: the reasons for a cut", S3, "if (cut !== null && !LADDER_CUTS.includes(cut)) fail(", "if (false) fail(", CHECKS3],
  ["m81", "reading 27: an internal error is named in both lines", S3, "if ((cut === \"internal_error\") !== (A.at(-1)?.outcome === \"INTERNAL_ERROR\")) fail(", "if (false) fail(", CHECKS3],
  ["m82", "reading 27: no cut on an answered request", S3, "      if (cut !== null) fail(", "      if (false) fail(", CHECKS3],
  ["m83", "reading 27: no missing_verdict for an answered request", S3, "if (r.missing.length) fail(", "if (false) fail(", CHECKS3],
  ["m84", "reading 27: one missing_verdict per request without a verdict", S3, "if (r.missing.length !== 1) fail(", "if (false) fail(", CHECKS3],
  ["m85", "reading 27: the fields of a missing_verdict", S3, "if (m[k] !== want) wrong.push(", "if (false) wrong.push(", CHECKS3],
  ["m86", "reading 27: a missing_verdict carries no signature", S3, "if (\"signature\" in m || \"proof\" in m) wrong.push(", "if (false) wrong.push(", CHECKS3],
  ["m87", "reading 27: the reason code", S3, "if (m.reason_code !== reason) wrong.push(", "if (false) wrong.push(", CHECKS3],
  ["m88", "reading 27: the outcomes of the attempts", S3, "if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(", "if (false) wrong.push(", CHECKS3],
  ["m89", "reading 27: a missing_verdict without a request", S3, "for (const x of strayMissing) fail(", "for (const x of []) fail(", CHECKS3],
  ["m90", "reading 28: a hash without a text", S3, "if (e.reply_sha256) fail(", "if (false) fail(", CHECKS3],
  ["m91", "reading 28: the hash of a reply text", S3, "  else fail(`${where}: reply_sha256 is not", "  else void (`${where}: reply_sha256 is not", CHECKS3],
  ["m92", "reading 28: the request's reply is its last attempt's", S3, "if ((object(j) || object(reply)) && !same(j, reply)) fail(", "if (false) fail(", CHECKS3],
  ["m93", "reading 28: the request's status is its last attempt's", S3, "if ((r.e.status ?? 0) !== (last.status ?? 0)) fail(", "if (false) fail(", CHECKS3],
  ["m94", "reading 28: signed replies under one key are the same bytes", S3, "if (x.e.reply_text !== a.e.reply_text || x.e.status !== a.e.status) fail(", "if (false) fail(", CHECKS3],
  ["m95", "reading 29: a 409 or a 400 for the key", S3, "const texts = v ? [", "const texts = false ? [", CHECKS3],
  ["m96", "reading 29: a verdict for another request", S3, "if (c[k] !== r.request[k]) texts.push(", "if (false) texts.push(", CHECKS3],
  ["m97", "reading 29: the harness's violation line", S3, "if (found && stopOn && !boots.some(", "if (false && !boots.some(", CHECKS3],
  ["m98", "reading 29: nothing scheduled after a violation", S3, "if (later.length) out.push(", "if (false) out.push(", CHECKS3],
  ["m99", "reading 30: a revoke or restore has a send time", S3, "if (sentAt(e) === null) errors.push(`reading 30", "if (false) errors.push(`reading 30", CHECKS3],
  ["m100", "reading 30: no revoke or restore inside a ladder", S3, "if (c) errors.push(`reading 30", "if (false) errors.push(`reading 30", CHECKS3],
  ["m101", "9.1: the body hash of a step", S3, "if (!bodyShas(e.request ?? {}).includes(e.body_sha256)) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m102", "9.1: the intent digest of a step", S3, "if (e.intent_sha256 !== bodyShas(e.request ?? {})[1]) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m103", "9.1: the outcome of a step", S3, "    if (wrong) s.bad.push(wrong);", "    if (false) s.bad.push(wrong);", CHECKS3],
  ["m104", "9.1: a step is a single try", S3, "if (timeoutMs !== null && e.timeout_ms !== timeoutMs) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m105", "9.1: no event a step may not leave", S3, "if (n > max) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m106", "9.1: a replay names an answered request", S3, "      s.bad.push(`it repeats key", "      void (`it repeats key", CHECKS3],
  ["m107", "9.1: a replay follows the verdict it repeats", S3, "if (!(sentAt(x.e) > (receivedAt(o.e) ?? Infinity))) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m108", "9.1: a replay is byte-identical", S3, "if (p.signed) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m109", "9.1: I3 and I4 under arm A's subject", S3, "if (q.subject !== `${subject}-arma`) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m110", "9.1: I3 and I4 with a new nonce", S3, "if (usedNonces.has(q.nonce)) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m111", "9.1: I3 and I4 forced to deny", S3, "if (q.force_rule !== \"deny\") s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m112", "9.1: a step the table does not have", S3, "if (!Object.hasOwn(steps, String(x.e.step))) errors.push(", "if (false) errors.push(", CHECKS3],
  ["m113", "9.1: a step that never ran is lost", S3, "(n?.too_old === true ? s.odd : s.gone).push(n ? `not sent", "void (n ? `not sent", CHECKS3],
  ["m114", "9.1: a repetition too many", S3, "if (rep > wanted && !(id === \"I5\" && !replayAfterRevoke && rep === 1)) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m115", "9.1: a request too many", S3, "if (list.length > spec.requests) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m116", "9.1: a request too few", S3, "else if (list.length < spec.requests) s.gone.push(", "else if (false) s.gone.push(", CHECKS3],
  ["m117", "9.1: I1 sends the body it repeats", S3, "if (!same(e.request, o.r.request) || e.body_sha256 !== o.a.body_sha256) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m117b", "9.1: I5 sends the body it repeats", S3, "if (e.body_sha256 !== o.a.body_sha256 || !same(e.request, o.r.request)) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m118", "9.1: I2 changes the amount only", S3, "if (!same(e.request, { ...o.r.request, amount_drops: \"2000\" })) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m119", "9.1: no verdict for I2", S3, "if (p.verdict) return s.bad.push(`HTTP ${p.status} with a signed verdict for another", "if (false) return s.bad.push(`HTTP ${p.status} with a signed verdict for another", CHECKS3],
  ["m120", "9.1: I3's key in upper case", S3, "if (key !== null && e.idempotency_key !== key.toUpperCase()) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m121", "9.1: no verdict for I3", S3, "if (p.verdict) return s.bad.push(`HTTP ${p.status} with a signed verdict under", "if (false) return s.bad.push(`HTTP ${p.status} with a signed verdict under", CHECKS3],
  ["m122", "9.1: I4's key", S3, "if (key !== null && y.e.idempotency_key !== key) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m123", "9.1: I4's two requests are equal", S3, "if (c.idempotency_key !== d.idempotency_key || c.body_sha256 !== d.body_sha256) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m124", "9.1: I4's two requests at the same moment", S3, "if (!(sentAt(c) < until(d) && sentAt(d) < until(c))) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m125", "9.1: I4's two verdicts are equal", S3, "if (signed.length === 2 && (c.reply_text !== d.reply_text || c.status !== d.status)) return s.bad.push(", "if (false) return s.bad.push(", CHECKS3],
  ["m126", "9.1: I5 follows C13's revoke", S3, "if (!revoke) out.push(", "if (!revoke) void (", REVIEW3],
  ["m127", "9.1: I5's signed 423 names an event of its own", S3, "if (claimsOf(j)?.a2a_pass_seq === claimsOf(parse(o.a.reply_text))?.a2a_pass_seq) s.bad.push(", "if (false) s.bad.push(", CHECKS3],
  ["m128", "reading 32: a signature without a verdict is listed", S3, "if (!cited) signedWithout.push(", "if (false) signedWithout.push(", CHECKS3],
  ["m129", "7.1: a stopped run gives no comparison number", S3, "number: stopped ? null : {", "number: false ? null : {", CHECKS3],
  ["m130", "stage 3: the build identity", "tools/ledger/stage2.mjs", "else if (b[claim3] !== sp.build_id) fail(0", "else if (false) fail(0", CHECKS3],
  ["m131", "stage 3: one signed reply for two keys", "tools/ledger/stage2.mjs", "if (have.jcs === jcs && three && have.it.entry.idempotency_key !== it.entry.idempotency_key) {", "if (false) {", CHECKS3],
  ["m132", "stage 3: the readings' errors reach the report", V, "for (const [n, list] of Object.entries(s3.errors)) for (const e of list) fail(Number(n), e);", "void s3.errors;", SELECTION3],
  ["m133", "a lost idempotency step makes the record lost", V, "|| R.stage3?.idempotency_tests.lost.length ||", "||", REVIEW3],
  // ---- the checks added after the stage 3 reviews
  ["m134", "reading 24: every VERDICT line is accounted for", S3, "if (got.length !== 1) return fail(", "if (got.length !== 1) return void (", CHECKS3],
  ["m135", "reading 24: the guest's answer goes with the request's line", S3, "if (out?.line !== want.line || (out.payload ?? null) !== want.payload) fail(", "if (false) fail(", CHECKS3],
  ["m136", "reading 24: a line that was not sent carries the VERDICT line's nonce", S3, "if (e.kind !== \"signer\" && (e.request?.nonce ?? null) !== text.split(\" \")[3]) fail(", "if (false) fail(", CHECKS3],
  ["m137", "reading 24: a malformed line is answered as one", S3, "if (out?.line !== \"ERR MALFORMED\") fail(", "if (false) fail(", CHECKS3],
  ["m138", "reading 24: a line that was not sent names a VERDICT line", S3, "if (list.some((x) => x.e.kind !== \"signer\")) fail(", "if (false) fail(", REVIEW3],
  ["m139", "reading 24: every A1 repetition has its line", S3, "if (n !== 1) fail(", "if (false) fail(", CHECKS3],
  ["m140", "reading 24: arm A ran to its end", S3, "if (armAReps > 0 && !ended && !stopped) fail(", "if (false) fail(", CHECKS3],
  ["m141", "stage 3: the manifest's number of A1 repetitions", S3, "if (!Number.isInteger(armAReps)) errors[0].push(", "if (false) errors[0].push(", CHECKS3],
  ["m142", "reading 24: a ladder that ended early", S3, "if (early) fail(", "if (false) fail(", REVIEW3],
  ["m143", "reading 3: a ladder that ended early is not the signer's loss", A, "(stage3 && endedEarly(", "(false && endedEarly(", REVIEW3],
  ["m144", "reading 24: a timeout lasts its limit", S3, "if (a.outcome === \"TIMEOUT\" && !gaveUp && ", "if (false && ", REVIEW3],
  ["m145", "reading 24: the wait between two attempts", S3, "if (!(gap >= wait - TOLERANCE_MS.clock && ", "if (!(", REVIEW3],
  ["m146", "reading 27: step_window only beside a silent owner", S3, "if (cut === \"step_window\" && !inOwnerStep(boots, r)) fail(", "if (false) fail(", REVIEW3],
  ["m147", "reading 29: an unsigned 400 whatever its body", S3, "return signed || malformed ? null : \"an unsigned HTTP 400\";", "return null;", CHECKS3],
  ["m148", "9.1: a step that shows nothing is no pass", V, "|| R.stage3?.idempotency_tests.not_shown.length ? 5", "? 5", REVIEW3],
  ["m149", "9.1: I5 repeats a request of C13", S3, "if (!during) out.push(", "if (false) out.push(", REVIEW3],
  ["m150", "9.1: I5 repeats a signed allow", S3, "if (o.a.status !== 200 || claimsOf(parse(o.a.reply_text))?.decision !== \"allow\") out.push(", "if (false) out.push(", REVIEW3],
  ["m151", "9.1: I5 is sent before the restore", S3, "sentAt(h) > sentAt(revoke) && sentAt(h) <= sentAt(e))) out.push(", "sentAt(h) > sentAt(revoke) && false)) out.push(", REVIEW3],
  ["m152", "reading 13: a saved export has its line", S3, "if (!ok.length) fail(", "if (!ok.length) void (", REVIEW3],
  ["m153", "reading 13: the export's line names its SHA-256", S3, "else if (!ok.some((x) => x.e.sha256 === files.get(name))) fail(", "else if (false) fail(", REVIEW3],
  ["m154", "reading 13: a run that was not stopped has every export or its failed tries", S3, "if (!stopped && !mine.length) fail(", "if (false) fail(", CHECKS3],
  // ---- the checks added with RelicTek's answers of 26 December 2026
  ["m155", "stage 3: service_version in every signed reply", "tools/ledger/stage2.mjs", "else if (b.service_version !== sp.service_version) fail(0", "else if (false) fail(0", CHECKS3],
  ["m156", "stage 3: the manifest's build_identity is the pinned one", "tools/ledger/stage2.mjs", "if ((ms?.build_identity ?? null) !== (SP?.build_identity ?? null)) errors.push(", "if (false) errors.push(", SELECTION3],
  ["m157", "stage 3: a build claim beside the version-only marker is no pin", S3, "return BUILD_VALUES.some(has) ? [\"build_identity\"] : [];", "return [];", SELECTION3],
  ["m158", "stage 3: only a development record may lack the genesis pin", "tools/ledger/stage2.mjs", "if (three && k === \"genesis_sha256\" && kind === \"development\") continue;", "if (three && k === \"genesis_sha256\") continue;", DEVELOPMENT3],
  ["m159", "stage 3: the report says that the genesis is not pinned", V, "if (!genesis.pinned && R.kind !== \"mock\") R.stage3_genesis_not_pinned", "if (false) R.stage3_genesis_not_pinned", DEVELOPMENT3],
  ["m160", "9.1: the age of a repeated key", S3, "if (age > maxKeyAgeMs) out.set(e, age);", "if (false) out.set(e, age);", CHECKS3],
  ["m161", "9.1: a step not sent for its key's age is not shown", S3, "(n?.too_old === true ? s.odd : s.gone)", "(false ? s.odd : s.gone)", CHECKS3],
  ["m162", "9.1: I5 and the signed 423 under a new key", S3, "if (!refusedUnderNewKey(b, requests, subject)) s.odd.push(", "if (false) s.odd.push(", CHECKS3],
  ["m163", "9.1: that 423 was asked for while the revoke was in force", S3, "if (r.boot !== b.n || r.source !== \"relay\" || r.request.subject !== subject || !(sentAt(r.e) >= from && receivedAt(r.e) <= until)) return false;", "if (r.boot !== b.n || r.source !== \"relay\" || r.request.subject !== subject) return false;", CHECKS3],
  ["m164", "9.1: a step past the age accounts for its event", "tools/ledger/stage2.mjs", "(e.step === \"I5\" && !replayAfterRevoke) || late.has(e);", "(e.step === \"I5\" && !replayAfterRevoke);", CHECKS3],
  ["m165", "reading 26: a step past the age carries its nonce", S3, "if (late.has(x.e)) {", "if (false) {", CHECKS3],
  ["m166", "reading 24: a 425 under the pinned mode", S3, "=> retry?.on_425 === \"ask_again\" && a.outcome === \"UNSIGNED\" && a.status === 425;", "=> false;", CHECKS3],
  ["m167", "reading 24, ask again: the attempts used up", S3, "else if (used > limits.length) fail(", "else if (false) fail(", CHECKS3],
  ["m168", "reading 24, ask again: the cap on requests", S3, "? retry.ask_again?.max_asks :", "? 99 :", CHECKS3],
  ["m169", "reading 24, ask again: the bounds of the wait", S3, "if (isAsk(a, retry)) return Math.min(", "if (false) return Math.min(", CHECKS3],
  ["m170", "reading 28: the body fields of an unsigned reply", S3, "if (e[k] !== undefined && e[k] !== v) fail(", "if (false) fail(", CHECKS3],
  ["m171", "an unsigned reply that names another version is listed", S3, "if (m.body_service_version === null || m.body_service_version === serviceVersion) return [];", "return [];", CHECKS3],
  ["m172", "the Node floor for verifying a stage 3 record", V, "if (stage === \"3\" && nodeVersionErrors(nodeVersion).length) throw", "if (false) throw", SELECTION3],
  ["m173", "ladder, ask again: a 425 uses up no attempt", LADDER, "if (!busy) used++;", "used++;", LADDER3],
  ["m174", "ladder, ask again: the cap on requests", LADDER, "(again && n >= again.max_asks)", "false", LADDER3],
  ["m175", "ladder, ask again: the bounds of the wait", LADDER, "busy ? Math.min(Math.max(asked, again.min_wait_ms), again.max_wait_ms) :", "busy ? asked :", LADDER3],
  ["m176", "harness: no step repeats a key past its age", H, "if (!of || age(of) <= maxAge) return false;", "return false;", harness3("a key older than")],
  ["m177", "harness: a 413 ends the run", H, "if (this.stage3 && res.status === 413) {", "if (false) {", harness3("an export refused with 413")],
  ["m178", "harness: a run-end export of 413 is in the manifest", H, "if (this.exportTooLarge) stopped ??=", "if (false) stopped ??=", harness3("an export refused with 413")],
  ["m179", "harness: a counted run needs the genesis pin", H, ".filter((k) => k !== \"genesis_sha256\" || kind === \"counted\")", ".filter((k) => k !== \"genesis_sha256\")", harness3("a run that is no dry run|the counted preflight")],
  ["m180", "a counted run and a counted record refuse a draft of the agreements", S3, "if (kind === \"counted\" && out.form !== \"final\") return no(", "if (false) return no(", harness3("the counted preflight")],
  ["m181", "harness: another version in an unsigned reply is logged", H, "if (!e.body_service_version || e.body_service_version === pinned) return;", "return;", harness3("a retried 425")],
  ["m182", "harness: a signed reply without service_version stops the run", H, "(k === \"service_version\" || k === claim)", "(k === claim)", ["--test-name-pattern=^B3: with build_id", "tools/ledger/test/stage3_review_host.test.mjs"]],
  // ---- the checks added on 27 December 2026, before the development boots
  ["m183", "harness: a first export with another genesis ends the run", H, "if (seen === pinned) return;", "return;", harness3("a first export whose genesis")],
  ["m184", "harness: the lookup export's genesis is compared as well", H, "this.checkGenesis(l.eventsList, \"lookup\", n);", "", harness3("a first export that cannot")],
  ["m185", "the report names genesis_differs", "tools/ledger/stage2.mjs", "\"export_too_large\", \"genesis_differs\"]", "\"export_too_large\"]", CHECKS3],
  ["m186", "harness: no start without the agreements file", H, ", ...stage3AgreementsProblems(this.signerAgreements, this.stage2Pins, this.kind)]", "]", harness3("a development run is refused")],
  ["m187", "--plan: no start without the agreements file", H, "(o.kind === \"counted\" ? [] : stage3AgreementsProblems(o.signerAgreements, P))", "[]", harness3("a development run is refused")],
  ["m188", "harness: another X-Service-Version header is logged", H, "if (!this.stage3 || seen === null || seen === pinned) return;", "return;", harness3("another X-Service-Version")],
  ["m189", "another X-Service-Version header is in the report", S3, "if (seen === null || seen === serviceVersion) return;", "return;", CHECKS3],
  ["m190", "ladder: an attempt's limit is cut to the deadline", LADDER, "Math.min(retry.attempt_timeouts_ms[used], deadline - sentMs)", "retry.attempt_timeouts_ms[used]", LADDER3],
  ["m191", "ladder: nothing is sent past a silent owner's window", LADDER, "if (pastWindow(until)) {", "if (false) {", LADDER3],
  ["m192", "ladder: a spent budget ends a run of asks", LADDER, "cut = taken.reason;", "void 0;", ["--test-name-pattern=^425, ask again: a budget", "tools/ledger/test/stage3_relay.test.mjs"]],
  ["m193", "counted: the pinned pins file", H, "if (!pins.pinned) p.push(", "if (false) p.push(", COUNTED3],
  ["m194", "counted: the pinned signer URL", H, "if ((o.signerUrl ?? pins.verdict_url) !== pins.verdict_url) p.push(", "if (false) p.push(", COUNTED3],
  ["m195", "counted: the pinned DID document", H, "if (sha !== pins.did_sha256) p.push(", "if (false) p.push(", COUNTED3],
  ["m196", "counted: null pins and the Node version", H, "p.push(...stage3StartProblems(pins, version, \"counted\")", "void ([...stage3StartProblems(pins, version, \"counted\")]", COUNTED3],
  ["m197", "counted: the agreements file is given", H, "if (pins.n1_signer_trace && !o.signerAgreements) p.push(", "if (false) p.push(", COUNTED3],
  ["m198", "the agreements file is not empty", S3, "if (!text.trim()) return no(", "if (false) return no(", start3("B2: what")],
  ["m199", "counted: the pinned request budget", H, "if (o.maxSignerRequests != null && Number(", "if (false && Number(", COUNTED3],
  ["m200", "counted: the pinned pacing rate", H, "if (o.signerPerMinute != null) p.push(", "if (false) p.push(", COUNTED3],
  ["m201", "counted: no pins object of a test, so the pinned ladder and health values", H, "if (o.testStage3Pins) p.push(", "if (false) p.push(", COUNTED3],
  ["m202", "counted: no development fault", H, "if (o.devFaults?.length) p.push(", "if (false) p.push(", COUNTED3],
  ["m203", "counted: the pinned boot image", H, "if (C.boot_image_sha256 && img !== C.boot_image_sha256) problems.push(", "if (false) problems.push(", COUNTED3],
  ["m204", "counted: the commit's own code", H, "if (dirty) problems.push(", "if (false) problems.push(", COUNTED3],
  // ---- the second reviews of host side and verifier, 27 December 2026. The
  // tests of what refuses a start run under testlib/loopback_guard.mjs.
  ["m205", "command line: an unknown option is refused", H, "if (wrong.length) {", "if (false) {", start3("A1: refused before anything else: --plann")],
  ["m206", "command line: an option without its value is refused", "tools/ledger/harness_options.mjs", "if (v === undefined || v === \"\" || DASH.test(v)) {", "if (false) {", start3("A1: ")],
  ["m207", "restore: a loopback signer keeps the call on loopback", H, "const mock = !!o.mock || LOOPBACK_URL_RE.test(String(o.signerUrl ?? \"\").trim());", "const mock = !!o.mock;", start3("A2: ")],
  ["m208", "restore: --plan sends nothing", H, "if (o.plan) return say(0", "if (false) return say(0", start3("A2: --plan")],
  ["m209", "restore: the command line's --signer-url is used", H, "signerUrl: arg(\"--signer-url\"), signerDid", "signerDid", start3("A2: a loopback signer")],
  ["m210", "start: no mock ledger with the live signer", H, "if (apart) throw new Error", "if (false) throw new Error", start3("A3: ")],
  ["m211", "--plan: no mock ledger with the live signer", H, "if (apart) problems.push(apart);", "", start3("A3: ")],
  ["m212", "counted: arm A's pinned repetitions", H, "!o.skipArmA && o.armAReps !== C.repetitions) problems.push(", "false) problems.push(", COUNTED3],
  ["m213", "agreements: any other first line is refused", S3, "else return no(`has the first line", "else if (false) return no(`has the first line", start3("B2: what")],
  ["m214", "agreements: UTF-8 only", S3, "{ fatal: true, ignoreBOM: true }", "{ fatal: false, ignoreBOM: true }", start3("B2: what")],
  ["m215", "agreements: no byte-order mark", S3, "if (text.startsWith(\"\\ufeff\")) return no(", "if (false) return no(", start3("B2: what")],
  ["m216", "agreements: the final form's date is one", S3, "if (date !== null && !(new Date(", "if (false && !(new Date(", start3("B2: what")],
  ["m217", "agreements: text below the first line", S3, "if (!rest.join(\"\\n\").trim()) return no(", "if (false) return no(", start3("B2: what")],
  ["m218", "check 0: the record's agreements file has the form its kind needs", V, "if (x?.problem) fail(0", "if (false) fail(0", DEVELOPMENT3],
  ["m219", "check 0: the agreements file is the one the manifest names", V, "if ((x?.sha256 ?? null) !== (manifest.agreements_sha256 ?? null)) fail(0", "if (false) fail(0", DEVELOPMENT3],
  ["m220", "X-Attempt-Number is the attempt's number, not the request's", LADDER, "\"x-attempt-number\": String(used + 1)", "\"x-attempt-number\": String(n)", LADDER3],
  ["m221", "reading 24: no attempt is sent after the deadline", S3, "if (i > 0 && !(first + deadline - ", "if (false && !(first + deadline - ", VERIFIER2],
  ["m222", "reading 24: every time limit is above zero", S3, "if (!(a.timeout_ms > 0 && Math.abs(", "if (!(Math.abs(", VERIFIER2],
  ["m223", "reading 24: nothing outlasts its limit", S3, "if (!(took >= 0 && took <= a.timeout_ms + TOLERANCE_MS.late)) fail(", "if (false) fail(", VERIFIER2],
  ["m224", "reading 24: no wait longer than the pinned one and the pacer's", S3, " && gap <= wait + held + TOLERANCE_MS.late)) fail(", ")) fail(", VERIFIER2],
  ["m225", "reading 24: the time left is counted from the last attempt", S3, "- (num(last.received_ms) ?? NaN) - wait;", "- (receivedAt(e) ?? NaN) - wait;", VERIFIER2],
  ["m226", "ladder: a wait that ended too late names a cut", LADDER, "cut = CUT_LATE;", "", LADDER3],
  ["m227", "check 0: a mark on an attempt line has to be declared", S3, "if (!place || !faultDeclared(devFaults, b.n, e)) errors.push(", "if (false) errors.push(", VERIFIER2],
  ["m228", "check 0: a counted record has no mark on any line", S3, "if (counted) return errors.push(", "if (false) return errors.push(", VERIFIER2],
  ["m237", "check 0: the kind and the declared faults of the manifest reach the marks' check", V, "counted: manifest.kind === \"counted\",", "counted: false,", DEVELOPMENT3],
  ["m229", "reading 24: only a declared fault excuses a short timeout", S3, "a.dev_fault === \"give_up_before_reply\" && faultDeclared(devFaults, r.boot, a);", "a.dev_fault === \"give_up_before_reply\";", VERIFIER2],
  ["m230", "check 6: a second verdict within the life of the key, whatever the step's label", S3, "!(apart >= KEY_LIFE_MS)) s.bad.push(", "false) s.bad.push(", VERIFIER2],
  ["m231", "check 6: a second event within the life of the key, whatever the step's label", S3, "if (soon.length) fail(", "if (false) fail(", VERIFIER2],
  ["m232", "check 0: a late step's age against RelicTek's own times", S3, "if (apart && !apart.some(", "if (false && !apart.some(", VERIFIER2],
  ["m233", "check 0: a line's own time against the end of its request", S3, "if (r !== null && !(t - r >= ", "if (false && !(t - r >= ", VERIFIER2],
  ["m234", "check 7: stage 3's genesis type is not judged while it is not pinned", V, "SP.genesis_event_type ?? null) : undefined;", "SP.genesis_event_type ?? undefined) : undefined;", DEVELOPMENT3],
  ["m235", "check 7: a pinned genesis type is held to", "tools/ledger/chain.mjs", "if (type !== null && g.event_type !== type) err(", "if (false) err(", DEVELOPMENT3],
  ["m236", "a null genesis type refuses no run", S3, " && !OPTIONAL_VALUES.includes(k)", "", SELECTION3],
  ["m238", "check 7: unknown extra member in signed_head", "tools/ledger/chain.mjs", " || headKeys.some((k) => !allowedHeadKeys.has(k))", " || false", DEVELOPMENT3],
  ["m239", "check 7: signed_head.service_version held to the pin", "tools/ledger/chain.mjs", "if (pins.serviceVersion && head.service_version !== pins.serviceVersion)", "if (false)", DEVELOPMENT3],
  ["m240", "check 7: serviceVersion pin reaches verifySignerChain", V, ", serviceVersion: sp.service_version", "", DEVELOPMENT3],
];

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("tools/ledger/mutate.mjs")) {
  const only = process.argv[2] ? new Set(process.argv[2].split(",")) : null;
  const rows = [];
  for (const [id, name, file, from, to, tests = BAD] of MUTATIONS) {
    if (only && !only.has(id)) continue;
    const orig = fs.readFileSync(file, "utf8");
    if (!orig.includes(from)) {
      rows.push(`${id}\t${name}\tPATTERN NOT FOUND`);
      console.log(rows.at(-1));
      continue;
    }
    fs.writeFileSync(file, orig.replace(from, () => to));
    // Verifier-only mutations re-verify the dry runs of the last test run;
    // harness and mock mutations run the harness again.
    const reuse = /verify_offline|attempts_eval|chain|envelope|stage[23]\.mjs/.test(file);
    const env = { ...process.env, LEDGER_TEST_REUSE_RUNS: reuse ? "1" : "0" };
    let out = "";
    try {
      out = execFileSync(process.execPath, ["--test", ...tests], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 3_600_000 });
    } catch (e) {
      out = (e.stdout || "") + (e.stderr || "");
    } finally {
      fs.writeFileSync(file, orig);
    }
    // A harness mutation leaves dry runs made by the mutated harness in
    // target/; make them again with the restored code, or every later
    // verifier-only mutation would be judged on those runs.
    if (!reuse) {
      try {
        execFileSync(process.execPath, ["--test", ...tests], { encoding: "utf8", env: { ...process.env, LEDGER_TEST_REUSE_RUNS: "0" }, stdio: ["ignore", "pipe", "pipe"], timeout: 3_600_000 });
      } catch (e) {
        console.log(`${id}: the clean rerun after this mutation failed; later rows are not trustworthy`);
      }
    }
    const pass = /ℹ pass (\d+)/.exec(out)?.[1];
    const failN = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? 0);
    const failed = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].slice(0, 5);
    rows.push(`${id}\t${name}\t${failN > 0 ? "KILLED" : "SURVIVED"}\tpass ${pass} fail ${failN}${failed.length ? `\t${failed.join(" | ")}` : ""}`);
    console.log(rows.at(-1));
  }
  const survived = rows.filter((r) => /SURVIVED|NOT FOUND/.test(r)).length;
  console.log(`\n${rows.length - survived} of ${rows.length} mutations killed`);
  process.exitCode = survived ? 1 : 0;
}
