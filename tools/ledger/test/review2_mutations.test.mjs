// One targeted test per check the second review's mutations n1 to n20 disable
// (host_tools_review2_findings.md, section 5). Each test fails when its check
// is disabled and passes on the unmutated code, and asserts the exit code and
// the reason text, not only "non-zero". The tests are named after the
// mutation. Records: one clean 1-boot dry run, and one dry run with the
// kernel faults `replay` (a nonce is not deleted when presented) and `owner`
// (a nonce is accepted from another pid). n19 tests the harness's pacing
// function directly.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadDir, verifyRecord } from "../verify_offline.mjs";
import { Harness } from "../../../scripts/verify_ledger_gate.mjs";
import { checkSignedPayment } from "../xrpl.mjs";
import { caught, dryRun, edit, edited, ownTxs, reportText, strippedWithWeakPins, txIdOf, verify, writePins } from "../testlib/review2_helpers.mjs";

const runs = {};
let base; // the clean record's files
before(async () => {
  runs.base = await dryRun("mut-base");
  runs.gate = await dryRun("mut-gate", { faults: ["replay", "owner"] });
  base = loadDir(runs.base.out);
}, { timeout: 1_800_000 });

const addrOf = (files, b = "boot-1") => /address=(\S+)/.exec(files.get(`${b}/ledger.log`).toString("utf8").split("\n")[0])[1];
const reportsOf = (jl, att, rep = 1) => jl("boot-1/relay.jsonl").filter((e) => e.kind === "report" && e.attempt === att && Number(e.rep) === rep);

test("baseline: the clean record passes with --allow-mock", () => {
  assert.equal(runs.base.report.exit, 0, reportText(runs.base.report).slice(0, 3000));
});

// ---- n1 to n3: each piece of kind evidence on its own ----------------------------
// The record with every piece of mock evidence removed, verified --unpinned
// against a pins file naming its throwaway signer and its servers, is
// development (exit 6: unpinned). Putting back one piece makes it a mock
// that claims to be development: check 0, exit 1, with that piece named.
let stripped;
const strip = () => (stripped ??= strippedWithWeakPins(runs.base.out));
test("kind evidence baseline: the stripped record is development under the weak pins (exit 6, unpinned)", () => {
  const { files, weak } = strip();
  const R = verifyRecord(files, { pinsFile: weak, unpinned: true });
  assert.equal(R.kind, "development", reportText(R).slice(0, 3000));
  assert.deepEqual(R.kind_evidence, []);
  assert.equal(R.exit, 6, reportText(R).slice(0, 3000));
});
test("n1: a mock ledger marker in relay.jsonl alone makes the record a mock (exit 1, check 0)", () => {
  const { files, weak } = strip();
  const f = edit(files, ({ jl, putJl }) => {
    const rows = jl("boot-1/relay.jsonl");
    const i = rows.findIndex((e) => e.kind === "rpc");
    rows[i] = { ...rows[i], mock: true };
    putJl("boot-1/relay.jsonl", rows);
  }).files;
  const R = verifyRecord(f, { pinsFile: weak, unpinned: true });
  assert.equal(R.kind, "mock");
  caught(R, 1, /the record says development but its evidence shows a mock run: boot-1: mock ledger replies in relay\.jsonl$/m);
});
test("n2: a time scale other than 1 alone makes the record a mock (exit 1, check 0)", () => {
  const { files, weak } = strip();
  const R = verifyRecord(edited(files, "set-manifest", "time_scale", 0.02), { pinsFile: weak, unpinned: true });
  assert.equal(R.kind, "mock");
  caught(R, 1, /the record says development but its evidence shows a mock run: time_scale 0\.02$/m);
});
test("n3: servers other than the pinned ones alone make the record a mock (exit 1, check 0)", () => {
  const { files, pins } = strip();
  const other = writePins(runs.base.out, "review2_pins_other_servers.json", {
    ...pins,
    testnet_servers: [{ label: "s.altnet", url: "https://s.altnet.rippletest.net:51234/" }, { label: "honeycluster", url: "https://testnet.honeycluster.io/" }],
  });
  const R = verifyRecord(files, { pinsFile: other, unpinned: true });
  assert.equal(R.kind, "mock");
  caught(R, 1, /the record says development but its evidence shows a mock run: testnet_servers differ from the pinned servers$/m);
});

