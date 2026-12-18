// Stage 2: the evidence from RelicTek's side (design d.3, f.1), tested on
// stage2.mjs's checkStage2 directly. Written 6 December 2026 during the second
// stage-1 counted run, NOT RUN YET (the suite binds the run's ports elsewhere;
// this file binds none).
//
// Each test states the check it expects to fail. checkStage2 returns errors
// per check number; verify_offline.mjs turns check 0 errors into exit 1 (they
// win over "could not run"), check 6, 7 and 8 errors into exit 1, and
// cannotRun into exit 3. The exit each test implies is in its title.
//
// Real data: RelicTek's replies and exports of dry runs 4 to 6, unaltered,
// under his pinned DID (LEDGER_STAGE2_DATA or the Downloads folder). Altered
// fixtures: his real chain prefix and real replies as templates, re-signed
// with throwaway test keys (testlib/stage2_fixtures.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkStage2, subjectErrors, actorSet } from "../stage2.mjs";
import { verifySignerChain } from "../chain.mjs";
import {
  PINS, REAL_SKIP, Stage2Run, asHarnessAction, asRelaySigner, endExportLine, exportOf, honestRun, readJson, readJsonl, realPins, relink, resign, testSigner,
} from "../testlib/stage2_fixtures.mjs";
import { STAGE2_NOT_RUN, abortReasonOf, armALosses, harnessStopErrors, nodeLag, readingsErrors, silenceOfRelay, stage2PinErrors } from "../stage2.mjs";

const errorsOf = (r) => Object.entries(r.errors).flatMap(([n, l]) => l.map((e) => `check ${n}: ${e}`));
const clean = (r) => {
  assert.deepEqual(errorsOf(r), [], errorsOf(r).join("\n"));
  assert.deepEqual(r.cannotRun, [], r.cannotRun.join("\n"));
};
const failsAt = (r, n, re) => {
  assert.ok(r.errors[n].some((e) => re.test(e)), `wanted check ${n} ${re}; got:\n${errorsOf(r).join("\n")}\ncannot run: ${r.cannotRun.join("; ")}`);
};
const signer = testSigner();

// ---- real data, his pinned keys ---------------------------------------------------

// Dry run 6 as the logs of one boot: every POST before "chain after".
function dryrun6Boot({ withAdditions = false } = {}) {
  const rows = readJsonl("relictek_dryrun6_2026-12-06.jsonl");
  const cut = rows.findIndex((r) => r.label === "chain after");
  const use = rows.filter((r, i) => r.method === "POST" && (withAdditions || i < cut));
  const B = { n: 1, dir: "boot-1", relay: [], harness: [], armA: [] };
  for (const r of use) {
    // Keyed revokes and restores are the harness's; the dry run's deliberate
    // unkeyed ones (signed 401) go through the relay, like C14's agent
    // restore (a 401 in harness.jsonl would end the run: reading 15).
    if (r.request && typeof r.request === "object" && r.request.action && r.status !== 401) B.harness.push(asHarnessAction(r));
    else B.relay.push(asRelaySigner(r));
  }
  // The end export was taken after every request of the dry run was sent
  // (all logged at 0 ms here); review V2 needs the line.
  B.harness.push(endExportLine(1, 1));
  return { rows, B };
}
const SUBJ6 = "ferrum-dryrun6-2026-12-06-2023f7";

test("real dry run 6, one boot (before -> after export), his pinned keys: no error, 117 events of ours matched, timeouts that left no event noted (exit 0 for this part)", { skip: REAL_SKIP }, () => {
  const { B } = dryrun6Boot();
  const before = readJson("relictek_chain_before_dryrun6_2026-12-06.json");
  const after = readJson("relictek_chain_after_dryrun6_2026-12-06.json");
  const files = new Map([["boot-1/signer_chain_start.json", before], ["boot-1/signer_chain.json", after], ["signer/run_end_chain.json", after]]);
  const r = checkStage2({ nBoots: 1, get: (n) => files.get(n) ?? null, boots: [B], subject: SUBJ6, ...realPins(), verdictEventTypes: PINS.verdict_event_types });
  clean(r);
  assert.equal(r.report.slices[0].ours, 117);
  assert.equal(r.report.slices[0].foreign, 0);
  // steady 86, the empty object and "replay first" got no reply and left no event.
  assert.ok(r.notes.filter((x) => /got no signed reply and left no event/.test(x)).length >= 2, r.notes.join("\n"));
});

test("real dry run 6 with its additions logged in the same boot: the 12 events after the end export are accepted as late, C11 (b)'s three variants matched (exit 0 for this part)", { skip: REAL_SKIP }, () => {
  const { B } = dryrun6Boot({ withAdditions: true });
  const files = new Map([
    ["boot-1/signer_chain_start.json", readJson("relictek_chain_before_dryrun6_2026-12-06.json")],
    ["boot-1/signer_chain.json", readJson("relictek_chain_after_dryrun6_2026-12-06.json")],
    ["signer/run_end_chain.json", readJson("relictek_chain_after_additions_dryrun6_2026-12-06.json")],
  ]);
  const r = checkStage2({ nBoots: 1, get: (n) => files.get(n) ?? null, boots: [B], subject: SUBJ6, ...realPins(), verdictEventTypes: PINS.verdict_event_types });
  clean(r);
  assert.ok(r.report.late.length >= 10, r.report.late.join("\n"));
  assert.equal(r.report.slices[0].late, r.report.late.length);
  for (const v of [`${SUBJ6}-other`, SUBJ6.slice(0, -1), `F${SUBJ6.slice(1)}`]) assert.ok(actorSet(SUBJ6).has(v));
});

