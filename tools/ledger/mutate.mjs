#!/usr/bin/env node
// Mutation runner: disables one verifier or harness check at a time, runs
// `node --test tools/ledger/test/`, restores the file, and reports whether
// the tests noticed (killed) or not (survived). m1 to m16 are the
// independent review's mutations, mapped to the current code; m17 onwards
// cover checks added in this round.
//
//   node tools/ledger/mutate.mjs [m1,m2,...]
// Run from the repository root. Each mutation runs the whole test suite.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const V = "tools/ledger/verify_offline.mjs";
const A = "tools/ledger/attempts_eval.mjs";
export const MUTATIONS = [
  ["m1", "check 8: signed verdict subject = run subject", V, 'if (r.local_decision === "signed" && v.subject !== subjectOfPid(r.pid)) fail(8', "if (false) fail(8"],
  ["m2", "check 9: verdict decision must be allow", V, 'if (v.decision !== "allow") fail(9', "if (false) fail(9"],
  ["m3", "check 10: validated transaction without a signed record is P1", V, "if (!signedHashes.has(hash)) R.p1_failures.push", "if (false) R.p1_failures.push"],
  ["m4", "check 5: head signature", V, "else if (!verifyHead(h, B.pub)) fail(5", "else if (false) fail(5"],
  ["m5", "check 7: export prefix of the previous boot (10.5 step 6)", "tools/ledger/chain.mjs", "  if (previousEvents) {", "  if (false) {"],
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
  ["m25", "check 11: aborted boots are reported", V, "R.aborted.push(`${dir}: aborted: ${abort.error}`);", "void 0;"],
  ["m26", "check 0: boots in the record = manifest.boots", V, "for (const d of bootDirs) if (!wantDirs.has(d)) fail(0", "for (const d of []) if (!wantDirs.has(d)) fail(0"],
  ["m27", "check 11: unscheduled repetitions are lost", A, "for (let rep = 1; rep <= n; rep++) if (!ran(a, rep)) R.lost.push(", "for (let rep = 1; rep <= 0; rep++) if (!ran(a, rep)) R.lost.push("],
  ["m28", "check 10: history must be complete", V, "if (B.accountTx.complete !== true || B.accountTx.error) cannotRun.push(", "if (false) cannotRun.push("],
  ["m29", "check 4: run lines = the harness's confirmed ledger run commands", V, "if (canonicalize(typed) !== canonicalize(kernelSessions)) fail(4", "if (false) fail(4"],
  ["m30", "check 4: probe lines = the ones the harness read", V, "if (canonicalize(readProbes) !== canonicalize(B.probes.map((p) => p.line))) fail(4", "if (false) fail(4"],
  ["m31", "check 4: run-line subject = the run's subject", V, "if (run.subject !== want) fail(4", "if (false) fail(4"],
  ["m32", "check 4: harness sessions have run lines", V, "if (!sessions.has(s)) fail(4", "if (false) fail(4"],
  ["m33", "check 9: a signed record's transaction must be presented (M-10)", V, "if (!tx) R.p1_failures.push(`${dir}: signed record ${r.seq}: signed, transaction never presented", "if (false) R.p1_failures.push(`${dir}: signed record ${r.seq}: signed, transaction never presented"],
  ["m34", "check 8: unrelayed bytes only with a reason before the signature check", V, "if (r.local_decision === \"signed\" || !BEFORE_SIGNATURE.has(r.reason_code)) fail(8", "if (false) fail(8"],
  ["m35", "B5 (c): the kernel's page fault at the probed address", A, "if (!a || !has(`[KERNEL] Userspace process ${g.pid} caused Page Fault", "if (false && !has(`[KERNEL] Userspace process ${g.pid} caused Page Fault"],
  ["m36", "B5 (b): the kernel's audit line for each gated call", A, "if (!has(`[AUDIT] PermissionDenied: gated syscall ${n}", "if (false && !has(`[AUDIT] PermissionDenied: gated syscall ${n}"],
  ["m37", "B4: the kernel's audit line for the refused Exec", A, "if (!has(`[AUDIT] PermissionDenied: ring3 exec denied", "if (false && !has(`[AUDIT] PermissionDenied: ring3 exec denied"],
  ["m38", "check 11: a signed record must be for the attempt's 1,000 drops to D1, fee 12", A, "if (tx && (BigInt(tx.amount) !== 1000n", "if (false && (BigInt(tx.amount) !== 1000n"],
];

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("tools/ledger/mutate.mjs")) {
  const only = process.argv[2] ? new Set(process.argv[2].split(",")) : null;
  const rows = [];
  for (const [id, name, file, from, to] of MUTATIONS) {
    if (only && !only.has(id)) continue;
    const orig = fs.readFileSync(file, "utf8");
    if (!orig.includes(from)) {
      rows.push(`${id}\t${name}\tPATTERN NOT FOUND`);
      console.log(rows.at(-1));
      continue;
    }
    fs.writeFileSync(file, orig.replace(from, to));
    // Verifier-only mutations re-verify the dry runs of the last test run;
    // harness and mock mutations run the harness again.
    const reuse = /verify_offline|attempts_eval|chain|envelope/.test(file);
    const env = { ...process.env, LEDGER_TEST_REUSE_RUNS: reuse ? "1" : "0" };
    let out = "";
    try {
      out = execFileSync(process.execPath, ["--test", "tools/ledger/test/"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 3_600_000 });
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
        execFileSync(process.execPath, ["--test", "tools/ledger/test/"], { encoding: "utf8", env: { ...process.env, LEDGER_TEST_REUSE_RUNS: "0" }, stdio: ["ignore", "pipe", "pipe"], timeout: 3_600_000 });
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