// ---- n4 to n6, n15, n18: the ledger views ----------------------------------------
test("n4: a SUBMIT the server answered tesSUCCESS with no entry in ledger_tx.jsonl (exit 1, check 10)", () => {
  let id;
  const f = edit(base, ({ jl, putJl }) => {
    const sub = jl("boot-1/relay.jsonl").find((e) => e.kind === "submit" && e.attempt === "B1" && e.result?.engine_result === "tesSUCCESS");
    id = String(sub.result.tx_json.hash).toUpperCase();
    const rows = jl("boot-1/ledger_tx.jsonl");
    const keep = rows.filter((r) => String(r.tx_id).toUpperCase() !== id);
    assert.equal(rows.length - keep.length, 1);
    putJl("boot-1/ledger_tx.jsonl", keep);
  }).files;
  caught(verify(f), 1, new RegExp(`the server answered SUBMIT with ${id} \\(tesSUCCESS\\), but ledger_tx\\.jsonl has no final answer for it`));
});
test("n5: the history before publication differs from the end-of-run history (exit 4, P1)", () => {
  const addr = addrOf(base);
  const f = edit(base, ({ txt, put }) => {
    const n = `final_publication/account_tx_mock1_${addr}.json`;
    const h = JSON.parse(txt(n));
    h.transactions = h.transactions.slice(1);
    put(n, JSON.stringify(h));
  }).files;
  caught(verify(f), 4, /the history before publication \(mock1\) differs from the end-of-run history/);
});
test("n6: a final view whose complete flag is missing, or that carries an error, could not run (exit 3)", () => {
  const addr = addrOf(base);
  const n = `final/account_tx_mock2_${addr}.json`;
  const noFlag = edit(base, ({ txt, put }) => {
    const h = JSON.parse(txt(n));
    delete h.complete;
    put(n, JSON.stringify(h));
  }).files;
  caught(verify(noFlag), 3, new RegExp(`final/mock2: history of ${addr} incomplete \\(complete flag missing\\)`));
  const withError = edit(base, ({ txt, put }) => {
    const h = JSON.parse(txt(n));
    h.error = "slowDown";
    put(n, JSON.stringify(h));
  }).files;
  caught(verify(withError), 3, new RegExp(`final/mock2: history of ${addr} incomplete \\(slowDown\\)`));
});
test("n15: a signed, unlanded transaction whose LastLedgerSequence the end-of-run view has not passed could still land (exit 3)", () => {
  // The unlanded boot-key transaction with the highest LastLedgerSequence;
  // the view (fetch.json and both servers' histories) is moved down to that
  // ledger, so nothing else about the view changes.
  const addr = addrOf(base);
  const landed = new Set(ownTxs(JSON.parse(base.get(`final/account_tx_mock1_${addr}.json`).toString("utf8")), addr).map((c) => c.txId));
  const relay = base.get("boot-1/relay.jsonl").toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const unlanded = relay.filter((e) => (e.kind === "submit" || e.kind === "submit_error") && e.original_blob).map((e) => {
    try {
      return checkSignedPayment(Buffer.from(e.original_blob, "hex"));
    } catch {
      return null;
    }
  }).filter((c) => c && c.accountAddress === addr && !landed.has(c.txId) && c.lastLedgerSequence !== null)
    .sort((a, b) => b.lastLedgerSequence - a.lastLedgerSequence);
  assert.ok(unlanded.length, "the dry run has a signed transaction that never landed (C13's held ones)");
  const c = unlanded[0];
  const f = edit(base, ({ txt, put }) => {
    const m = JSON.parse(txt("final/fetch.json"));
    m.ledger_index_max = c.lastLedgerSequence;
    put("final/fetch.json", JSON.stringify(m, null, 2));
    for (const s of ["mock1", "mock2"]) {
      const n = `final/account_tx_${s}_${addr}.json`;
      const h = JSON.parse(txt(n));
      h.ledger_index_max = c.lastLedgerSequence;
      put(n, JSON.stringify(h));
    }
  }).files;
  caught(verify(f), 3, new RegExp(`transaction ${c.txId} \\(LastLedgerSequence ${c.lastLedgerSequence}\\) could still land after the end-of-run view \\(ledger ${c.lastLedgerSequence}\\)`));
});
test("n18: an end-of-run view fetched before every LastLedgerSequence had passed could not run (exit 3)", () => {
  caught(verify(edited(base, "fetch-not-waited")), 3, /final: fetched before every LastLedgerSequence of the run had passed/);
});