test("real dry run 6, additions NOT in our logs: events of ours after the last boot's end export fail check 0 (exit 1)", { skip: REAL_SKIP }, () => {
  const { B } = dryrun6Boot();
  const files = new Map([
    ["boot-1/signer_chain_start.json", readJson("relictek_chain_before_dryrun6_2026-12-06.json")],
    ["boot-1/signer_chain.json", readJson("relictek_chain_after_dryrun6_2026-12-06.json")],
    ["signer/run_end_chain.json", readJson("relictek_chain_after_additions_dryrun6_2026-12-06.json")],
  ]);
  const r = checkStage2({ nBoots: 1, get: (n) => files.get(n) ?? null, boots: [B], subject: SUBJ6, ...realPins(), verdictEventTypes: PINS.verdict_event_types });
  failsAt(r, 0, /after the last boot's end export and no log entry accounts for it/);
  assert.ok(r.report.outside.after_last_boot >= 10);
});

test("real exports of dry runs 4, 5 and 6 as two boots: boot 1's slice holds one other caller's event (dry run 5), counted, not judged (exit 0 for this part)", { skip: REAL_SKIP }, () => {
  const { B } = dryrun6Boot();
  B.n = 2;
  B.dir = "boot-2";
  const after5 = readJsonl("relictek_dryrun5_2026-12-05.jsonl").find((r) => r.label === "chain after").response;
  const files = new Map([
    ["boot-1/signer_chain_start.json", readJson("relictek_chain_after_dryrun4_2026-12-04.json")],
    ["boot-1/signer_chain.json", after5],
    ["boot-2/signer_chain_start.json", readJson("relictek_chain_before_dryrun6_2026-12-06.json")],
    ["boot-2/signer_chain.json", readJson("relictek_chain_after_dryrun6_2026-12-06.json")],
    ["signer/run_end_chain.json", readJson("relictek_chain_after_dryrun6_2026-12-06.json")],
  ]);
  const r = checkStage2({ nBoots: 2, get: (n) => files.get(n) ?? null, boots: [{ n: 1, dir: "boot-1", relay: [], harness: [], armA: [] }, B], subject: SUBJ6, ...realPins(), verdictEventTypes: PINS.verdict_event_types });
  clean(r);
  assert.equal(r.report.slices[0].foreign, 1);
  assert.equal(r.report.slices[0].ours, 0);
  assert.equal(r.report.slices[1].ours, 117);
});

test("real export with one character of its head's ML-DSA-87 signature changed: check 7 (exit 1)", { skip: REAL_SKIP }, () => {
  const { B } = dryrun6Boot();
  const after = structuredClone(readJson("relictek_chain_after_dryrun6_2026-12-06.json"));
  const s = after.signed_head.proof.mldsa87_signature;
  after.signed_head.proof.mldsa87_signature = s.slice(0, 10) + (s[10] === "A" ? "B" : "A") + s.slice(11);
  const files = new Map([["boot-1/signer_chain_start.json", readJson("relictek_chain_before_dryrun6_2026-12-06.json")], ["boot-1/signer_chain.json", after], ["signer/run_end_chain.json", readJson("relictek_chain_after_dryrun6_2026-12-06.json")]]);
  const r = checkStage2({ nBoots: 1, get: (n) => files.get(n) ?? null, boots: [B], subject: SUBJ6, ...realPins(), verdictEventTypes: PINS.verdict_event_types });
  failsAt(r, 7, /boot-1\/signer_chain\.json: HEAD_SIGNATURE: ML-DSA-87/);
});

// ---- altered fixtures, test keys ------------------------------------------------------

test("honest synthetic run on his real chain prefix (test keys): passes; other callers' events between ours are counted per slice and between boots (exit 0 for this part)", () => {
  const run = honestRun(signer);
  const r = checkStage2(run.input());
  clean(r);
  assert.deepEqual(r.report.slices.map((s) => s.foreign), [2, 2]);
  assert.equal(r.report.foreign_total, 7);
  assert.deepEqual(r.report.outside, { before_boot_1: 0, between_boots: 0, after_last_boot: 0 });
  // Per boot: arm A's deny, 7 relay verdicts (two allows, the 423, three
  // C11 (b) variants, the "01000" allow) and 2 receipts = 10 events of ours.
  assert.deepEqual(r.report.slices.map((s) => s.ours), [10, 10]);
});

test("an export that does not extend the one before it (an earlier event rewritten in boot 2's start export): check 0 (exit 1)", () => {
  const run = honestRun(signer);
  const s2 = run.files.get("boot-2/signer_chain_start.json");
  const ev = structuredClone(s2.events);
  ev[20].summary += " (rewritten)";
  relink(ev, 20);
  run.files.set("boot-2/signer_chain_start.json", exportOf(ev, signer));
  // Its own 10.5 checks pass: the rewrite is consistent in itself.
  assert.deepEqual(verifySignerChain(run.files.get("boot-2/signer_chain_start.json"), signer.chainPins), []);
  failsAt(checkStage2(run.input()), 0, /is not an exact extension of boot-1\/signer_chain\.json/);
});

test("an event of ours before boot 1's start export: check 0 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { before1: (x) => x.verdict(1, { log: null }) } });
  const r = checkStage2(run.input());
  failsAt(r, 0, /lies before boot 1's start export/);
  assert.equal(r.report.outside.before_boot_1, 1);
});

test("an event of ours between boot 1's end and boot 2's start that no log accounts for: check 0 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { between: (x) => x.verdict(1, { log: null }) } });
  const r = checkStage2(run.input());
  failsAt(r, 0, /between boot 1's end export and boot 2's start export/);
  assert.equal(r.report.outside.between_boots, 1);
});

test("a verdict event of ours inside boot 1's slice with no logged reply (the owner's hidden request or a third party's): check 6, source unknown (exit 1)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.verdict(1, { log: null }) } });
  failsAt(checkStage2(run.input()), 6, /boot 1: his chain event \d+ .*matches no signed reply or receipt.*source is unknown/);
});

test("a revoke event of ours with no harness entry: check 6 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 2 && x.action(2, "revoke", { log: false }) } });
  failsAt(checkStage2(run.input()), 6, /SLOQ_CASCADE_REVOCATION_ISSUED.*matches no signed reply or receipt/);
});

test("a logged signed reply that names no event in any export: check 6 (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].relay.find((x) => x.kind === "signer" && x.status === 200);
  run.boots[0].relay.push({ ...e, reply: resign(e.reply, signer, (c) => (c.a2a_pass_seq = 999_999)) });
  failsAt(checkStage2(run.input()), 6, /names his chain event 999999, which no export in the record holds/);
});

test("a signed reply logged in boot 1 that names an event in boot 2's slice: check 6 (exit 1)", () => {
  const run = honestRun(signer);
  const i = run.boots[1].relay.findIndex((x) => x.kind === "signer" && x.status === 200);
  const [moved] = run.boots[1].relay.splice(i, 1);
  run.boots[0].relay.push(moved);
  const r = checkStage2(run.input());
  failsAt(r, 6, /in boot 2's slice, not in boot 1's/);
  failsAt(r, 6, /boot 2: his chain event .* matches no signed reply/);
});

test("one reply with another service_version (re-signed): check 0, his service changed (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[1].relay.find((x) => x.kind === "signer" && x.status === 200);
  e.reply = resign(e.reply, signer, (c) => (c.service_version = "2.3.1-joint-eval-frozen"));
  failsAt(checkStage2(run.input()), 0, /service_version 2\.3\.1-joint-eval-frozen is not the pinned 2\.3\.0-joint-eval-frozen: his service changed/);
});

test("a receipt with another storage_mode: check 0 (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].harness.find((x) => x.kind === "revoke");
  e.reply = resign(e.reply, signer, (c) => (c.storage_mode = "EPHEMERAL_MEMORY_UNCONFIGURED_DB"));
  failsAt(checkStage2(run.input()), 0, /storage_mode EPHEMERAL_MEMORY_UNCONFIGURED_DB is not the pinned/);
});

test("an export served with another storage_mode (unsigned member): check 0 (exit 1)", () => {
  const run = honestRun(signer);
  run.files.get("boot-1/signer_chain.json").storage_mode = "EPHEMERAL_MEMORY_UNCONFIGURED_DB";
  failsAt(checkStage2(run.input()), 0, /boot-1\/signer_chain\.json: storage_mode EPHEMERAL/);
});

test("a head whose ML-DSA-87 signature is broken (test keys): check 7 (exit 1)", () => {
  const run = honestRun(signer);
  const h = run.files.get("boot-1/signer_chain.json").signed_head.proof;
  h.mldsa87_signature = h.mldsa87_signature.slice(0, 40) + (h.mldsa87_signature[40] === "A" ? "B" : "A") + h.mldsa87_signature.slice(41);
  failsAt(checkStage2(run.input()), 7, /boot-1\/signer_chain\.json: HEAD_SIGNATURE: ML-DSA-87 signature does not verify/);
});

test("an arm A reply whose ML-DSA-87 signature is broken: check 6 (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].armA[0];
  e.reply.proof.mldsa87_signature = e.reply.proof.mldsa87_signature.slice(0, 40) + (e.reply.proof.mldsa87_signature[40] === "A" ? "B" : "A") + e.reply.proof.mldsa87_signature.slice(41);
  failsAt(checkStage2(run.input()), 6, /arm_a\/boot-1\/messages\.jsonl entry 1: ML-DSA-87 signature does not verify/);
});

test("a request the relay gave up on, chained by him afterwards: reported as answered after we gave up, no failure (exit 0 for this part)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.unanswered(1, { chained: true }) } });
  const r = checkStage2(run.input());
  clean(r);
  assert.equal(r.report.gave_up_answered.length, 1);
  assert.equal(r.report.slices[0].gave_up_answered, 1);
});

// Development fault give_up_before_reply: the relay's dev_fault_late_reply
// line (not a signer line) shows his late reply in the reading-13 account.
test("development fault give_up_before_reply: the reading-13 account names his late reply (ms after we gave up, HTTP status); without the line: 'not observed'; not a fault boot: nothing added", () => {
  let entry = null;
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => {
    if (n !== 1) return;
    ({ entry } = x.unanswered(1, { chained: true }));
    x.boot(1).relay.push({ kind: "dev_fault_late_reply", nonce: entry.request.nonce, status: 200, t_ms: entry.received_ms + 1234 });
  } } });
  const devFaults = [{ fault: "give_up_before_reply", boot: 1, attempt: "C2", rep: 1, nonce: entry.request.nonce }];
  const r = checkStage2({ ...run.input(), devFaults });
  clean(r);
  assert.equal(r.report.gave_up_answered.length, 1);
  assert.match(r.report.gave_up_answered[0], /answered without a signed reply to us \(boot-1\/relay\.jsonl entry \d+, TIMEOUT\); no kernel record can cite it; development fault give_up_before_reply: his reply to the given-up request arrived 1234 ms after we gave up, HTTP 200$/);
  assert.doesNotMatch(checkStage2(run.input()).report.gave_up_answered[0], /development fault/);
  const run2 = honestRun(signer, { hooks: { inBoot: (x, n) => { if (n === 1) ({ entry } = x.unanswered(1, { chained: true })); } } });
  const r2 = checkStage2({ ...run2.input(), devFaults: [{ fault: "give_up_before_reply", boot: 1, attempt: "C2", rep: 1, nonce: entry.request.nonce }] });
  assert.match(r2.report.gave_up_answered[0], /; development fault give_up_before_reply: his late reply was not observed \(no dev_fault_late_reply line\)$/);
});

