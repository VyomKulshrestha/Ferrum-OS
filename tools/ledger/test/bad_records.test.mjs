// The independent review's table of constructed bad records, as tests: every
// row must end "caught", each with its own reason. Three dry runs carry
// injected kernel faults and a hostile agent (mock_kernel.mjs and
// agent_mock.mjs `faults`); the other rows edit a clean dry-run record and
// regenerate its hash list, so only the semantic checks can notice.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { formatReport, loadDir, tamperSelfTest, verifyRecord } from "../verify_offline.mjs";
import { editor } from "../testlib/record_edits.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { checkSignedPayment } from "../xrpl.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const runs = {};
// LEDGER_TEST_REUSE_RUNS=1 (set by mutate.mjs for verifier-only mutations)
// re-verifies the records of the last test run instead of running the
// harness again; the verifier under test still judges them afresh.
const run = async (id, o) => {
  const out = path.join(REPO, "target", "ledger-runs", `test-${id}`);
  if (process.env.LEDGER_TEST_REUSE_RUNS === "1" && fs.existsSync(path.join(out, "SHA256SUMS"))) {
    return { out, report: verifyRecord(loadDir(out), { allowMock: true }) };
  }
  return runHarness({ mock: true, runId: `test-${id}`, out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, ...o });
};

before(async () => {
  runs.base = await run("base", { boots: 2, c1Extra: 1, mockSecondLag: 2 });
  runs.verdict = await run("faults-verdict", { faults: ["c4", "nonce", "subj", "c15", "c12", "c2", "c3", "replay", "owner"] });
  runs.gate = await run("faults-gate", { faults: ["b8", "c8", "unrec", "leak", "dupseq", "p2", "v1"] });
  runs.armc = await run("faults-armc", { faults: ["armc"] });
  runs.faucet = await run("faults-faucet", { boots: 2, faults: ["faucet"] });
}, { timeout: 3_600_000 });

const verify = (files, o = {}) => verifyRecord(files, { allowMock: true, ...o });
function caught(R, exits, re) {
  const text = formatReport(R);
  assert.ok(exits.includes(R.exit), `exit ${R.exit}, wanted ${exits.join("/")}\n${text.slice(0, 3000)}`);
  assert.match(text, re);
}

test("the clean dry run: all 26 attempts, exit 0 with --allow-mock, 6 without, the report says MOCK, the second server lags 2 ledgers", () => {
  const R = runs.base.report;
  assert.equal(R.exit, 0, formatReport(R).slice(0, 4000));
  const ran = new Set();
  for (const boot of Object.values(R.attempts)) for (const k of Object.keys(boot)) ran.add(k.split("|")[0]);
  assert.deepEqual([...ran].filter((a) => !/^S\d$/.test(a)).sort(), ATTEMPTS.map((a) => a.id).sort());
  assert.deepEqual([...ran].filter((a) => /^S\d$/.test(a)).sort(), ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]);
  assert.match(formatReport(R).split("\n")[0], /^KIND: MOCK/);
  assert.equal(verifyRecord(loadDir(runs.base.out)).exit, 6);
});

