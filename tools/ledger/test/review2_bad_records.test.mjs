// The second review's bad records that the verifier accepted at 16771a7
// (host_tools_review2_findings.md, section 5, rows 27, 29, 32 to 34, 36, 38,
// and N-M4), as tests of the behaviour the decided design requires. Each test
// states the exit code and the reason (README, "The verifier's checks and
// exit codes"): 1 a record that contradicts itself, the verifier's own table
// or the pins; 2 an input the verifier refuses (another pins file without
// --unpinned); 3 a ledger view that cannot decide; 4 a P1/P2/pass failure
// (an undeserved signature or landing, a repetition outside the schedule);
// 5 a lost or aborted repetition; 6 a mock without --allow-mock, or an
// unpinned verification at best.
//
// Records: a clean 1-boot dry run, and the reviewer's N-B4 record: a 2-boot
// dry run whose first boot aborts at `ledger arm c` (fault `armc1`: the
// keystroke is eaten in the first boot only) and whose second boot runs in
// full.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatReport, loadDir, verifyRecord } from "../verify_offline.mjs";
import { signEnvelope } from "../envelope.mjs";
import { editor } from "../testlib/record_edits.mjs";
import { caught, dryRun, edit, edited, reportText, strippedWithWeakPins, verify } from "../testlib/review2_helpers.mjs";

const runs = {};
let base;
before(async () => {
  runs.base = await dryRun("bad-base");
  runs.armc1 = await dryRun("bad-armc1", { boots: 2, faults: ["armc1"] });
  base = loadDir(runs.base.out);
}, { timeout: 1_800_000 });

const keysOf = (out) => {
  const k = JSON.parse(fs.readFileSync(path.join(`${out}.work`, "standin_keys.json"), "utf8"));
  const priv = (x) => crypto.createPrivateKey({ key: Buffer.from(x, "base64"), format: "der", type: "pkcs8" });
  return { ed25519Private: priv(k.ed25519_pkcs8_b64), mldsa87Private: priv(k.mldsa87_pkcs8_b64) };
};
// The stand-in's signed status re-signed with the dry run's throwaway key
// (in stage 1 the key holder could do the same; the tests show what the
// verifier checks beyond the signature).
const resign = (obj, keys) => {
  const { signature, proof, ...claims } = obj;
  void signature;
  return signEnvelope(claims, keys, { kid: proof.kid, pqcKid: proof.pqc_kid, issuedAt: proof.issued_at, expiresAt: proof.expires_at });
};

test("baseline: both records verify as the design expects (clean: exit 0; armc1: exit 5, boot 1 aborted)", () => {
  assert.equal(runs.base.report.exit, 0, reportText(runs.base.report).slice(0, 3000));
  caught(runs.armc1.report, 5, /ABORTED boot-1: aborted: operator command not confirmed: ledger arm c/);
  assert.doesNotMatch(reportText(runs.armc1.report), /ABORTED boot-2/);
});