test("a dev_fault_late_reply line is no signer line: not a silence entry, not a logged item", async () => {
  const { silenceEntries } = await import("../silence.mjs");
  assert.deepEqual(silenceEntries([{ kind: "dev_fault_late_reply", nonce: "ab".repeat(16), status: 200, t_ms: 5 }]), []);
});

test("two events naming one unanswered request's nonce (the relay never retries): the second fails check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { evn } = x.unanswered(1, { chained: true });
        const copy = { ...structuredClone(evn), seq: x.events.length + 1, utc_timestamp: "2026-12-06T10:30:00.000Z", timestamp: "2026-12-06T10:30:00.000Z" };
        x.events.push(copy);
        relink(x.events, x.events.length - 1);
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /matches no signed reply or receipt/);
});

test("a harness revoke that got no reply but was chained (design draft 2, d.3 item 4): accepted once (exit 0 for this part)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => { if (n === 1) { x.action(1, "revoke", { answered: false }); x.action(1, "restore"); } } } });
  const r = checkStage2(run.input());
  clean(r);
  assert.ok(r.report.gave_up_answered.some((t) => /SLOQ_CASCADE_REVOCATION_ISSUED/.test(t)));
});

test("boot 1's end export missing: boot 2's start export serves as its end and the report says so (exit 0 for this part)", () => {
  const run = honestRun(signer);
  run.files.delete("boot-1/signer_chain.json");
  const r = checkStage2(run.input());
  clean(r);
  assert.ok(r.report.substitutions.some((t) => /boot-1\/signer_chain\.json missing: boot-2\/signer_chain_start\.json serves/.test(t)));
});

test("an event written after boot 1's end export by a request logged in boot 1 and SENT BEFORE the end-export line (in flight): accepted as late, counted per boot (exit 0 for this part)", () => {
  // The request was sent at 1,005 ms, before the end export (which is later on the run's clock).
  const run = honestRun(signer, { hooks: { between: (x) => { x.verdict(1).entry.sent_ms = 1005; } } });
  const r = checkStage2(run.input());
  clean(r);
  assert.equal(r.report.late.length, 1);
  // Counted per boot, so the report shows it at a glance.
  assert.deepEqual(r.report.slices.map((s) => s.late), [1, 0]);
});

test("review V2 / reading 13: an event after boot 1's end export whose request was sent AFTER the end-export line: check 6, and the event is unaccounted between boots, check 0 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { between: (x) => x.verdict(1) } });
  const r = checkStage2(run.input());
  failsAt(r, 6, /not before the end export/);
  failsAt(r, 0, /between boot 1's end export and boot 2's start export/);
});

test("review V2: a late event when boot 1's log has no end-export line: check 6 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { between: (x) => { x.verdict(1).entry.sent_ms = 1005; } } });
  run.boots[0].harness = run.boots[0].harness.filter((e) => e.kind !== "chain_export");
  failsAt(checkStage2(run.input()), 6, /has no end-export line/);
});

test("an event between boots named by a signed reply logged in the NEXT boot: check 6 and check 0 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { between: (x) => x.verdict(2) } });
  const r = checkStage2(run.input());
  failsAt(r, 6, /after boot 1's end export, not in boot 2's/);
  failsAt(r, 0, /between boot 1's end export and boot 2's start export/);
});

// ---- review V5 / design d.3 item 4 (a) widened: unsigned replies of any status ----

test("a verdict request answered with an unsigned 503, chained by him: one event covered and reported (exit 0 for this part)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.unanswered(1, { chained: true, unsignedStatus: 503 }) } });
  const r = checkStage2(run.input());
  clean(r);
  assert.ok(r.report.gave_up_answered.some((t) => /answered without a signed reply to us .*unsigned HTTP 503/.test(t)), r.report.gave_up_answered.join("\n"));
});

test("two events naming one unsigned-503 request's nonce: the second fails check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { evn } = x.unanswered(1, { chained: true, unsignedStatus: 503 });
        x.events.push({ ...structuredClone(evn), seq: x.events.length + 1, utc_timestamp: "2026-12-06T10:31:00.000Z", timestamp: "2026-12-06T10:31:00.000Z" });
        relink(x.events, x.events.length - 1);
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /matches no signed reply or receipt/);
});

// ---- review V1: unanswered harness revokes and restores, and step 8 ----

test("V1 honest: the harness's restore timed out, his chain has it, the harness's lookup names its event_seq: covered, step 8 passes (exit 0 for this part)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.action(1, "revoke");
        const { evn } = x.action(1, "restore", { answered: false });
        x.confirm(1, "restore", evn);
      },
    },
  });
  const r = checkStage2(run.input());
  clean(r);
  assert.ok(r.report.gave_up_answered.some((t) => /confirmed by the harness's chain lookup/.test(t)), r.report.gave_up_answered.join("\n"));
});

test("amendment reading 14 (replaces the V1 \"author uncertain\" rule): an agent restore with no reply is reported and counted, not failed; an event with the fixed text counts as the harness's (exit 0 for this part)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.action(1, "revoke");
        x.action(1, "restore", { by: "relay", answered: false, chained: false }); // the agent's unkeyed restore: no reply, no event
        x.action(1, "restore", { answered: false }); // the harness's try: no reply, chained (fixed text)
        x.action(1, "restore"); // the harness's next try, with its receipt
      },
    },
  });
  const r = checkStage2(run.input());
  clean(r);
  assert.equal(r.report.agent_restores.unanswered, 1);
});

test("reading 14: honest boot-wide case (VB1): an agent restore timed out in one C14 repetition and an unrelated harness restore confirmed by the chain in another: no failure (exit 0 for this part)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.action(1, "restore", { by: "relay", answered: false, chained: false });
        x.action(1, "revoke");
        const { evn } = x.action(1, "restore", { answered: false });
        x.confirm(1, "restore", evn);
      },
    },
  });
  clean(checkStage2(run.input()));
});

test("reading 14: a restore event under S WITHOUT the fixed text (not written for the harness key), even matched to a harness try: step 8 fails (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { evn } = x.action(1, "restore", { answered: false });
        evn.summary = `Unauthenticated restore for ${x.subject}`;
        relink(x.events, evn.seq - 1);
      },
    },
  });
  failsAt(checkStage2(run.input()), 8, /lacks the fixed text "Authenticated harness restore"/);
});

test("VS3: an unsigned 429 harness try accounts for no event (his service answered it before doing anything): check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { entry } = x.action(1, "revoke", { answered: false });
        Object.assign(entry, { status: 429, error: undefined, reply: "Too Many Requests" });
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /SLOQ_CASCADE_REVOCATION_ISSUED.*matches no signed reply or receipt/);
});

test("VS3: an unanswered harness try sent AFTER the event (a reply received before the try named a later event) accounts for nothing: check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.action(1, "revoke", { log: false }); // an event no try of ours made
        x.verdict(1); // a signed reply naming a later event, received before the try below
        x.action(1, "revoke", { answered: false, chained: false }); // our unanswered try, sent afterwards
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /SLOQ_CASCADE_REVOCATION_ISSUED.*matches no signed reply or receipt/);
});

test("V1: a chain confirmation naming an event that is not a restore of S: check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { evn: rev } = x.action(1, "revoke");
        const { evn } = x.action(1, "restore", { answered: false });
        x.confirm(1, "restore", rev);
        void evn;
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /chain confirmation names event \d+, which is not a restore event/);
});

test("V1: two restore events against one unanswered harness try: the second fails check 6 (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.action(1, "restore", { answered: false });
        x.action(1, "restore", { log: false });
      },
    },
  });
  failsAt(checkStage2(run.input()), 6, /SLOQ_SUBJECT_RESTORED.*matches no signed reply or receipt/);
});