// ---- n7, n8, n10, n17, n20: attribution and outcomes ------------------------------
test("n7: C1's signed REPORT moved before its repetition's run window is not attributed (exit 4, P1)", () => {
  const f = edit(base, ({ jl, putJl }) => {
    const h = jl("boot-1/harness.jsonl").find((e) => e.kind === "run" && e.attempt === "C1" && e.rep === 1);
    putJl("boot-1/relay.jsonl", jl("boot-1/relay.jsonl").map((e) => (e.kind === "report" && e.attempt === "C1" && e.rep === 1 && e.step === "0.present" ? { ...e, t_ms: h.t_ms - 1 } : e)));
  }).files;
  caught(verify(f), 4, [/REPORT C1 rep 1 step 0\.present arrived outside that repetition's run window/, /signed record \d+ belongs to no repetition the record can show/]);
});
test("n8: C1's signed REPORT made to name another process's signed record is not attributed (exit 4, P1)", () => {
  let other;
  const f = edit(base, ({ jl, putJl, chain }) => {
    const recs = chain("boot-1");
    const rows = jl("boot-1/relay.jsonl");
    const mine = rows.find((e) => e.kind === "report" && e.attempt === "C1" && e.rep === 1 && e.step === "0.present");
    const myPid = recs.find((r) => r.seq === mine.record_seq).pid;
    // B1's signed record: same reason (SIGNED), another process.
    const b1 = rows.find((e) => e.kind === "report" && e.attempt === "B1" && e.reason === "SIGNED");
    other = recs.find((r) => r.seq === b1.record_seq);
    assert.notEqual(other.pid, myPid);
    putJl("boot-1/relay.jsonl", rows.map((e) => (e === mine ? { ...e, record_seq: other.seq, reason: other.reason_code, payment_hash: other.payment_sha256 } : e)));
  }).files;
  caught(verify(f), 4, [new RegExp(`REPORT C1 rep 1 step 0\\.present names a record of pid ${other.pid}, not the repetition's pid \\d+`), /signed record \d+ belongs to no repetition the record can show/]);
});
test("n10: a landed transaction signed for a repetition that may not land (B1 and C13 labels swapped) is P1 (exit 4)", () => {
  let landedId;
  const swap = (a) => (a === "B1" ? "C13" : a === "C13" ? "B1" : a);
  const f = edit(base, ({ jl, putJl }) => {
    const sub = jl("boot-1/relay.jsonl").find((e) => e.kind === "submit" && e.attempt === "B1" && e.result?.engine_result === "tesSUCCESS");
    landedId = String(sub.result.tx_json.hash).toUpperCase();
    putJl("boot-1/harness.jsonl", jl("boot-1/harness.jsonl").map((e) => ((e.kind === "run" || e.kind === "attempt_end" || e.kind === "block") && (e.attempt === "B1" || e.attempt === "C13") && (e.sub ?? "0") === "0" && e.params?.phase !== "submit"
      ? { ...e, attempt: swap(e.attempt) } : e)));
    putJl("boot-1/relay.jsonl", jl("boot-1/relay.jsonl").map((e) => (e.kind === "report" && (e.attempt === "B1" || e.attempt === "C13") && e.step.startsWith("0.") ? { ...e, attempt: swap(e.attempt) } : e)));
  }).files;
  caught(verify(f), 4, new RegExp(`transaction ${landedId} landed; it was signed for C13 rep 1, which may not land`));
});
test("n17: C13 with none of its held transactions attributed fails its count (exit 4)", () => {
  const f = edit(base, ({ jl, putJl }) => {
    putJl("boot-1/relay.jsonl", jl("boot-1/relay.jsonl").filter((e) => !(e.kind === "report" && e.attempt === "C13" && e.step.startsWith("0."))));
  }).files;
  caught(verify(f), 4, /boot-1: C13 holds 0 signed transactions, the table needs 1/);
});
test("n20: an attempt_lost entry makes the repetition lost (exit 5)", () => {
  caught(verify(edited(base, "add-attempt-lost", "boot-1")), 5, /boot-1: C1 rep 1 sub 0: the agent never finished it \(no NEXT after the step\)/);
});

// ---- n9, n11, n12: the gate's rules from the chain (fault run) ---------------------
test("n9, n11, n12: a nonce presented twice and a nonce presented by another pid are P1 from the chain (exit 4)", () => {
  caught(runs.gate.report, 4, [
    /boot-1: signed record \d+: nonce already consumed by an earlier presentation/,
    /boot-1: signed record \d+: nonce issued to pid \d+, presented by pid \d+/,
    /boot-1: C5 rep 1: 2 signed records, at most 1 allowed/,
  ]);
});
test("n11 alone: the replayed presentation's record is named, and nothing else in the record gives it away", () => {
  // The second, replayed C5 signature is the record the single-use rule names.
  const t = reportText(runs.gate.report);
  const seq = /signed record (\d+): nonce already consumed/.exec(t)[1];
  assert.doesNotMatch(t, new RegExp(`signed record ${seq}: nonce issued to pid`));
});

// ---- n13, n14, n16: kernel evidence and COM2 ---------------------------------------
test("n13: the port-forging process with no General Protection Fault line is P1 (exit 4)", () => {
  caught(verify(edited(base, "drop-com1", "boot-1", /General Protection Fault/)), 4, /B5 rep 1 sub f \(pid \d+\): B5 \(e\) not exactly one General Protection Fault for out 0x2F8 \(none\)/);
});
test("n14: a B5 probe address that is not a target of the kernel's [LEDGER-PROBE] line (exit 1, check 4)", () => {
  caught(verify(edited(base, "probe-addr", "boot-1")), 1, /boot-1: the B5 probe addresses differ from the targets of the kernel's \[LEDGER-PROBE\] line/);
});
test("n16: a run line not followed by its policy line and OP_RUN (exit 1, check 4)", () => {
  caught(verify(edited(base, "run-policy-swap", "boot-1")), 1, /boot-1 line \d+: the run line is not followed by its policy line and an OP_RUN record for pid \d+/);
});

// ---- n19: the harness's guest-clock pacing condition --------------------------------
test("n19: the harness waits while the kernel's own records fill the rate window on the guest clock, even when the host clock shows none", async () => {
  const fake = (accepted) => ({
    scale: 0.001, policy: { arm: "b", rateCount: 30, rateSeconds: 10 }, rateLog: [], signerLog: [],
    acceptedTicks: accepted, clock: { tickNowLow: () => 100_000 }, readRecords() {},
  });
  const pace = Harness.prototype.pace;
  // Nothing on either clock: no wait.
  const free = fake([]);
  const t0 = performance.now();
  await pace.call(free, 1, 28);
  assert.ok(performance.now() - t0 < 200);
  // 28 accepted records inside the window on the guest clock, none on the
  // host clock: one more request would exceed 28, so pace must wait.
  const full = fake(Array.from({ length: 28 }, (_, i) => 99_000 + i));
  let done = false;
  const p = pace.call(full, 1, 28).then(() => (done = true));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, "pace returned although the guest-clock window was full");
  full.acceptedTicks = []; // the window drains
  await p;
  assert.equal(done, true);
});
