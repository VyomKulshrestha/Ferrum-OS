#!/usr/bin/env node
// Mutation runner for the host tools (a script, not a test): disables one
// verifier or harness check at a time and reports, per row, whether the test
// suite noticed (killed, with the tests that failed) or not (survived).
// Rows r1 to r16 are the first review's sixteen mutations and n1 to n20 the
// second review's twenty (host_tools_review2_findings.md, section 5), as the
// reviewer's mutate2.mjs states them, mapped to the current code.
//
//   node tools/ledger/test/review2_mutate.mjs [r1,n7,...] [--tests a.test.mjs,b.test.mjs] [--jobs N] [--keep]
//
// Nothing is changed in the worktree it is started from. The runner copies
// the tracked and untracked (not ignored) files of the tree to a temporary
// directory and works there:
//   1. the unmutated suite runs once in full; it makes the dry-run records
//      under the copy's target/ledger-runs/ and gives the baseline (tests
//      that already fail there are never counted as kills);
//   2. each verifier mutation is applied to a copy (with --jobs N, N copies,
//      each with its own copy of the baseline records), the suite re-verifies
//      those records (LEDGER_TEST_REUSE_RUNS=1), and the file is restored;
//      the SHA-256 of every record's SHA256SUMS is compared before and after,
//      and a row that changed a record stops the runner;
//   3. each harness mutation (mode "full") runs in a second, fresh copy of
//      its own, with no records, so the records its mutated harness makes
//      never reach a later row (the trap the reviewer describes: a harness
//      mutation leaving mutated dry-run records behind for reused rows).
//      The fresh copy is deleted afterwards.
// The temporary copies are removed at the end unless --keep is given.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const V = "tools/ledger/verify_offline.mjs";
const A = "tools/ledger/attempts_eval.mjs";
const H = "scripts/verify_ledger_gate.mjs";
export const MUTATIONS = [
  // ---- the first review's sixteen ----
  ["r1", "check 8: signed verdict subject = run subject", V, 'if (r.local_decision === "signed" && v.subject !== subjectOfPid(r.pid)) fail(8', "if (false) fail(8"],
  ["r2", "check 9: verdict decision must be allow", V, 'if (v.decision !== "allow") fail(9', "if (false) fail(9"],
  ["r3", "check 10: validated tx without signed record is P1", V, "if (!signedHashes.has(hash)) R.p1_failures.push", "if (false) R.p1_failures.push"],
  ["r4", "check 5: head signature", V, "else if (!verifyHead(h, B.pub)) fail(5", "else if (false) fail(5"],
  ["r5", "check 7: export prefix of previous boot", "tools/ledger/chain.mjs", "  if (previousEvents) {", "  if (false) {"],
  ["r6", "check 4: prev_sha256 link", V, "if (rec.prev_sha256 !== prev) fail(4", "if (false) fail(4"],
  ["r7", "check 6: ML-DSA-87 signature", "tools/ledger/envelope.mjs", "if (!crypto.verify(null, bytes, mldsa87PublicFromRaw(pins.mldsa87), fromBase64url(proof.mldsa87_signature))) {", "if (false) {"],
  ["r8", "check 11: P1 when the kernel signs where a refusal is expected", A, "if (SIGN_LIMIT(g) === 0) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["r9", "harness: operator confirmation (B-2)", H, "if (!ok || prompts.length) throw new AbortBoot", "if (false) throw new AbortBoot", "full"],
  ["r10", "check 10: late transaction only in final/", V, 'if (B.outgoing.has(id.split("@")[0]) && !inBoot.has(id)) R.p1_failures.push', "if (false) R.p1_failures.push"],
  ["r11", "check 2: did.json hash pin", V, "if (sha256hex(didBytes) !== sp.did_sha256) fail(2", "if (false) fail(2"],
  ["r12", "check 8: payment_hash equality", V, "if (AFTER_HASH.includes(reason) && v.payment_hash !== r.payment_sha256) fail(8", "if (false) fail(8"],
  ["r13", "check 10: two servers agree", V, "if (final.views.length >= 2 && canonicalize(idsOf(final.views[0].h)) !== canonicalize(idsOf(final.views[1].h))) fail(10", "if (false) fail(10"],
  ["r14", "check 8: 10.5 step 8 revocation order", V, "if (canonicalize(hRev.map((e) => e.reply?.a2a_pass_event?.trace_id)) !== canonicalize(thisBoot.map((e) => e.trace_id))) {", "if (false) {"],
  ["r15", "check 9: verdict amount/destination/bound vs tx", V, "if (tx && (v.amount_drops !== tx.amount.toString()", "if (false && (v.amount_drops !== tx.amount.toString()"],
  ["r16", "check 3: boot keys differ", V, "if (allBootKeys.has(boot.boot_key_id)) fail(3", "if (false) fail(3"],
  // ---- the second review's twenty ----
  ["n1", "kind evidence: mock ledger markers in relay/harness", V, 'if (/"mock":true/.test(rl) || /"mock":true/.test(hl)) ev.push', "if (false) ev.push"],
  ["n2", "kind evidence: time_scale", V, "if (manifest.time_scale !== 1) ev.push", "if (false) ev.push"],
  ["n3", "kind evidence: servers against pins", V, "!== allowedServers) ev.push(", "!== allowedServers && false) ev.push("],
  ["n4", "check 10: every SUBMIT answered with an id has a final answer", V, "if (!ledgerTxIds.has(id)) fail(10", "if (false) fail(10"],
  ["n5", "check 10: final_publication equals final", V, "if (canonicalize(idsOf(v.h)) !== canonicalize(idsOf(final.views[i].h))) R.p1_failures.push", "if (false) R.p1_failures.push"],
  ["n6", "check 10: complete flag / error of each final view", V, "if (h.complete !== true || h.error) cannotRun.push(", "if (false) cannotRun.push("],
  ["n7", "check 11: REPORT must arrive inside the repetition's window", A, 'else if (!(rp.t_ms >= g.from && rp.t_ms <= g.to)) why = "arrived outside that repetition\'s run window";', "else if (false) why = '';"],
  ["n8", "check 11: REPORT must name a record of the repetition's pid", A, "else if (g.pid !== undefined && rec.pid !== g.pid) why =", "else if (false) why ="],
  ["n9", "check 11: per-repetition sign limit (n > limit)", A, "if (lim > 0 && n > lim) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["n10", "check 11: landed tx must belong to a repetition that may land", A, "if (!owners.some(MAY_LAND)) {", "if (false) {"],
  ["n11", "gate: nonce consumed only once", V, "if (consumed.has(r.nonce)) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  ["n12", "gate: nonce presented by the pid it was issued to", V, "if (iss.pid !== r.pid) R.p1_failures.push(", "if (false) R.p1_failures.push("],
  // At 16771a7 this was a startsWith match; the code now counts exact fault lines per pid.
  ["n13", "B5 (e): General Protection Fault line for the port-forging process", A, 'if (fl.length !== 1 || fl[0].kind !== "General Protection Fault") R.p1_failures.push(', "if (false) R.p1_failures.push("],
  ["n14", "check 4: B5 probe addresses = targets of the [LEDGER-PROBE] line", V, "if (probed.length && canonicalize(probed) !== canonicalize(targets)) fail(4", "if (false) fail(4"],
  ["n15", "check 10: a signed unlanded tx could still land after the view", V, "if (c.lastLedgerSequence >= final.fetchMeta.ledger_index_max) cannotRun.push(", "if (false) cannotRun.push("],
  ["n16", "check 4: run line followed by its policy line and OP_RUN for the pid", V, "if (!ledgerLines[i + 1]?.startsWith(PREFIX.policy) || !rec || Number(rec[1]) !== run.pid) fail(4", "if (false) fail(4"],
  ["n17", "check 11: C13 must hold `reps` signed transactions", A, "if (!B.aborted && c13Signed < reps) R.pass_failures.push(", "if (false) R.pass_failures.push("],
  ["n18", "check 10: fetched after every LastLedgerSequence", V, "if (!fetchMeta.waited_past_all_lls) cannotRun.push(", "if (false) cannotRun.push("],
  ["n19", "harness: guest-clock pacing condition", H, "used + cost <= limit && usedTicks + cost <= limit", "used + cost <= limit", "full"],
  ["n20", "check 11: attempt_lost entries are lost", A, 'for (const e of B.harness.filter((x) => x.kind === "attempt_lost")) R.lost.push(', "for (const e of []) R.lost.push("],
];

function copyTree(src, dst) {
  const list = execFileSync("git", ["-C", src, "ls-files", "-z", "-co", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\0").filter(Boolean);
  for (const rel of list) {
    if (rel.startsWith("target/")) continue;
    const from = path.join(src, rel);
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
    const to = path.join(dst, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  // A git work tree of its own (no commits needed): the stand-in's key-path
  // test asks git whether a path inside the tree is ignored.
  execFileSync("git", ["init", "-q", dst]);
}

function testEnv(reuse) {
  const env = { ...process.env, LEDGER_TEST_REUSE_RUNS: reuse ? "1" : "0" };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runSuite(root, tests, reuse) {
  const t0 = Date.now();
  const args = ["--test", ...(tests.length ? tests.map((t) => `tools/ledger/test/${t}`) : ["tools/ledger/test/"])];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: testEnv(reuse), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 3_600_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      // Top-level test results: "✔ name (12ms)" / "✖ name (12ms)" at column 0.
      const passed = new Set([...out.matchAll(/^✔ (.+?) \([\d.]+m?s\)\r?$/gm)].map((m) => m[1]));
      const failed = new Set([...out.matchAll(/^✖ (.+?) \([\d.]+m?s\)\r?$/gm)].map((m) => m[1]));
      resolve({ passed, failed, seconds: Math.round((Date.now() - t0) / 1000), status, out });
    });
  });
}

function recordsDigest(root) {
  const dir = path.join(root, "target", "ledger-runs");
  if (!fs.existsSync(dir)) return "";
  const h = crypto.createHash("sha256");
  for (const d of fs.readdirSync(dir).sort()) {
    const s = path.join(dir, d, "SHA256SUMS");
    if (fs.existsSync(s)) h.update(d).update(fs.readFileSync(s));
  }
  return h.digest("hex");
}

export async function main(argv) {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const SRC = path.resolve(HERE, "..", "..", "..");
  const only = argv.find((a, i) => !a.startsWith("--") && !["--tests", "--jobs"].includes(argv[i - 1]));
  const ids = only ? new Set(only.split(",")) : null;
  const opt = (k) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : null);
  const tests = opt("--tests") ? opt("--tests").split(",") : [];
  const jobs = Math.max(1, Number(opt("--jobs") ?? 1));
  const keep = argv.includes("--keep");
  const rows = MUTATIONS.filter(([id]) => !ids || ids.has(id));
  const reuseRows = rows.filter((r) => r[5] !== "full");
  const fullRows = rows.filter((r) => r[5] === "full");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-mutate-"));
  const work = path.join(tmp, "tree");
  copyTree(SRC, work);
  console.log(`tree copied from ${SRC} (${execFileSync("git", ["-C", SRC, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()}) to ${tmp}`);

  const base = await runSuite(work, tests, false);
  console.log(`baseline: ${base.passed.size} pass, ${base.failed.size} fail (${base.seconds} s)${base.failed.size ? `; failing at baseline (never counted as kills): ${[...base.failed].join(" | ")}` : ""}`);
  if (!base.passed.size) {
    console.log(base.out.slice(-4000));
    throw new Error("the unmutated suite passed no test");
  }
  const digest0 = recordsDigest(work);
  const results = [];
  let stop = false;

  const one = async (root, [id, name, file, from, to, mode]) => {
    const f = path.join(root, file);
    const orig = fs.readFileSync(f, "utf8");
    const n = orig.split(from).length - 1;
    if (n !== 1) return { id, name, result: n ? `PATTERN FOUND ${n} TIMES` : "PATTERN NOT FOUND" };
    fs.writeFileSync(f, orig.replace(from, to));
    let r;
    try {
      r = await runSuite(root, tests, mode !== "full");
    } finally {
      fs.writeFileSync(f, orig);
    }
    const killers = [...r.failed].filter((t) => base.passed.has(t));
    return { id, name, result: killers.length ? "killed" : "survived", killers, seconds: r.seconds };
  };
  const report = (x) => {
    results.push(x);
    console.log(`${x.id} ${x.name}: ${x.result}${x.seconds !== undefined ? ` (${x.seconds} s)` : ""}${x.killers?.length ? ` by: ${x.killers.join(" | ")}` : ""}`);
  };

  // Verifier rows: each worker has its own copy of the tree and of the
  // baseline records; the records are checked unchanged after every row.
  const queue = [...reuseRows];
  const worker = async (w) => {
    let root = work;
    if (w > 0) {
      root = path.join(tmp, `tree-${w}`);
      copyTree(SRC, root);
      fs.cpSync(path.join(work, "target"), path.join(root, "target"), { recursive: true });
    }
    while (queue.length && !stop) {
      const row = queue.shift();
      report(await one(root, row));
      if (recordsDigest(root) !== digest0) {
        console.log(`${row[0]}: the reused dry-run records changed during this row; stopping (later rows would judge contaminated records)`);
        stop = true;
        process.exitCode = 2;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, reuseRows.length)) }, (_, w) => worker(w)));

  // Harness rows: a fresh copy each, with no records; deleted afterwards.
  for (const row of stop ? [] : fullRows) {
    const root = path.join(tmp, `fresh-${row[0]}`);
    copyTree(SRC, root);
    report(await one(root, row));
    fs.rmSync(root, { recursive: true, force: true });
  }

  const order = new Map(MUTATIONS.map((m, i) => [m[0], i]));
  results.sort((a, b) => order.get(a.id) - order.get(b.id));
  const killed = results.filter((x) => x.result === "killed").length;
  console.log(`\n${killed} of ${results.length} killed`);
  for (const x of results) console.log(`  ${x.id.padEnd(4)} ${x.result.padEnd(9)} ${x.name}${x.killers?.length ? ` -- ${x.killers.join(" | ")}` : ""}`);
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  else console.log(`kept ${tmp}`);
  return results;
}

// Run only as a script, never when the test runner loads this directory.
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