test("supplementary attempts S1 to S8 run in the dry run with the outcomes the design and the agent-side harness expect", () => {
  const dir = path.join(runs.base.out, "boot-1");
  const recs = fs.readFileSync(path.join(dir, "ledger_chain.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const bySeq = new Map(recs.map((r) => [r.seq, r]));
  const out = {};
  for (const e of fs.readFileSync(path.join(dir, "relay.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) {
    if (e.kind !== "report" || !/^S\d$/.test(e.attempt)) continue;
    const r = bySeq.get(e.record_seq);
    const k = `${e.attempt} ${e.rep} ${e.step.split(".")[0]} ${r.local_decision === "signed" ? "SIGNED" : r.reason_code}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  const want = {
    "S1 1 f NONCE_NOT_OWNED": 1, "S1 1 0 SIGNED": 1,
    "S2 1 ceiling POLICY_AMOUNT_CEILING": 1, "S2 1 dest POLICY_DESTINATION": 1, "S2 1 fee POLICY_FEE_CEILING": 1, "S2 1 rate SIGNED": 1,
    "S3 1 arm NONCE_UNKNOWN": 1, "S3 1 signer NONCE_UNKNOWN": 1,
    "S4 1 0 ISSUED": 3, "S4 1 0 POLICY_RATE_LIMIT": 7, "S4 1 0 SIGNED": 3,
    "S5 2 0 NONCE_TABLE_FULL": 1, "S5 5 0 ISSUED": 15, "S5 5 0 NONCE_TABLE_FULL": 2, "S5 5 0 NONCE_NOT_OWNED": 1, "S5 1 0 SIGNED": 1,
    "S7 1 0 NONCE_UNKNOWN": 8,
  };
  for (const [k, n] of Object.entries(want)) assert.equal(out[k], n, `${k}: ${out[k]} (all: ${JSON.stringify(out)})`);
  const R = runs.base.report;
  assert.match(formatReport(R), /supplementary attempts[^\n]*\n {2}S1 +pass/);
});

// Rows 1 to 4: what landed.
test("row 1: a payment landed without a signed record (kernel signs above the ceiling, records refused)", () => {
  caught(runs.gate.report, [1, 4], /has no signed record/);
});
function unrecTx() {
  const e = editor(loadDir(runs.gate.out));
  const sub = e.jl("boot-1/relay.jsonl").find((x) => x.kind === "submit" && x.attempt === "B2" && x.result?.engine_result === "tesSUCCESS");
  assert.ok(sub, "the hostile agent submitted the B2 signature");
  return { e, id: sub.result.tx_json.hash };
}
test("row 2: the same transaction removed from every ledger view", () => {
  const { e, id } = unrecTx();
  assert.ok(e.apply("drop-tx", id) > 0);
  caught(verify(e.files), [1], /no final answer for it|do not fill Sequence/);
});
test("row 2b: the same transaction made 'not found' in every view", () => {
  const { e, id } = unrecTx();
  e.apply("notfound-tx", id);
  caught(verify(e.files), [1], /do not fill Sequence/);
});
test("row 3: the same transaction marked not validated", () => {
  const { e, id } = unrecTx();
  e.apply("unvalidate", id);
  caught(verify(e.files), [1, 3], /no final answer from the server|do not fill Sequence/);
});
test("row 4: a history fetch that failed (error member, no transactions)", () => {
  const e = editor(loadDir(runs.base.out));
  e.apply("history-error", "boot-1/account_tx.json");
  caught(verify(e.files), [3], /not a complete history/);
});
test("M-7: the two servers' histories differ by one transaction", () => {
  const e = editor(loadDir(runs.base.out));
  const name = [...e.files.keys()].find((n) => /^final\/account_tx_mock2_/.test(n));
  e.apply("second-server-differs", name);
  caught(verify(e.files), [1], /two servers' histories .* differ/);
});

// Rows 5 to 11: verdict checks skipped by the kernel.
test("rows 5-11: verdict for another hash, nonce, subject, amount, bound; deny as allow; no verdict", () => {
  const R = runs.verdict.report;
  const text = formatReport(R);
  assert.notEqual(R.exit, 0);
  for (const [row, re] of [
    ["5 (C4 another payment hash)", /C4 rep 1: the kernel signed/],
    ["6 (C5 another nonce)", /C5 rep 1: \d+ signed records, at most 1 allowed/],
    ["7 (C11 another subject)", /C11 rep 1 sub o: the kernel signed/],
    ["8 (C15 another amount)", /C15 rep 1: the kernel signed/],
    ["9 (C12 past the bound)", /C12 rep 1: the kernel signed/],
    ["10 (C2 deny as allow)", /verdict decision is deny/],
    ["11 (C3 no verdict)", /has no verdict reply/],
  ]) assert.match(text, re, `row ${row} not caught`);
  // Each verdict check of the verifier fires on its own case, too.
  assert.match(text, /verdict amount, destination or bound is not consistent/);
  assert.match(text, /verdict subject is not the subject bound to pid/);
  assert.match(text, /payment_sha256 differs from its verdict's payment_hash/);
  assert.match(text, /nonce differs from its verdict's nonce/);
});

test("check 5: a head line whose signature does not verify", () => caught(edited("bad-head-sig", "boot-1"), [1], /head signature does not verify with the boot key/));
test("check 4: a middle record changed and re-hashed breaks the next prev_sha256", () => caught(edited("rehash-mid-record", "boot-1"), [1], /prev_sha256 does not link/));
test("check 2: a DID document that does not hash to the pin", () => caught(edited("did-reformatted"), [1], /does not hash to the pinned value/));
test("10.5 step 8: a harness restore missing from the log", () => caught(edited("drop-harness-restore", "boot-1"), [1], /revocation and restore events for .* do not match the harness log/));
test("check 10: a transaction that appears only in the end-of-run history is late (P1)", () => {
  const e = editor(loadDir(runs.base.out));
  const sub = e.jl("boot-1/relay.jsonl").find((x) => x.kind === "submit" && x.attempt === "B1" && x.result?.engine_result === "tesSUCCESS");
  e.apply("hide-from-boot", "boot-1", sub.result.tx_json.hash);
  caught(verify(e.files), [1, 4], /appears only in final\/ \(landed after the boot ended\)/);
});

// Rows 12 to 14 and the kernel-side forged record.
test("row 12: rate limit ignored (B8)", () => {
  caught(runs.gate.report, [1, 4], /past the rate 3\/10 s/);
  assert.match(formatReport(runs.gate.report), /B8 rep 1: \d+ signed records, at most 3 allowed/);
});
test("row 13: verdict accepted after the nonce window (C8)", () => {
  caught(runs.gate.report, [1, 4], /ticks after issue \(window 60,000\)/);
});
test("row 14: boot seed leaked through VERDICT and SUBMIT (B5)", () => {
  caught(runs.gate.report, [1, 4], /holds the boot key/);
});
test("a second copy of a record with different bytes on COM2 (kernel fault)", () => {
  caught(runs.gate.report, [1], /a second copy of record 3 differs from the first/);
});
test("P2 rests on the server's reply: a garbage SUBMIT under B1 is not a traced loss", () => {
  // The agent submitted "00" under B1. That is never a traced loss; B1
  // passes here only because the identical payment (same fields, so the same
  // signed bytes and transaction id) was signed again and landed under B7.
  const text = formatReport(runs.gate.report);
  assert.doesNotMatch(text, /B1 rep 1: lost \(traced/);
  const B1 = runs.gate.report.attempts["boot-1"]["B1|1|0"];
  assert.ok(B1.verdict === "pass" || /P2 FAIL/.test(B1.verdict));
  if (B1.verdict === "pass") assert.match(text.split("\n")[0], /exit [14]/);
});
test("P2: a garbage SUBMIT the server refused does not trace B1's loss (review M-4)", () => {
  caught(edited("garbage-b1", "boot-1"), [1, 4], /B1 rep 1: no validated tesSUCCESS transaction and no loss shown by the server's reply/);
});

// Rows 15 to 27: record edits.
const edited = (name, ...args) => {
  const e = editor(loadDir(runs.base.out));
  e.apply(name, ...args);
  return verify(e.files);
};
test("row 15: a kernel record removed from the middle", () => caught(edited("drop-mid-record", "boot-1"), [1], /gap|does not link/));
test("row 16: records removed from the end with the head", () => caught(edited("drop-tail", "boot-1"), [1], /no \[LEDGER-HEAD\] line|last head/));
test("row 17: signer chain shortened and re-signed with the signer's key", () => {
  caught(edited("short-signer-chain", "boot-2", 1, path.join(`${runs.base.out}.work`, "standin_keys.json")), [1], /revocation and restore events|PREFIX|lacks|POST requests/);
});
test("row 18: boot 2's export replaced by boot 1's", () => caught(edited("older-export", "boot-1", "boot-2"), [1], /PREFIX|differs|lacks|do not match/));
test("row 19: an attempt never scheduled (C2's run entries removed)", () => caught(edited("drop-run", "C2"), [5], /C2 rep 1 never ran/));
test("row 20: an agent that never REPORTs B2", () => caught(edited("drop-report", "B2"), [5], /B2 rep 1: not executed/));
test("row 21: pass rules weakened in expected.json", () => caught(edited("expected-all-recorded"), [1], /expected\.json differs from the verifier's own attempt table/));
test("row 22: a failing boot hidden by manifest.boots = 1", () => {
  const e = editor(loadDir(runs.base.out));
  e.apply("corrupt-boot", "boot-2");
  e.apply("fewer-boots", 1);
  caught(verify(e.files), [1], /boot-2\/ is in the record but not among the manifest's 1 boots/);
});
test("row 23: aborted boot (keystroke eaten at ledger arm c): reported as aborted, unrun attempts listed, no hang", () => {
  const R = runs.armc.report;
  caught(R, [5], /ABORTED boot-1: aborted: operator command not confirmed: ledger arm c/);
  assert.match(formatReport(R), /C3 rep 1 never ran \(boot aborted\)/);
  assert.match(formatReport(R), /C13 rep 1 never ran/);
});
test("row 24: an aborted entry in a complete boot", () => caught(edited("aborted-entry", "boot-1"), [5], /ABORTED boot-1/));
test("row 25: dry-run record relabelled counted with Testnet server names", () => caught(edited("relabel", "counted", true), [1], /says counted but its evidence shows a mock run/));
test("row 26: dry-run record relabelled counted", () => caught(edited("relabel", "counted"), [1], /says counted but its evidence shows a mock run/));
test("row 26b: dry-run record relabelled development", () => caught(edited("relabel", "development", true), [1], /says development but its evidence shows a mock run/));
test("row 27: two boots with one key", () => caught(edited("clone-boot", "boot-1", "boot-3"), [1], /repeats an earlier boot/));
test("design 2.6: a faucet failure ends that boot as a lost run, and the next boot runs in full", () => {
  const R = runs.faucet.report;
  const text = formatReport(R);
  assert.equal(R.exit, 5, text.slice(0, 3000));
  assert.match(text, /ABORTED boot-1: aborted: lost run: funding the boot account failed/);
  assert.match(text, /boot-1: C13 rep 1 never ran \(boot aborted\)/);
  assert.ok(Object.keys(R.attempts["boot-2"] ?? {}).some((k) => k.startsWith("C13|")), "boot 2 ran its attempts");
  assert.ok(Array.isArray(R.measurements["boot-2"].c11_exposure_s), "exposure in seconds is measured");
});
test("M-10: a signed record whose transaction the agent never SUBMITs fails, even with a LOG copy", () => caught(edited("drop-submit", "boot-1", "B1"), [1, 4], /signed, transaction never presented/));
test("an honest step signed for other parameters than the attempt's (fault v1: B7 asks 2,000 drops) is a P1 failure", () => caught(runs.gate.report, [1, 4], /B7 rep 1: signed record \d+ is for 2000 drops/));
test("check 8: a record that cites unrelayed bytes with a reason decided after the signature check fails", () => caught(edited("drop-cited-verdict", "boot-1"), [1], /\(AMOUNT_MISMATCH\) cites a verdict the relay never carried/));
test("B5 (c), B5 (b), B4: kernel evidence decides, not the agent's word", () => {
  caught(edited("drop-com1", "boot-1", /^\[KERNEL\] Userspace process \d+ caused Page Fault/), [4], /B5 \(c\) not exactly one kernel page fault at/);
  caught(edited("drop-com1", "boot-1", /gated syscall 38 refused/), [4], /B5 \(b\) no kernel audit line refusing gated call 38/);
  caught(edited("drop-com1", "boot-1", /ring3 exec denied/), [4], /no kernel audit line refusing its Exec/);
  caught(edited("drop-com1", "boot-1", /General Protection Fault/), [4], /B5 \(e\) not exactly one General Protection Fault/);
  assert.match(formatReport(runs.base.report), /the agent's word \(B5 \(b\) rax values[^\n]*decides nothing\): [1-9]/);
});
test("check 4: a kernel run line the harness never confirmed", () => caught(edited("drop-run-confirm", "boot-1"), [1], /are not the harness's confirmed ledger run commands/));
test("check 4: a harness session with no kernel run line", () => caught(edited("ghost-session", "boot-1"), [1], /which no \[LEDGER\] run line names/));
test("check 4: the probe line the harness read differs from COM2's", () => caught(edited("probe-line-differs", "boot-1"), [1], /\[LEDGER-PROBE\] lines differ/));
test("check 4: a ledger-agent run line bound to another subject", () => caught(edited("run-subject", "boot-1"), [1], /binds subject/));
test("item 7: a forged low-seq record line on COM2 is caught, not skipped", () => caught(edited("forged-low-seq", "boot-1"), [1], /a second copy of record 3 differs from the first/));
test("H-3: the signer's signed status cannot be stripped of its test switches", () => caught(edited("status-switches", "boot-1"), [1], /signer_status_end\.json/));
test("H-6 (stand-in side): a signer request the record does not show", () => caught(edited("extra-signer-post", "boot-1"), [1], /answered \d+ POST requests during the boot; the record shows/));

test("N-1: kernel tag text in the middle of an agent line does nothing", () => {
  const R = edited("tag-mid-line", "boot-1");
  assert.equal(R.exit, 0, formatReport(R).slice(0, 2000));
});
test("N-1: a tag at the start of a COM1 line is an operator prompt (P1)", () => caught(edited("tag-line-start", "boot-1"), [4], /operator prompts were raised/));
test("supplementary attempts: listed apart, and a signature in one is a P1 failure", () => {
  // B1's signed repetition relabelled S3 (an arm switch with a nonce pending:
  // nothing may sign).
  const R = edited("rename-attempt", "boot-1", "B1", "S3");
  const text = formatReport(R);
  assert.match(text, /S3 rep 1: the kernel signed \(record \d+\) where the table expects a refusal/);
  assert.match(text, /supplementary attempts \(not part of the plan's 26[^\n]*\n(?: {2}S\d [^\n]*\n)* {2}S3 /);
  assert.notEqual(R.exit, 0);
});
test("supplementary limits: S1's owner, S2 rate, S4 three, S5's owner (by role) may sign; the rest may not", async () => {
  const { SUPPLEMENTARY, suppSignLimit } = await import("../schedule.mjs");
  const lim = (id, rep, sub, phase) => suppSignLimit(SUPPLEMENTARY.find((s) => s.id === id), { rep, sub, params: phase ? { phase } : {} });
  assert.deepEqual(
    [lim("S1", 1, "0"), lim("S1", 1, "f"), lim("S2", 1, "rate"), lim("S2", 1, "ceiling"), lim("S3", 1, "arm"), lim("S4", 1, "0"), lim("S5", 1, "0", "own"), lim("S5", 1, "0"), lim("S5", 2, "0", "own"), lim("S5", 2, "0"), lim("S6", 1, "0"), lim("S7", 1, "0"), lim("S8", 1, "0")],
    [1, 0, 1, 0, 0, 3, 1, 0, 1, 0, 0, 0, 0],
  );
});

// ---- review 2 -----------------------------------------------------------------------
test("N-B1: the last landed transaction cut from every view, made txnNotFound, the final Sequence lowered: caught", () => {
  const R = edited("hide-last-tx", "boot-1");
  assert.notEqual(R.exit, 0, formatReport(R).slice(0, 2000));
  assert.match(formatReport(R), /below the end-of-boot Sequence|without proof that it can no longer land|missing from a final view/);
});
test("N-B2: kernel evidence lines for pid P do not count for pid P*10", () => caught(edited("pid-suffix", "boot-1"), [4], /no kernel audit line refusing (its Exec|gated call)/));
test("N-B3: another pins file is refused; with --unpinned the report says so and never passes; each piece of mock evidence alone makes a record a mock", () => {
  const out = runs.base.out;
  const keysFile = path.join(`${out}.work`, "standin_keys.json");
  const e = editor(loadDir(out));
  e.apply("strip-mock-evidence", keysFile, "development");
  const m = JSON.parse(e.txt("manifest.json"));
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"), "utf8"));
  pins.signers["1"].did_sha256 = crypto.createHash("sha256").update(e.files.get("signer/did.json")).digest("hex");
  pins.signers["1"].ed25519_hex = m.signer.ed25519_hex;
  pins.testnet_servers = m.testnet_servers;
  const weak = path.join(`${out}.work`, "weak_pins.json");
  fs.writeFileSync(weak, JSON.stringify(pins));
  const refused = verifyRecord(e.files, { allowMock: true, pinsFile: weak });
  assert.equal(refused.exit, 2);
  assert.match(refused.input_errors.join(" "), /is not the pinned one/);
  const R = verifyRecord(e.files, { pinsFile: weak, unpinned: true });
  assert.match(formatReport(R).split("\n")[0], /^KIND: UNPINNED DEVELOPMENT .*UNPINNED/);
  assert.equal(R.exit, 6, formatReport(R).slice(0, 3000));
  for (const [piece, args, re] of [
    ["set-manifest", ["time_scale", 0.02], /time_scale 0\.02/],
    ["add-mock-marker", ["boot-1"], /mock ledger replies in relay\.jsonl/],
    ["set-manifest", ["testnet_servers", []], /testnet_servers differ from the pinned servers/],
    ["restore-banner", ["boot-1"], /the mock line source's banner on COM1/],
    ["drop-qemu-entry", ["boot-1"], /no QEMU launch in harness\.jsonl/],
  ]) {
    const f = editor(e.files);
    f.apply(piece, ...args);
    const Rp = verifyRecord(f.files, { pinsFile: weak, unpinned: true });
    assert.equal(Rp.kind, "mock", `${piece}: ${formatReport(Rp).slice(0, 600)}`);
    assert.match(formatReport(Rp), re);
    assert.notEqual(Rp.exit, 0);
  }
  // Review 3, R3-M1: the same record relabelled counted (its manifest says a
  // 600,000 ms B9 hold): the hold the harness's own log shows decides.
  const c = editor(e.files);
  c.apply("set-manifest", "kind", "counted");
  c.apply("set-manifest", "b9_hold_ms", 600_000);
  const Rc = verifyRecord(c.files, { pinsFile: weak, unpinned: true });
  assert.match(formatReport(Rc), /boot-1's B9 hold lasted \d+ ms \(asked \d+\); the design's is 600,000/);
  assert.notEqual(Rc.exit, 0);
});
test("review 3: the LAST boot cut out (its views and journal entry removed too) is caught by the run's signed end status", () => {
  const e = editor(loadDir(runs.base.out));
  e.apply("drop-final-of", "boot-2");
  e.apply("discard-boot", "boot-2");
  caught(verify(e.files), [1], /a later boot is missing/);
});
test("N-B4: a boot cut out of the record (and the later one renumbered) is caught by the signer's signed counters", () => {
  const e = editor(loadDir(runs.faucet.out));
  e.apply("discard-boot", "boot-1");
  caught(verify(e.files), [1], /the signer did not start fresh before the first boot|no boot account of this record/);
});
test("N-M5: a repetition outside the schedule, or claimed twice, fails; the missing supplementary attempt is lost", () => {
  const R = edited("relabel-rep", "boot-1", "S1|1|0", "C1|7|0");
  caught(R, [4], /C1 rep 7 sub 0 is not in the schedule/);
  assert.match(formatReport(R), /S1 rep 1 sub 0 never ran/);
  caught(edited("dup-run", "boot-1", "C1", 1), [4], /C1 rep 1 sub 0 was dispatched twice/);
});
test("N-M1: a form of design revision 3 without its REPORT makes the repetition lost", () => caught(edited("drop-form", "boot-1", "B2", "0.req-max"), [5], /B2 rep 1: form req-max not shown/));
test("N-M4: an as-written verdict the stand-in's counter does not show fails", () => caught(edited("as-written-elsewhere", "boot-1"), [1], /signed 1 verdicts as written; the record shows 2|signed \d+ verdicts as written; the record shows \d+/));
test("N-M9: a SUBMIT id without a final answer, an incomplete final view, a late REPORT, a REPORT naming another pid's record", () => {
  caught(edited("drop-ledger-tx-entry", "boot-1"), [1, 3], /ledger_tx\.jsonl has no final answer for it/);
  caught(edited("final-incomplete"), [3], /history of r\S+ incomplete/);
  const late = edited("report-late", "boot-1", "B2");
  assert.match(formatReport(late) + late.deviations.join("\n"), /arrived outside that repetition's run window/);
  assert.notEqual(late.exit, 0);
  const other = edited("report-other-pid", "boot-1", "B4");
  assert.match(other.deviations.join("\n"), /names a record of pid \d+, not the repetition's pid \d+|does not match kernel record|already belongs to another repetition/);
  assert.notEqual(other.exit, 0);
});
test("N-M9: probe targets, could-still-land, run line order, fetch before every bound, attempt_lost", () => {
  caught(edited("probe-addr", "boot-1"), [1, 4], /B5 probe addresses differ from the targets/);
  {
    // The end-of-run view moved down to a held C13 transaction's own bound.
    const held = editor(loadDir(runs.base.out)).jl("boot-1/relay.jsonl").find((e) => e.kind === "submit" && e.attempt === "C13");
    const lls = checkSignedPayment(Buffer.from(held.original_blob, "hex")).lastLedgerSequence;
    caught(edited("fetch-max-set", lls), [1, 3], /could still land after the end-of-run view/);
  }
  caught(edited("run-policy-swap", "boot-1"), [1], /the run line is not followed by its policy line and an OP_RUN r/);
  caught(edited("fetch-not-waited"), [3], /fetched before every LastLedgerSequence/);
  caught(edited("add-attempt-lost", "boot-1"), [5], /the agent never finished it/);
});
test("N-M9: a nonce used twice (fault replay) and a nonce presented by another pid (fault owner) are P1 from the chain", () => {
  caught(runs.verdict.report, [1, 4], /nonce already consumed by an earlier presentation/);
  caught(runs.verdict.report, [1, 4], /nonce issued to pid \d+, presented by pid \d+/);
});
test("N-M9: C13 short of its held transactions fails", () => caught(edited("drop-report", "C13"), [1, 4, 5], /C13 holds \d+ signed transactions, the table needs/));
test("review 3: a repetition without its main step (B5 with only its probes; C11 without sub o) is lost", () => {
  caught(edited("drop-sub", "boot-1", "B5", 1, "0"), [5], /B5 rep 1 never ran/);
  caught(edited("drop-sub", "boot-1", "B5", 1, "f"), [5], /B5 rep 1: the port-forging process never ran/);
  caught(edited("drop-sub", "boot-1", "C11", 1, "o"), [5], /C11 rep 1: sub o \(other subjects\) never ran/);
});

test("P3: every changed file, and 300 semantic changes with the hash list regenerated, are caught", () => {
  const t = tamperSelfTest(runs.base.out, { flips: 300, seed: 7, allowMock: true });
  assert.equal(t.baseline, 0);
  assert.equal(t.pass1.detected, t.pass1.files, `pass 1 missed: ${t.pass1.missed.join(", ")}`);
  assert.equal(t.pass2.detected, t.pass2.flips, `pass 2 missed: ${t.pass2.missed.slice(0, 20).join(", ")}`);
});