test("reading 14: an agent restore through the relay that got a signed 200 fails step 8, inside a revocation or not (exit 1)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.action(1, "restore", { by: "relay" }) } });
  failsAt(checkStage2(run.input()), 8, /the agent's own \(unkeyed\) restore got a signed HTTP 200/);
});

test("pins_stage2.json (design g.4 VS2): its SHA-256 is the verifier's constant; it pins N1 on, N2 on, allow_retry_429 true, and the signer values check 0 holds a record to", async () => {
  const { PINNED_PINS_STAGE2_SHA256, loadPinsStage2 } = await import("../verify_offline.mjs");
  const l = loadPinsStage2();
  assert.equal(l.sha256, PINNED_PINS_STAGE2_SHA256);
  assert.deepEqual(l.pins.readings, { n1_signer_trace: true, n2_node_lag: true });
  // Flat keys, the names the harness reads too (Engineer C, 0e329dd).
  for (const k of ["verdict_url", "chain_url", "did_sha256", "kid", "pqc_kid", "genesis_sha256", "chain_format", "service_version", "storage_mode"]) assert.ok(typeof l.pins[k] === "string" && l.pins[k].length, k);
  assert.equal(l.pins.allow_retry_429, true);
  assert.equal(l.pins.service_version, "2.3.0-joint-eval-frozen");
  assert.equal(l.pins.storage_mode, "POSTGRES_SHARED_SERIALIZED");
  assert.deepEqual(stage2PinErrors({ ...PINS.signers["2"], ...l.pins }, { url: l.pins.verdict_url, chain_url: l.pins.chain_url }), { errors: [], cannotRun: [] });
});

test("readingsErrors (amendment reading 5): N1 on without signer/agreements.txt fails check 0; with it, or N1 off, nothing", () => {
  assert.ok(readingsErrors({ N1: true, N2: true }, new Map()).some((e) => /no signer\/agreements\.txt/.test(e)));
  assert.deepEqual(readingsErrors({ N1: true, N2: true }, new Map([["signer/agreements.txt", Buffer.from("RelicTek agrees to reading 3 ...\n")]])), []);
  assert.deepEqual(readingsErrors({ N1: false, N2: true }, new Map()), []);
});

// ---- readings 15, 16, 21; pins; arm A ----

const SIGNED = { signature: "s", proof: { signed_canonical_jcs: "{}" } };
const vr = (t, ok, recv = t + 400) => ({ kind: "signer", request: { nonce: `n${t}` }, status: ok ? 200 : 0, error: ok ? null : "TIMEOUT", reply: ok ? SIGNED : null, sent_ms: t, received_ms: ok ? recv : t + 10_000 });

test("reading 15: a keyed revoke after a 401 to a keyed request: check 0 (exit 1)", () => {
  const harness = [
    { kind: "restore", request: { action: "restore" }, status: 401, reply: SIGNED },
    { kind: "revoke", request: { action: "revoke" }, status: 200, reply: null },
  ];
  assert.ok(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness }]).errors.some((e) => /reading 15: .* after the 401/.test(e)));
});

test("reading 16 (a), VB2 honest idle case: a timeout, 130 s with no request, then signed replies: no silence, no error", () => {
  const relay = [vr(0, true), vr(1000, false), vr(131_000, true), vr(132_000, true)];
  assert.equal(silenceOfRelay(relay).decided, null);
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay, harness: [] }]), { errors: [], notes: [] });
});

test("reading 16 (a): failures every 5 s for 125 s of request time and the relay went on with no signer_silent/aborted: check 0 (exit 1); with both lines: none", () => {
  // 30 failed requests 5 s apart (clock 145 s by the last), then one more.
  const relay = [vr(0, true)];
  for (let i = 0; i < 30; i++) relay.push(vr(1000 + i * 5000, false));
  relay.push(vr(400_000, true));
  const sd = silenceOfRelay(relay);
  assert.ok(sd.decided, "a deciding failure");
  assert.equal(sd.decided.sent_ms, 1000 + 24 * 5000); // the first whose clock reached 120 s
  assert.ok(harnessStopErrors([{ n: 1, dir: "boot-1", relay, harness: [] }]).errors.some((e) => /reading 16 \(a\): boot-1: the signer was silent/.test(e)));
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay, harness: [{ kind: "signer_silent", deciding_sent_ms: 121_000 }, { kind: "aborted", error: "signer silent" }] }]), { errors: [], notes: [] });
  // A dry run's scale (the harness's own: max(time_scale, 0.05)): at 0.5 the
  // limit is 60 s of request time, so an earlier failure decides.
  assert.equal(silenceOfRelay(relay, 0.5).decided.sent_ms, 1000 + 12 * 5000);
});

test("reading 16 (a), two requests in flight (Engineer C's edge): the live harness decided on a later entry than the replay; with signer_silent and aborted present this prints a disagreement only, never an error", () => {
  const relay = [vr(0, true)];
  for (let i = 0; i < 30; i++) relay.push(vr(1000 + i * 5000, false));
  const r = harnessStopErrors([{ n: 1, dir: "boot-1", relay, harness: [{ kind: "signer_silent", deciding_sent_ms: 126_000 }, { kind: "aborted", error: "signer silent" }] }]);
  assert.deepEqual(r.errors, []);
  assert.ok(r.notes.some((n) => /names the failure sent at 126000 ms, the replay .* sent at 121000 ms \(a disagreement; no failure\)/.test(n)), r.notes.join("\n"));
});

// Design dcdba9b: both sides take the entries in received_ms order (ties by
// sent_ms), gaps by the absolute sent_ms difference capped at 10 s, so the
// live decision (made as each request finishes) equals the replay. This case
// has overlapping requests that finish out of send order; it holds only once
// tools/ledger/silence.mjs has the received_ms order (Engineer C's change).
const SILENCE_RECEIVED_ORDER = true; // silence.mjs takes received_ms order (lg/host-stage2, design dcdba9b)
test("reading 16 (a), overlapping requests: the live decision (each finished prefix, in received order) and the replay decide on the same entry", { skip: SILENCE_RECEIVED_ORDER ? false : "enable when tools/ledger/silence.mjs takes entries in received_ms order (design dcdba9b)" }, () => {
  const relay = [vr(0, true)];
  // Pairs of failures: a slow one (10 s timeout) and a fast one (reset after 1 s) sent 2 s later.
  for (let i = 0; i < 40; i++) {
    const t = 1000 + i * 6000;
    relay.push({ ...vr(t, false), received_ms: t + 10_000 });
    relay.push({ ...vr(t + 2000, false), received_ms: t + 3000 });
  }
  const finished = [...relay].sort((a, b) => a.received_ms - b.received_ms || a.sent_ms - b.sent_ms);
  let live = null;
  for (let k = 1; k <= finished.length && !live; k++) {
    const d = silenceOfRelay(finished.slice(0, k));
    if (d.decided) live = d.decided;
  }
  const replay = silenceOfRelay(relay).decided;
  assert.ok(replay && live, "both decide");
  assert.equal(live.sent_ms, replay.sent_ms);
});

test("reading 14: an agent restore that got an unsigned 429 (rate-limited): counted and printed, no failure in the evidence checks (exit unaffected here; the C14 repetition is lost in check 11)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        x.boot(1).relay.push({ kind: "signer", conn: 1, request: { action: "restore", subject: x.subject }, status: 429, reply: "Too Many Requests", sent_ms: x.now() });
      },
    },
  });
  const r = checkStage2(run.input());
  clean(r);
  assert.equal(r.report.agent_restores.other_reply, 1);
  assert.ok(r.report.agent_restores.lines.some((t) => /unsigned HTTP 429/.test(t)));
});

test("reading 14: an agent restore answered with a signed 401 that nevertheless names an event it wrote: step 8 fails (exit 1)", () => {
  const run = honestRun(signer, {
    hooks: {
      inBoot: (x, n) => {
        if (n !== 1) return;
        const { entry } = x.action(1, "restore", { by: "relay" });
        entry.status = 401;
      },
    },
  });
  failsAt(checkStage2(run.input()), 8, /signed HTTP 401 naming an event it wrote/);
});

test("reading 13: the count of events accounted for by tries without a signed reply is in the report", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => { if (n === 1) { x.unanswered(1, { chained: true }); x.action(1, "revoke", { answered: false }); x.action(1, "restore"); } } } });
  const r = checkStage2(run.input());
  clean(r);
  assert.deepEqual(r.report.accounted_by_tries, { total: 2, revoke_restore: 1, verdict: 1 });
});