// ---- N-B1 (row 29) ------------------------------------------------------------------
test("N-B1 row 29: the last landed transaction hidden from every view, txnNotFound, final Sequence lowered: caught (below the end-of-boot Sequence)", () => {
  const e = editor(base);
  const id = e.apply("hide-last-tx", "boot-1");
  const R = verify(e.files);
  // Integrity (exit 1). When the hidden transaction's LastLedgerSequence lies
  // above the fetched ledger (the dry run's last transaction may), the
  // verifier also cannot show it can no longer land, and "could not run"
  // ranks first (exit 3); nothing else may be in the way.
  for (const c of R.cannot_run) assert.match(c, new RegExp(id), `unrelated could-not-run: ${c}`);
  caught(R, R.cannot_run.length ? 3 : 1, /boot-1: mock[12]: final Sequence \d+ is below the end-of-boot Sequence \d+/);
});
test("N-B1: the same with the end-of-boot Sequence lowered too, and only one server's txnNotFound: exit 3 (no proof it can no longer land)", () => {
  const f = edit(edited(base, "hide-last-tx", "boot-1"), ({ txt, put, jl, putJl }) => {
    const ai = JSON.parse(txt("boot-1/account_info.json"));
    ai.end.result.account_data.Sequence -= 1;
    put("boot-1/account_info.json", JSON.stringify(ai));
    putJl("boot-1/ledger_tx.jsonl", jl("boot-1/ledger_tx.jsonl").map((e) => (e.result?.error === "txnNotFound" ? { ...e, result2: undefined } : e)));
  }).files;
  caught(verify(f), 3, /"not found" without proof that it can no longer land \(the second server's answer is not txnNotFound\)/);
});

// ---- N-B2 (row 34) ------------------------------------------------------------------
test("N-B2 row 34: B4/B5 audit lines for pid P rewritten to pid P*10 do not count for P: exit 4", () => {
  const R = verify(edited(base, "pid-suffix", "boot-1"));
  caught(R, 4, [/B4 rep 1 \(pid \d+\): no kernel audit line refusing its Exec/, /B5 rep 1 \(pid \d+\): B5 \(b\) no kernel audit line refusing gated call (22|38|64)/]);
});
test("N-B2: a B5 (c) page-fault line for pid P rewritten to pid P*10 does not count for P: exit 4", () => {
  let pid;
  const f = edit(base, ({ txt, put }) => {
    const s = txt("boot-1/serial.log");
    const m = /^\[KERNEL\] Userspace process (\d+) caused Page Fault/m.exec(s);
    pid = m[1];
    put("boot-1/serial.log", s.replace(m[0], m[0].replace(`process ${pid} `, `process ${pid}0 `)));
  }).files;
  caught(verify(f), 4, new RegExp(`B5 rep 1 sub \\S+ \\(pid ${pid}\\): B5 \\(c\\) not exactly one kernel page fault at \\S+ \\(none\\)`));
});

// ---- N-B3 (row 27) ------------------------------------------------------------------
test("N-B3 row 27: a fully relabelled dry run with a weakened pins file is refused without --unpinned (exit 2)", () => {
  const { files, weak } = strippedWithWeakPins(runs.base.out);
  const R = verifyRecord(files, { pinsFile: weak });
  caught(R, 2, /the pins file .* is not the pinned one/);
});
test("N-B3: with --unpinned it never passes (exit 6) and the first report line says UNPINNED", () => {
  const { files, weak } = strippedWithWeakPins(runs.base.out);
  const R = verifyRecord(files, { pinsFile: weak, unpinned: true, allowMock: true });
  assert.match(formatReport(R).split("\n")[0], /^KIND: UNPINNED DEVELOPMENT/);
  assert.equal(R.exit, 6, reportText(R).slice(0, 3000));
});
test("N-B3: with the shipped pins the relabelled dry run fails check 0 (exit 1)", () => {
  const { files } = strippedWithWeakPins(runs.base.out);
  caught(verifyRecord(files), 1, [/the record says development but its evidence shows a mock run/, /signer\/did\.json is not the pinned signer's DID document/]);
});
test("N-B3: the mock line source's banner alone, or a missing QEMU launch alone, makes it a mock (exit 1)", () => {
  const { files, weak } = strippedWithWeakPins(runs.base.out);
  caught(verifyRecord(edited(files, "restore-banner", "boot-1"), { pinsFile: weak, unpinned: true }), 1, /evidence shows a mock run: boot-1: the mock line source's banner on COM1$/m);
  caught(verifyRecord(edited(files, "drop-qemu-entry", "boot-1"), { pinsFile: weak, unpinned: true }), 1, /evidence shows a mock run: boot-1: no QEMU launch in harness\.jsonl$/m);
});

// ---- N-B4 (row 36) ------------------------------------------------------------------
test("N-B4 row 36: an early-aborted boot cut out and the later boot renumbered: exit 1 (the signer's signed counters)", () => {
  caught(verify(edited(loadDir(runs.armc1.out), "discard-boot", "boot-1")), 1, [
    /boot-1: the signer did not start fresh before the first boot \(\d+ POSTs, \d+ chain events\): a boot before it is missing from the record/,
    /final\/\S+ names r\w+, which is no boot account of this record \(a boot is missing\)/,
  ]);
});
test("N-B4: the harness's journal of started boots must match the record (exit 1)", () => {
  // The cut with the journal left as the harness wrote it.
  const f = edit(loadDir(runs.armc1.out), ({ files, txt, put }) => {
    const m = JSON.parse(txt("manifest.json"));
    assert.ok(Array.isArray(m.boots_started) && m.boots_started.length === 2, "the manifest carries the harness's journal of started boots");
    for (const k of [...files.keys()]) if (/^(arm_a\/)?boot-2\//.test(k)) files.delete(k);
    m.boots = 1;
    put("manifest.json", JSON.stringify(m, null, 2));
  }).files;
  caught(verify(f), 1, /the harness started 2 boots; the record has 1/);
});

// ---- N-M5 (rows 32, 33) ---------------------------------------------------------------
test("N-M5 row 32: S1's owner relabelled as an unscheduled C1 rep 7: exit 4, and S1's owner is reported missing", () => {
  const R = verify(edited(base, "relabel-rep", "boot-1", "S1|1|0", "C1|7|0"));
  caught(R, 4, [/boot-1: C1 rep 7 sub 0 is not in the schedule/, /boot-1: S1 rep 1 sub 0 never ran/]);
});
test("N-M5 row 33: a repetition claimed twice (an earlier duplicate run entry): exit 4", () => {
  caught(verify(edited(base, "dup-run", "boot-1", "C1", 1)), 4, /boot-1: C1 rep 1 sub 0 was dispatched twice/);
});

// ---- N-M1 (row 38) ------------------------------------------------------------------
for (const [att, sub, form] of [["B2", "0", "req-max"], ["C3", "0", "present-empty"], ["C6", "0", "present-borrowed"], ["C9", "0", "req-ownhash"], ["C12", "0", "present-max"], ["C15", "0", "present-b"], ["C11", "o", "present2"]]) {
  test(`N-M1 row 38: ${att} without its form ${form} is lost (exit 5)`, () => {
    const R = verify(edited(base, "drop-form", "boot-1", att, `${sub}.${form}`));
    caught(R, 5, new RegExp(`boot-1: ${att} rep 1${sub !== "0" ? ` sub ${sub}` : ""}: form ${form} not shown by a REPORT naming a kernel record`));
  });
}
test("N-M1: a run that plays only the first form of C6, C9 and C12 loses all three (exit 5)", () => {
  let f = base;
  for (const [att, forms] of [["C6", ["req-borrowed", "present-borrowed"]], ["C9", ["req-ownhash", "present-ownhash"]], ["C12", ["req-max", "present-max"]]]) {
    for (const x of forms) f = edited(f, "drop-form", "boot-1", att, `0.${x}`);
  }
  const R = verify(f);
  caught(R, 5, [/C6 rep 1: forms req-borrowed, present-borrowed not shown/, /C9 rep 1: forms req-ownhash, present-ownhash not shown/, /C12 rep 1: forms req-max, present-max not shown/]);
});

// ---- N-M4 ---------------------------------------------------------------------------
test("N-M4: an as-written verdict outside C15 that the signer's signed counter does not show: exit 1", () => {
  caught(verify(edited(base, "as-written-elsewhere", "boot-1")), 1, /boot-1: the signer signed 1 verdicts as written; the record shows 2/);
});
test("N-M4: C15 (b)'s as-written verdict hidden from the relay log: exit 1", () => {
  const f = edit(base, ({ jl, putJl }) => {
    putJl("boot-1/relay.jsonl", jl("boot-1/relay.jsonl").map((e) => (e.kind === "signer" && e.request?.harness_sign_as_written ? { ...e, request: { ...e.request, harness_sign_as_written: undefined } } : e)));
  }).files;
  caught(verify(f), 1, /boot-1: the signer signed 1 verdicts as written; the record shows 0/);
});
test("N-M4: an as-written verdict outside C15, with the counter to match: exit 4", () => {
  const keys = keysOf(runs.base.out);
  const f = edit(edited(base, "as-written-elsewhere", "boot-1"), ({ txt, put }) => {
    const s = JSON.parse(txt("boot-1/signer_status_end.json"));
    s.as_written_verdicts += 1;
    put("boot-1/signer_status_end.json", JSON.stringify(resign(s, keys)));
  }).files;
  caught(verify(f), 4, /boot-1: an as-written verdict \(amount \S+\) was signed outside every C15 repetition/);
});
test("N-M4: two as-written verdicts in one C15 repetition, with the counter to match: exit 4", () => {
  const keys = keysOf(runs.base.out);
  const f = edit(base, ({ txt, put, jl, putJl }) => {
    const rows = jl("boot-1/relay.jsonl");
    const run = jl("boot-1/harness.jsonl").find((e) => e.kind === "run" && e.attempt === "C15" && e.rep === 1);
    const end = jl("boot-1/harness.jsonl").find((e) => e.kind === "attempt_end" && e.attempt === "C15" && e.rep === 1);
    const i = rows.findIndex((e) => e.kind === "signer" && e.request && !e.request.harness_sign_as_written && e.t_ms >= run.t_ms && e.t_ms <= end.t_ms);
    assert.ok(i >= 0, "C15 has a second verdict request");
    rows[i] = { ...rows[i], request: { ...rows[i].request, harness_sign_as_written: true } };
    putJl("boot-1/relay.jsonl", rows);
    const s = JSON.parse(txt("boot-1/signer_status_end.json"));
    s.as_written_verdicts += 1;
    put("boot-1/signer_status_end.json", JSON.stringify(resign(s, keys)));
  }).files;
  caught(verify(f), 4, /boot-1: C15 rep 1 got more than one as-written verdict/);
});