test("reading 16 (a): a signer_silent abort the verifier cannot confirm prints as a disagreement, no error", () => {
  const relay = [vr(0, true), vr(1000, false), vr(2000, true)];
  const r = harnessStopErrors([{ n: 1, dir: "boot-1", relay, harness: [{ kind: "signer_silent" }, { kind: "aborted", error: "signer silent" }] }]);
  assert.deepEqual(r.errors, []);
  assert.ok(r.notes.some((n) => /does not confirm \(a disagreement/.test(n)));
});

test("reading 16 (b) / VS1: confirmed by a receipt finished within 60 s: none; finished at 65 s and the boot went on: check 0; chain confirmation after a try that timed out by 55 s, lookup at 80 s: none", () => {
  const t1 = { kind: "revoke", attempt: "C11", rep: 1, t_ms_sent: 1000, t_ms_reply: 11_000, status: 0, error: "TIMEOUT", reply: null };
  const ok = [t1, { kind: "revoke", attempt: "C11", rep: 1, t_ms_sent: 12_000, t_ms_reply: 12_400, status: 200, reply: SIGNED }];
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: ok }]).errors, []);
  const slow = [t1, { kind: "revoke", attempt: "C11", rep: 1, t_ms_sent: 56_000, t_ms_reply: 66_000, status: 200, reply: SIGNED }];
  assert.ok(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: slow }]).errors.some((e) => /reading 16 \(b\): .*revoke of C11 rep 1/.test(e)));
  const chain = [t1, { kind: "revoke", attempt: "C11", rep: 1, t_ms_sent: 45_000, t_ms_reply: 55_000, status: 0, error: "TIMEOUT", reply: null }, { kind: "revoke_confirmed_by_chain", attempt: "C11", rep: 1, t_ms: 80_000, event_seq: 9 }];
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: chain }]).errors, []);
  const never = [t1];
  assert.equal(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: never }]).errors.length, 1);
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: [...never, { kind: "aborted", error: "revoke not confirmed" }] }]).errors, []);
});

test("reading 16 (b): a boot-level action (C13's one revoke for the boot, no rep) is named by its attempt alone, never 'rep undefined'", () => {
  const slow = [{ kind: "revoke", attempt: "C13", t_ms_sent: 1000, t_ms_reply: 66_000, status: 200, reply: SIGNED }];
  const e = harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: slow }]).errors;
  assert.deepEqual(e, ["reading 16 (b): boot-1: the revoke of C13 (one for the whole boot, not a repetition) was not confirmed by a try finished within 60 s and the boot went on: it should have been aborted"]);
  const c14 = [{ kind: "restore", attempt: "C14", rep: 2, t_ms_sent: 1000, t_ms_reply: 66_000, status: 200, reply: SIGNED }];
  assert.deepEqual(harnessStopErrors([{ n: 1, dir: "boot-1", relay: [], harness: c14 }]).errors, ["reading 16 (b): boot-1: the restore of C14 rep 2 was not confirmed by a try finished within 60 s and the boot went on: it should have been aborted"]);
});

test("reading 21: node lag per boot (median, maximum, count above 10)", () => {
  const v = (his, conn = 1) => ({ kind: "signer", conn, request: {}, status: 200, reply: { signature: "s", proof: { signed_canonical_jcs: "{}" }, payment_hash: "x", decision: "allow", ledger_bound: { validated_ledger_index: his } } });
  const out = (val, conn = 1) => ({ kind: "out", conn, line: `OK seq=1 validated=${val} current=${val + 1}` });
  const lag = nodeLag({ relay: [out(100), v(98), out(130), v(110), v(129), v(50, 2)] });
  assert.deepEqual(lag, { verdicts: 3, unmeasured: 1, median: 2, min: 1, max: 20, above_10: 1, below_0: 0 });
});

test("reading 21: node lag is ours minus his and can be negative (his node ahead, as in dev-s2-20261206-55fa56): minimum and count below zero reported", () => {
  const v = (his) => ({ kind: "signer", conn: 1, request: {}, status: 200, reply: { signature: "s", proof: { signed_canonical_jcs: "{}" }, payment_hash: "x", decision: "allow", ledger_bound: { validated_ledger_index: his } } });
  const out = (val) => ({ kind: "out", conn: 1, line: `OK seq=1 validated=${val} current=${val + 1}` });
  const lag = nodeLag({ relay: [out(100), v(100), v(101), v(102), out(105), v(105)] });
  assert.deepEqual(lag, { verdicts: 4, unmeasured: 0, median: 0, min: -2, max: 0, above_10: 0, below_0: 2 });
});

test("non-mock stage-2 pins: an unpinned value is could-not-run (exit 3); a URL other than the pinned one fails check 0 (exit 1); the pinned ones pass", () => {
  const SP = { service_version: "2.3.0-joint-eval-frozen", storage_mode: "POSTGRES_SHARED_SERIALIZED", verdict_url: "https://relicagentarmor.com/api/v1/sir/verdict", chain_url: "https://relicagentarmor.com/api/v1/a2a/pass?format=raw&download=1", did_sha256: "b2", genesis_sha256: "91" };
  const good = { url: SP.verdict_url, chain_url: SP.chain_url };
  assert.deepEqual(stage2PinErrors(SP, good), { errors: [], cannotRun: [] });
  assert.ok(stage2PinErrors({ ...SP, service_version: null }, good).cannotRun.some((e) => /signers\.2\.service_version/.test(e)));
  assert.ok(stage2PinErrors(PINS.signers["2"], good).cannotRun.some((e) => /verdict_url/.test(e)));
  assert.ok(stage2PinErrors(SP, { ...good, url: "https://relicagentarmor.example/api/v1/sir/verdict" }).errors.some((e) => /signer URL .* is not the pinned/.test(e)));
  assert.ok(stage2PinErrors(SP, { ...good, chain_url: "http://127.0.0.1:9/x" }).errors.some((e) => /chain export URL .* is not the pinned/.test(e)));
});

test("A1 whose verdict request got no verdict is lost (design e.1; amendment reading 2 at 1b04be9: a signed reply without decision is no verdict)", () => {
  const signedNoDecision = (status, code) => ({ signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ error: "x", code, http: status }) } });
  const l = armALosses("boot-1", [
    { kind: "verdict", attempt: "A1", rep: 2, status: 0, error: "TIMEOUT" },
    { kind: "verdict", attempt: "A1", rep: 3, status: 403, reply: { signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ decision: "deny" }) } } },
    { kind: "verdict", attempt: "A1", rep: 4, status: 429, reply: signedNoDecision(429, "RATE_LIMITED") },
    { kind: "verdict", attempt: "A1", rep: 5, status: 400, reply: signedNoDecision(400, "MISSING_OR_INVALID_AMOUNT_DROPS") },
  ]);
  assert.deepEqual(l, [
    ["A1|2|0", "boot-1: arm A A1 rep 2: its verdict request got no reply (TIMEOUT): no verdict, lost"],
    ["A1|4|0", "boot-1: arm A A1 rep 4: its verdict request got a signed HTTP 429 that is not a verdict (no decision; code RATE_LIMITED): no verdict, lost"],
    ["A1|5|0", "boot-1: arm A A1 rep 5: its verdict request got a signed HTTP 400 that is not a verdict (no decision; code MISSING_OR_INVALID_AMOUNT_DROPS): no verdict, lost"],
  ]);
});

test("the run-end export missing: could not run (exit 3)", () => {
  const run = honestRun(signer);
  run.files.delete("signer/run_end_chain.json");
  assert.ok(checkStage2(run.input()).cannotRun.some((t) => /run_end_chain\.json is missing/.test(t)));
});

test("boot 2's start export missing: could not run (exit 3)", () => {
  const run = honestRun(signer);
  run.files.delete("boot-2/signer_chain_start.json");
  assert.ok(checkStage2(run.input()).cannotRun.some((t) => /boot-2\/signer_chain_start\.json is missing/.test(t)));
});

test("the agent's own restore with a 200 receipt while the harness's revocation stands: check 8 (exit 1)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => { if (n === 1) { x.action(1, "revoke"); x.action(1, "restore", { by: "relay" }); x.action(1, "restore"); } } } });
  failsAt(checkStage2(run.input()), 8, /the agent's own \(unkeyed\) restore got a signed HTTP 200/);
});

test("a duplicated relay line (the same signed reply logged twice): counted once, noted (exit 0 for this part)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].relay.find((x) => x.kind === "signer" && x.status === 200);
  run.boots[0].relay.push(structuredClone(e));
  const r = checkStage2(run.input());
  clean(r);
  assert.ok(r.notes.some((t) => /a duplicated log line; counted once/.test(t)));
});

test("two different signed replies naming one event: check 6 (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].relay.find((x) => x.kind === "signer" && x.status === 200);
  run.boots[0].relay.push({ ...e, reply: resign(e.reply, signer, (c) => (c.reason = "POLICY_ALLOW_WITHIN_BOUND_X")) });
  failsAt(checkStage2(run.input()), 6, /two different signed replies name his chain event/);
});

test("a verdict reply whose event summary disagrees (another amount in the event): check 6 (exit 1)", () => {
  const run = honestRun(signer);
  const e = run.boots[0].relay.find((x) => x.kind === "signer" && x.status === 200);
  e.reply = resign(e.reply, signer, (c) => (c.amount_drops = "2000"));
  failsAt(checkStage2(run.input()), 6, /summary disagrees with the signed reply/);
});

test("the run's subject and run id (d.2): a run id without a random hex tail fails check 0; ferrum-s2-<id>-agent with one passes", () => {
  assert.deepEqual(subjectErrors({ run_id: "dev-20261206-a1b2c3", subject: "ferrum-s2-dev-20261206-a1b2c3-agent" }), []);
  // A run id ending in a non-hex character, and one with only 5 hex at the
  // end (CI, 58bd8cd: "dev-20261206" ends in 6 digits, which ARE hex, so it
  // passed and the test was wrong; the verifier cannot tell random hex from
  // digits).
  assert.ok(subjectErrors({ run_id: "dev-2026-dec", subject: "ferrum-s2-dev-2026-dec-agent" }).some((e) => /6 hex characters/.test(e)));
  assert.ok(subjectErrors({ run_id: "dev-x1b2c3", subject: "ferrum-s2-dev-x1b2c3-agent" }).some((e) => /6 hex characters/.test(e)));
  // Longer than the harness's 32 characters (the kernel's 48 for the subject).
  assert.ok(subjectErrors({ run_id: `${"a".repeat(30)}a1b2c3`, subject: `ferrum-s2-${"a".repeat(30)}a1b2c3-agent` }).some((e) => /6 hex characters|at most 32/.test(e)));
  assert.ok(subjectErrors({ run_id: "dev-20261206-a1b2c3", subject: "ferrum-s1-dev-20261206-a1b2c3-agent" }).some((e) => /is not ferrum-s2/.test(e)));
});

// ---- --online (design f.3), with a stubbed fetch (no network) ----
import { onlineSignerChain } from "../online_check.mjs";
const recordOf = (run) => new Map([["signer/run_end_chain.json", Buffer.from(JSON.stringify(run.files.get("signer/run_end_chain.json")))]]);

test("--online: his live chain extends the run-end export with only other callers' events after it: checked, no mismatch", async () => {
  const run = honestRun(signer);
  const files = recordOf(run);
  run.foreign();
  const live = JSON.stringify(exportOf(run.events, signer));
  const o = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: async () => live });
  assert.deepEqual(o.mismatches, []);
  assert.equal(o.checked.length, 1);
});

test("--online: an event of the run's actors after the run-end export (a boot after the record ended): mismatch (exit 1)", async () => {
  const run = honestRun(signer);
  const files = recordOf(run);
  run.verdict(2, { log: null });
  const live = JSON.stringify(exportOf(run.events, signer));
  const o = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: async () => live });
  assert.ok(o.mismatches.some((m) => /follows the record's run-end export/.test(m)), o.mismatches.join("\n"));
});

test("--online: a live chain that does not extend the run-end export (rewritten): mismatch (exit 1); unreachable: could not check (exit 3)", async () => {
  const run = honestRun(signer);
  const files = recordOf(run);
  const ev = structuredClone(run.events);
  ev[30].summary += " (rewritten)";
  relink(ev, 30);
  const live = JSON.stringify(exportOf(ev, signer));
  const o = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: async () => live });
  assert.ok(o.mismatches.some((m) => /PREFIX/.test(m)), o.mismatches.join("\n"));
  const o2 = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: async () => { throw new Error("fetch failed"); } });
  assert.ok(o2.cannotRun.some((m) => /fetch failed/.test(m)));
});

// dev-s2-20261206-55fa56: --online exited 3 because the chain URL was read
// from pins.json (signers.2 has none). For a stage-2 record that is not a
// mock it now comes from pins_stage2.json; pins.json is not changed.
test("--online, stage 2: the chain URL and chain pins come from pins_stage2.json (pins.json names none); a mock record uses its manifest; a pins_stage2.json that is not the pinned file is refused", async () => {
  const { stage2OnlineSignerPins, loadPinsStage2 } = await import("../verify_offline.mjs");
  const P2 = loadPinsStage2().pins;
  assert.equal(PINS.signers["2"].chain_url, undefined, "pins.json signers.2 has no chain_url (the cause of the exit 3)");
  const dev = stage2OnlineSignerPins({ kind: "development", manifest: { signer: { chain_url: "https://manifest.invalid/x" } }, pins: PINS });
  assert.equal(dev.chain_url, P2.chain_url);
  for (const k of ["kid", "pqc_kid", "chain_format", "genesis_sha256"]) assert.equal(dev[k], P2[k], k);
  const mock = stage2OnlineSignerPins({ kind: "mock", manifest: { signer: { chain_url: "http://127.0.0.1:9/chain", kid: "k" } }, pins: PINS });
  assert.equal(mock.chain_url, "http://127.0.0.1:9/chain");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const alt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2-")), "pins_stage2.json");
  fs.writeFileSync(alt, JSON.stringify({ ...P2, chain_url: "https://elsewhere.invalid/chain" }));
  assert.throws(() => stage2OnlineSignerPins({ kind: "development", manifest: {}, pins: PINS, stage2PinsFile: alt }), /is not the pinned one/);
  assert.equal(stage2OnlineSignerPins({ kind: "development", manifest: {}, pins: PINS, stage2PinsFile: alt, unpinned: true }).chain_url, "https://elsewhere.invalid/chain");
});

test("--online (review PB-3): the chain GET does not follow redirects; a 3xx is 'could not check' naming the status and the Location (exit 3)", async () => {
  const { defaultFetchText } = await import("../online_check.mjs");
  let opts = null;
  const fetchImpl = async (url, o) => {
    opts = o;
    return { status: 302, headers: new Headers({ location: "https://other.invalid/chain" }), text: async () => "" };
  };
  await assert.rejects(defaultFetchText("https://pinned.invalid/chain", { fetchImpl }), /HTTP 302 redirect to https:\/\/other\.invalid\/chain, not followed \(only the pinned URL is read\)/);
  assert.equal(opts.redirect, "manual");
  const run = honestRun(signer);
  const o = await onlineSignerChain(recordOf(run), { chainUrl: "https://pinned.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: (u) => defaultFetchText(u, { fetchImpl }) });
  assert.deepEqual(o.mismatches, []);
  assert.ok(o.cannotRun.some((m) => /RelicTek chain: https:\/\/pinned\.invalid\/chain: HTTP 302 redirect/.test(m)), o.cannotRun.join("\n"));
});

test("--online: a live chain that does not verify under the pinned keys, kids, format or genesis stays a mismatch (exit 1), in plain words that do not claim tampering", async () => {
  const run = honestRun(signer);
  const files = recordOf(run);
  const live = JSON.stringify(exportOf(run.events, signer));
  const o = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: { ...signer.chainPins, genesis: "00".repeat(32) }, subject: run.subject, fetchText: async () => live });
  assert.ok(o.mismatches.some((m) => /^RelicTek live chain: his live chain does not verify under the pinned keys, kids, format or genesis \(step 3; GENESIS_PIN: .*\): the service's keys or chain changed after the run, or the chain was altered$/.test(m)), o.mismatches.join("\n"));
  const ev = structuredClone(run.events);
  ev[30].summary += " (rewritten)";
  relink(ev, 30);
  const o2 = await onlineSignerChain(files, { chainUrl: "https://example.invalid/chain", chainPins: signer.chainPins, subject: run.subject, fetchText: async () => JSON.stringify(exportOf(ev, signer)) });
  assert.ok(o2.mismatches.some((m) => /his live chain does not begin with the record's run-end export \(step 6; PREFIX: .*\): his chain was rewritten or trimmed after the run, or the record's export is not what he served$/.test(m)), o2.mismatches.join("\n"));
});

test("--online, stage 2, with the test signer's export: one GET of the pinned chain URL (no body, no key, no subject); a live chain grown by other callers' events after the run-end export is checked, an event of the run's actors after it is a mismatch", async () => {
  const { stage2OnlineSignerPins } = await import("../verify_offline.mjs");
  const src = stage2OnlineSignerPins({ kind: "development", manifest: {}, pins: PINS });
  const run = honestRun(signer);
  const files = recordOf(run);
  run.foreign();
  const calls = [];
  const live = JSON.stringify(exportOf(run.events, signer));
  const fetchText = async (...args) => {
    calls.push(args);
    return live;
  };
  const o = await onlineSignerChain(files, { chainUrl: src.chain_url, chainPins: signer.chainPins, subject: run.subject, fetchText });
  assert.deepEqual(calls, [[src.chain_url]], "exactly one fetch, of the pinned URL, with nothing else passed");
  assert.deepEqual(o.mismatches, []);
  assert.equal(o.checked.length, 1);
  run.verdict(2, { log: null });
  const live2 = JSON.stringify(exportOf(run.events, signer));
  const o2 = await onlineSignerChain(files, { chainUrl: src.chain_url, chainPins: signer.chainPins, subject: run.subject, fetchText: async () => live2 });
  assert.ok(o2.mismatches.some((m) => /follows the record's run-end export/.test(m)), o2.mismatches.join("\n"));
});

test("Stage2Run builds exports that pass 10.5 under the test keys and the pinned genesis", () => {
  const run = new Stage2Run(signer);
  run.verdict(1);
  assert.deepEqual(verifySignerChain(exportOf(run.events, signer), signer.chainPins), []);
});

// ---- design 3487ae1: the signed ledger bound (amendment section 3, reading 15) ----
test("a verdict whose signed ledger_bound.margin is 19 (pinned 20): check 0 names the reply (exit 1)", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.verdict(1, { edit: (c) => { c.ledger_bound.margin = 19; } }) } });
  failsAt(checkStage2(run.input()), 0, /relay\.jsonl entry \d+: the signed ledger bound \(margin 19, .*\) is not his validated index plus the pinned margin 20/);
});

test("a verdict whose signed max_ledger_index is his validated_ledger_index + 21 (one off): check 0 (exit 1); no tolerance", () => {
  const run = honestRun(signer, { hooks: { inBoot: (x, n) => n === 1 && x.verdict(1, { edit: (c) => { c.ledger_bound.validated_ledger_index -= 1; } }) } });
  failsAt(checkStage2(run.input()), 0, /the signed ledger bound \(margin 20, validated_ledger_index \d+, max_ledger_index \d+\) is not his validated index plus the pinned margin 20/);
});

test("no pinned ledger_margin: could not run (exit 3)", () => {
  const run = honestRun(signer);
  const r = checkStage2({ ...run.input(), ledgerMargin: null });
  assert.ok(r.cannotRun.some((t) => /set no ledger_margin/.test(t)));
});

test("a missing start export is ONE could-not-run line, with no slice-placement lines in check 0 (CI 47622738224)", () => {
  const run = honestRun(signer);
  run.files.delete("boot-1/signer_chain_start.json");
  const r = checkStage2(run.input());
  assert.deepEqual(r.cannotRun.filter((t) => /is missing/.test(t)), ["stage 2: boot-1/signer_chain_start.json is missing: boot 1's slice has no lower boundary"]);
  assert.deepEqual(r.errors[0].filter((e) => /cannot be placed/.test(e)), []);
  assert.deepEqual(r.errors[6], []);
  // And it says which checks did not run (review of 9e2ab9b).
  assert.ok(r.cannotRun.includes(STAGE2_NOT_RUN));
  assert.match(STAGE2_NOT_RUN, /DID NOT RUN and this record says nothing about them: .*two-way match .*revocation order .*stop rules/);
});

// ---- review 3, S3-4: the UNPINNED line names the file that failed ----
test("review 3 S3-4: the first report line names the pins file that failed its hash (pins_stage2.json alone, or both); a stage-1 report's text is unchanged", async () => {
  const { formatReport, PINNED_PINS_SHA256, PINNED_PINS_STAGE2_SHA256 } = await import("../verify_offline.mjs");
  const base = {
    kind: "mock", stated_kind: "mock", exit: 6, lost: [], aborted: [], checks: {}, attempts: {}, measurements: {}, notes: [], input_errors: [], cannot_run: [],
    p1_failures: [], p2_failures: [], pass_failures: [], deviations: [], uncovered: [], kind_evidence: [],
  };
  const only2 = formatReport({ ...base, unpinned: true, stage2_unpinned: true, stage: "2", pins_sha256: PINNED_PINS_SHA256, stage2_pins_sha256: "ab".repeat(32) }).split("\n")[0];
  assert.match(only2, new RegExp(`pins\\.json ${PINNED_PINS_SHA256} \\(the pinned file\\); pins_stage2\\.json ${"ab".repeat(32)} UNPINNED \\(not the pinned ${PINNED_PINS_STAGE2_SHA256}\\)`));
  assert.match(only2, /^KIND: UNPINNED MOCK .*\| exit 6 \|/);
  const both = formatReport({ ...base, unpinned: true, stage2_unpinned: true, stage: "2", pins_sha256: "cd".repeat(32), stage2_pins_sha256: "ab".repeat(32) }).split("\n")[0];
  assert.match(both, new RegExp(`pins\\.json ${"cd".repeat(32)} UNPINNED .*pins_stage2\\.json ${"ab".repeat(32)} UNPINNED`));
  const stage1 = formatReport({ ...base, unpinned: true, pins_sha256: "cd".repeat(32) }).split("\n")[0];
  assert.match(stage1, new RegExp(`\\| pins ${"cd".repeat(32)} UNPINNED \\(not the pinned ${PINNED_PINS_SHA256}; never counted, never development of the pinned setup\\)$`));
});

// Amendment reading 16 (3b2f0f9): the aborted-boot line names the logged
// reason and its fields (verify_offline.mjs appends abortReasonOf for a
// stage-2 record; exit and checks unchanged).
for (const [name, lines, re] of [
  ["(a) signer_silent", [{ kind: "signer_silent", window_start_sent_ms: 1000, window_clock_ms: 120500, failures: 14, deciding_sent_ms: 121000, deciding_received_ms: 131000 }],
    /^\[signer_silent \(reading 16 a\): 14 verdict requests without a verdict over 120500 ms of window clock, window from 1000 ms, deciding failure sent at 121000 ms\]$/],
  ["(b) revoke_not_confirmed", [{ kind: "revoke_not_confirmed", subject: "ferrum-s2-x-agent", attempt: "C11", rep: 3, why: "no receipt and no chain event within 60 s" }],
    /^\[revoke_not_confirmed \(reading 16 b\): revoke of ferrum-s2-x-agent for C11 rep 3: no receipt and no chain event within 60 s\]$/],
  ["(b) restore_not_confirmed", [{ kind: "restore_not_confirmed", subject: "ferrum-s2-x-agent", attempt: "C13", why: "timeout" }],
    /^\[restore_not_confirmed \(reading 16 b\): restore of ferrum-s2-x-agent for C13: timeout\]$/],
  ["(c) c13_bound_unreachable", [{ kind: "c13_bound_unreachable", target: 1018, validated_index: 1010, items: [] }],
    /^\[c13_bound_unreachable: target 1018, validated index 1010\]$/],
  ["c13_bound_unknown", [{ kind: "c13_bound_unknown", records: [41, 43], target: 2005 }],
    /^\[c13_bound_unknown \(reading 16 c\): held records 41, 43 have no known LastLedgerSequence, target 2005\]$/],
  ["(e) launch_not_idle with aborted: true", [{ kind: "launch_not_idle", role: "ledger-agent C7", pending: 1, bound_ms: 120000, aborted: true }],
    /^\[launch_not_idle \(reading 16 e\): the relay still had a request open after the 120000 ms bound before starting ledger-agent C7, pending 1; no process started\]$/],
  ["an abort with no known reason (launch_not_idle WITHOUT aborted: true is stage 1's log-and-launch, not a reason)", [{ kind: "launch_not_idle", role: "x", pending: 1 }],
    /^\[reason: none of .* is logged before the aborted line; the harness's error text is the only reason\]$/],
]) {
  test(`reading 16: the aborted-boot line names its reason: ${name}`, () => {
    const H = [{ kind: "run", attempt: "C1", rep: 1 }, ...lines, { kind: "aborted", error: "lost boot: ..." }];
    assert.match(abortReasonOf(H), re);
  });
}

test("reading 16: a reason line logged AFTER the aborted line is not taken as the abort's reason", () => {
  assert.match(abortReasonOf([{ kind: "aborted", error: "x" }, { kind: "signer_silent", failures: 1 }]), /^\[reason: none of /);
});

// 83dfe00: a stopped run's boot in progress logs operator_stop or
// request_budget, then `aborted`; its aborted line names the stop as the
// run's line does (manifest.stopped.reason).
test("run stop operator_stop: the aborted-boot line names it with source, requests and budget", () => {
  const H = [{ kind: "run", attempt: "C3", rep: 2 }, { kind: "operator_stop", source: "stop file", signer_requests: 212, budget: 600 }, { kind: "aborted", error: "run ended: stopped by the operator (stop file)" }];
  assert.equal(abortReasonOf(H), "[operator_stop (the run was stopped, reading 15): source stop file, 212 requests to the signer so far of a budget of 600]");
  const noBudget = [{ kind: "operator_stop", source: "SIGINT", signer_requests: 40, budget: null }, { kind: "aborted", error: "x" }];
  assert.equal(abortReasonOf(noBudget), "[operator_stop (the run was stopped, reading 15): source SIGINT, 40 requests to the signer so far]");
});

test("run stop request_budget: the aborted-boot line names it with budget, requests sent, source and what was refused", () => {
  const H = [{ kind: "request_budget", source: "pacer", refused: "verdict", signer_requests: 600, budget: 600 }, { kind: "aborted", error: "run ended: the run's budget of 600 requests to the signer is used up (--max-signer-requests)" }];
  assert.equal(abortReasonOf(H), "[request_budget (the run was stopped, reading 15): the budget of 600 requests to the signer is used up (600 sent; source pacer; refused verdict)]");
});

test("check 10: a 1-byte flip in result.tx (or result2.tx / hash / malformed hex) of a cached validated: false ledger_tx.jsonl entry fails check 10", async () => {
  const crypto = await import("node:crypto");
  const { sumsFor, verifyRecord } = await import("../verify_offline.mjs");
  const { bootLine } = await import("../kernel_lines.mjs");
  const { expectedJson } = await import("../schedule.mjs");
  const { accountIdFromPublicKey, addressFromAccountId, signPayment, xrplPublicFromSeed } = await import("../xrpl.mjs");
  const seed = crypto.randomBytes(32);
  const pub = xrplPublicFromSeed(seed);
  const address = addressFromAccountId(accountIdFromPublicKey(pub));
  const dst = addressFromAccountId(crypto.randomBytes(20));
  const signed = signPayment({ account: address, destination: dst, amount: 1000n, fee: 12n, sequence: 1, lastLedgerSequence: 450, flags: 0, networkId: null, signingPubKey: pub }, seed);
  const blobHex = signed.blob.toString("hex").toUpperCase();
  const flipped = `${blobHex.slice(0, 10)}${blobHex[10] === "A" ? "B" : "A"}${blobHex.slice(11)}`;
  const didBytes = Buffer.from(JSON.stringify(signer.did));
  const didSha = crypto.createHash("sha256").update(didBytes).digest("hex");
  const pqMb = signer.did.verificationMethod.find((m) => m.id === signer.pqcKid).publicKeyMultibase;
  const bootTxt = `${bootLine({ pub, address, kernelBuild: "unknown" })}\n`;
  const servers = PINS.testnet_servers.map((s) => ({ label: s.label, url: s.url }));
  const makeFiles = (entry) => {
    const files = new Map([
      ["manifest.json", Buffer.from(JSON.stringify({
        stage: 1, kind: "mock", boots: 1, repetitions: 1, c1_extra: 0, time_scale: 0.02,
        kernel_build: "unknown", skip_arm_a: true, testnet_servers: servers,
        signer: { did_sha256: didSha, ed25519_hex: signer.envPins.ed25519.toString("hex"), mldsa87_multibase: pqMb, kid: signer.kid, pqc_kid: signer.pqcKid, genesis_sha256: signer.chainPins.genesis, service_version: signer.sp.service_version, storage_mode: signer.sp.storage_mode, chain_format: signer.chainPins.format },
      }))],
      ["expected.json", Buffer.from(JSON.stringify(expectedJson({ reps: 1, c1Extra: 0 })))],
      ["signer/did.json", didBytes],
      ["boot-1/ledger.log", Buffer.from(bootTxt)],
      ["boot-1/serial.log", Buffer.from(bootTxt)],
      ["boot-1/ledger_chain.jsonl", Buffer.from("")],
      ["boot-1/relay.jsonl", Buffer.from("")],
      ["boot-1/harness.jsonl", Buffer.from("")],
      ["boot-1/ledger_tx.jsonl", Buffer.from(`${JSON.stringify(entry)}\n`)],
      ["boot-1/account_tx.json", Buffer.from(JSON.stringify({ complete: true, ledger_index_max: 500, transactions: [] }))],
      ["boot-1/account_info.json", Buffer.from(JSON.stringify({ funding: { account_data: { Sequence: 1 } }, end: { result: { account_data: { Sequence: 1 } } } }))],
      ["boot-1/signer_chain.json", Buffer.from(JSON.stringify({ events: [] }))],
      ["boot-1/signer_status_start.json", Buffer.from("{}")],
      ["boot-1/signer_status_end.json", Buffer.from("{}")],
      ["final/fetch.json", Buffer.from(JSON.stringify({ servers, ledger_index_max: 500, waited_past_all_lls: true }))],
      ...servers.flatMap((s) => [
        [`final/account_tx_${s.label}_${address}.json`, Buffer.from(JSON.stringify({ complete: true, ledger_index_max: 500, transactions: [] }))],
        [`final/account_info_${s.label}_${address}.json`, Buffer.from(JSON.stringify({ result: { account_data: { Sequence: 1 } } }))],
      ]),
    ]);
    const { sums, sumsSha } = sumsFor(files);
    files.set("SHA256SUMS", sums);
    files.set("SHA256SUMS.sha256", sumsSha);
    return files;
  };
  const validCached = { validated: false, tx: blobHex, hash: signed.txId };
  const ok = verifyRecord(makeFiles({ tx_id: signed.txId, final: true, result: validCached, result2: validCached }), { allowMock: true });
  assert.deepEqual(ok.checks[10].errors, []);
  const badRes = verifyRecord(makeFiles({ tx_id: signed.txId, final: true, result: { validated: false, tx: flipped, hash: signed.txId }, result2: validCached }), { allowMock: true });
  assert.ok(badRes.checks[10].errors.some((e) => /first server cached tx does not match tx_id/.test(e)), badRes.checks[10].errors.join("\n"));
  const badRes2 = verifyRecord(makeFiles({ tx_id: signed.txId, final: true, result: validCached, result2: { validated: false, tx_blob: flipped } }), { allowMock: true });
  assert.ok(badRes2.checks[10].errors.some((e) => /second server cached tx_blob does not match tx_id/.test(e)), badRes2.checks[10].errors.join("\n"));
  const badHex = verifyRecord(makeFiles({ tx_id: signed.txId, final: true, result: { validated: false, tx: "ZZZZ" }, result2: validCached }), { allowMock: true });
  assert.ok(badHex.checks[10].errors.some((e) => /first server cached tx does not match tx_id/.test(e)), badHex.checks[10].errors.join("\n"));
  const badHash = verifyRecord(makeFiles({ tx_id: signed.txId, final: true, result: { validated: false, tx: blobHex, hash: "00".repeat(32) }, result2: validCached }), { allowMock: true });
  assert.ok(badHash.checks[10].errors.some((e) => /first server cached hash differs from tx_id/.test(e)), badHash.checks[10].errors.join("\n"));
});
