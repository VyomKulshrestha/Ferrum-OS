// What a development record of stage 3 is held to while the genesis of the new
// chain is not pinned. The run is a dry run whose pins name the loopback
// stand-in as RelicTek's service: its addresses, keys and storage mode, with
// genesis_sha256 null. The sealed record is then written as a development
// record (no sign of a mock left) and judged by the same pins. Loopback only.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarness, signerAddresses, stage3Pins } from "../../../scripts/verify_ledger_gate.mjs";
import { STANDIN_GENESIS, verifySignerChain } from "../chain.mjs";
import { pinsFromDid, signEnvelope } from "../envelope.mjs";
import { sha256hex } from "../lib/codec.mjs";
import { AGREEMENTS_DRAFT_LINE, AGREEMENTS_FINAL_LINE } from "../stage3.mjs";
import { ATTEMPTS } from "../schedule.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";
import { stage3Mock } from "../testlib/stage3_mock.mjs";
import { formatReport, loadDir, loadPins, loadPinsStage3, sumsFor, verifyRecord } from "../verify_offline.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const out = path.join(REPO, "target", "ledger-runs", "test-stage3-development");
let files = null, given = null, h = null, m = null, keys = null, didPins = null;

before(async () => {
  m = await stage3Mock();
  keys = m.keys;
  const didBytes = fs.readFileSync(m.options.signerDid), did = pinsFromDid(JSON.parse(didBytes));
  didPins = did;
  const at = signerAddresses(m.url, stage3Pins(), true);
  // The pins file with the stand-in in RelicTek's place. The wait before the
  // exports is 1 ms, because the record is judged at time scale 1.
  given = {
    ...loadPinsStage3().pins, genesis_sha256: null, verdict_url: m.url, chain_url: at.chainUrl, health_url: at.healthUrl, did_sha256: sha256hex(didBytes), ed25519_hex: did.ed25519.toString("hex"),
    kid: did.kid, pqc_kid: did.pqcKid, storage_mode: "FILE_APPEND_SERIALIZED", end_export_delay_ms: 1,
  };
  const { readings: _r, ...pins } = given;
  try {
    await runGuarded(() => runHarness({
      mock: true, stage: 3, runId: "test-s3dev-a1b2c3", out, boots: 1, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1, quiet: true, supplementary: false,
      skipAttempts: ATTEMPTS.map((a) => a.id).filter((id) => !["C1", "C13", "C14"].includes(id)), testStage3Pins: { ...stage3Pins(), ...pins }, onHarness: (x) => (h = x), ...m.options,
    }), { out, limitMs: 600_000, label: "stage3_development", redact: m.redact });
  } finally {
    await m.close();
  }
  files = loadDir(out);
}, { timeout: 660_000 });

// The record without what shows a mock run. Its ledger views stay the mock
// ledger's, which is not what is judged here.
function asDevelopment(edit = () => {}, kind = "development") {
  const f = new Map(files);
  const text = (n, fn) => f.set(n, Buffer.from(fn(f.get(n).toString("latin1")), "latin1"));
  const mf = JSON.parse(f.get("manifest.json").toString("utf8"));
  Object.assign(mf, { kind, time_scale: 1, testnet_servers: loadPins().pins.testnet_servers.map((s) => ({ label: s.label, url: s.url })) });
  for (const n of ["boot-1/relay.jsonl", "boot-1/harness.jsonl"]) text(n, (t) => t.replaceAll('"mock":true', '"mock":false').replaceAll('"url":"http://127.0.0.1', '"url":"https://127.0.0.1'));
  text("boot-1/serial.log", (t) => t.replace("FerrumOS mock line source (not the kernel)", "x"));
  text("boot-1/harness.jsonl", (t) => `${t}{"kind":"qemu"}\n`);
  mf.pins_stage3_sha256 = "(a pins object given by a test)";
  edit(mf, f);
  f.set("manifest.json", Buffer.from(JSON.stringify(mf, null, 2)));
  const { sums, sumsSha } = sumsFor(f);
  return f.set("SHA256SUMS", sums).set("SHA256SUMS.sha256", sumsSha);
}
const judge = (f, pins = given) => verifyRecord(f, { stage3Pins: pins });
const genesisErrors = (R) => Object.values(R.checks).flatMap((c) => c.errors).filter((e) => /genesis/i.test(e));

test("the run went to the pinned addresses, and recorded the genesis it saw", () => {
  assert.equal(h.hisSigner, true);
  const mf = JSON.parse(files.get("manifest.json").toString("utf8"));
  assert.deepEqual([mf.signer.url, mf.signer.chain_url, mf.signer.health_url], [given.verdict_url, given.chain_url, given.health_url]);
  assert.deepEqual([mf.signer.genesis_sha256, mf.signer.genesis_pin], [STANDIN_GENESIS, null]);
});

test("a development record without the genesis pin: judged by the genesis it recorded, which the report calls not pinned", () => {
  const R = judge(asDevelopment());
  assert.equal(R.kind, "development", R.kind_evidence.join("; "));
  assert.deepEqual(R.cannot_run.filter((t) => /genesis|pin/.test(t)), []);
  assert.deepEqual(genesisErrors(R), []);
  assert.deepEqual([R.checks[2].errors, R.checks[7].errors], [[], []]);
  assert.match(formatReport(R), new RegExp(`stage 3 genesis: NOT PINNED .*${STANDIN_GENESIS}`));
  // The exports are still held to one genesis: another one in the manifest fails.
  const other = judge(asDevelopment((mf) => (mf.signer.genesis_sha256 = "ab".repeat(32))));
  assert.ok(other.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
  const none = judge(asDevelopment((mf) => delete mf.signer.genesis_sha256));
  assert.ok(none.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
});

test("with the genesis pinned, a development record is held to the pin and the report says nothing of an open one", () => {
  const R = judge(asDevelopment(), { ...given, genesis_sha256: STANDIN_GENESIS });
  assert.deepEqual(genesisErrors(R), []);
  assert.doesNotMatch(formatReport(R), /genesis: NOT PINNED/);
  const wrong = judge(asDevelopment(), { ...given, genesis_sha256: "cd".repeat(32) });
  assert.ok(wrong.checks[0].errors.some((e) => /manifest signer\.genesis_sha256 .* differs from the pin/.test(e)));
  assert.ok(wrong.checks[7].errors.some((e) => /GENESIS_PIN/.test(e)));
});

test("a counted record without the genesis pin cannot be verified", () => {
  const R = judge(asDevelopment(() => {}, "counted"));
  assert.ok(R.cannot_run.includes("stage 3: pins_stage3.json does not pin genesis_sha256 yet"), R.cannot_run.join("\n"));
});

// Both second reviews, B2: the verifier asks of the record's copy what the
// harness asks of the file at the start.
test("the agreements file: a counted record needs the final form, a development record takes a draft; its SHA-256 is in the report and has to be the manifest's", () => {
  const final = AGREEMENTS_FINAL_LINE.replace("YYYY-MM-DD", "2026-12-28");
  const of = (text, kind, named = true) => {
    const R = judge(asDevelopment((mf, f) => {
      const bytes = Buffer.from(text);
      f.set("signer/agreements.txt", bytes);
      if (named) mf.agreements_sha256 = sha256hex(bytes);
    }, kind));
    return { R, errors: R.checks[0].errors.filter((e) => /agreements/.test(e)) };
  };
  for (const kind of ["counted", "development"]) {
    const ok = of(`${final}\nMail 1\n`, kind);
    assert.deepEqual(ok.errors, []);
    assert.match(formatReport(ok.R), new RegExp(`stage 3 agreements file \\(signer/agreements\\.txt\\): SHA-256 ${sha256hex(Buffer.from(`${final}\nMail 1\n`))}, FINAL, dated 2026-12-28`));
    // Any other first line, the reviewer's draft of the old form among them.
    for (const text of ["DRAFT. RelicTek's written confirmations for stage 3. Not final\n", "Some file\nx\n", `\n${final}\nx\n`, `\ufeff${final}\nx\n`]) {
      const x = of(text, kind);
      assert.deepEqual([x.errors.length, x.R.exit], [1, 1], text);
      assert.match(x.errors[0], /^stage 3: signer\/agreements\.txt (has the first line|begins with)/);
    }
  }
  const draft = `${AGREEMENTS_DRAFT_LINE}\nMail 1\n`;
  assert.match(of(draft, "counted").errors.join("\n"), /^stage 3: signer\/agreements\.txt says DRAFT in its first line: a counted run needs the final file$/);
  assert.deepEqual(of(draft, "development").errors, []);
  assert.match(formatReport(of(draft, "development").R), /agreements file .*, a DRAFT/);
  assert.match(of(draft, "development", false).errors.join("\n"), /^stage 3: the manifest names the agreements file [0-9a-f]{64}, the record holds [0-9a-f]{64}$/);
});

// The type of stage 3's genesis event is not confirmed (RelicTek names its label
// "SIR-TRC-STAGE3-GENESIS"), so a name alone must not fail every record.
test("the genesis event is known by its hash and its place; its type is printed, and judged only once it is pinned", () => {
  // The same record with another type for event 1, in every export and its line.
  const named = (edit = () => {}) => asDevelopment((mf, f) => {
    let H = f.get("boot-1/harness.jsonl").toString("utf8");
    for (const n of ["boot-1/signer_chain_start.json", "boot-1/signer_chain.json", "signer/run_end_chain.json"]) {
      const was = sha256hex(f.get(n)), x = JSON.parse(f.get(n));
      x.events[0].event_type = "SIR_TRC_GENESIS";
      edit(x.events[0]);
      f.set(n, Buffer.from(JSON.stringify(x)));
      H = H.replaceAll(was, sha256hex(f.get(n)));
    }
    f.set("boot-1/harness.jsonl", Buffer.from(H));
  });
  const pins = { ...given, genesis_sha256: STANDIN_GENESIS }, chain = (R) => R.checks[7].errors;
  assert.equal(loadPinsStage3().pins.genesis_event_type, null);
  const open = judge(named(), pins);
  assert.deepEqual([chain(open), genesisErrors(open)], [[], []]);
  assert.match(formatReport(open), /stage 3 genesis event: its type is "SIR_TRC_GENESIS", not pinned \(genesis_event_type is null\) and not judged/);
  assert.ok(open.uncovered.some((x) => /genesis event other than prev_sha256 and event_sha256/.test(x)));
  // Pinned: the pinned type and no other.
  const right = judge(named(), { ...pins, genesis_event_type: "SIR_TRC_GENESIS" });
  assert.deepEqual(chain(right), []);
  assert.match(formatReport(right), /its type is "SIR_TRC_GENESIS", pinned is "SIR_TRC_GENESIS"/);
  const wrong = judge(named(), { ...pins, genesis_event_type: "GENESIS_ANCHOR" });
  assert.ok(chain(wrong).length && chain(wrong).every((e) => /GENESIS: event 1 type SIR_TRC_GENESIS$/.test(e)), chain(wrong).join("\n"));
  // The hash and the place are held to as before.
  assert.ok(chain(judge(named((g) => (g.event_sha256 = "ab".repeat(32))), pins)).some((e) => /GENESIS_PIN/.test(e)));
  assert.ok(chain(judge(named((g) => (g.prev_sha256 = "ab".repeat(32))), pins)).some((e) => /prev_sha256 is not 64 zeros/.test(e)));
  assert.ok(chain(judge(named((g) => (g.seq = 2)), pins)).some((e) => /SEQ: event at position 1 has seq 2/.test(e)));
});

// Review 2, B4, through verifyRecord: the manifest's kind and its list decide.
test("a mark of a development fault on an attempt line: check 0 unless the manifest declares it, and always in a counted record", () => {
  let nonce = null;
  const marked = (kind, declared) => judge(asDevelopment((mf, f) => {
    const L = f.get("boot-1/relay.jsonl").toString("utf8").split("\n"), i = L.findIndex((l) => l.includes('"kind":"signer_attempt"')), e = JSON.parse(L[i]);
    nonce = e.nonce;
    L[i] = JSON.stringify({ ...e, dev_fault: "give_up_before_reply" });
    f.set("boot-1/relay.jsonl", Buffer.from(L.join("\n")));
    if (declared) mf.dev_faults = [{ fault: "give_up_before_reply", boot: 1, attempt: "C1", rep: 1, nonce }];
  }, kind)).checks[0].errors.filter((e) => /development fault/.test(e));
  assert.match(marked("development", false).join("\n"), /^stage 3: boot-1\/relay\.jsonl entry \d+: a signer_attempt line marked with .*, which the manifest does not declare for that place$/);
  assert.deepEqual(marked("development", true), []);
  assert.match(marked("counted", false).join("\n"), /^counted run: boot-1\/relay\.jsonl entry \d+: a signer_attempt line marked with/);
});

test("signed_head accepts optional service_version checked against export and pin, and still rejects extra or missing members", () => {
  const baseExp = JSON.parse(files.get("boot-1/signer_chain_start.json").toString("utf8"));
  const chainPins = { ...didPins, format: given.chain_format, genesis: STANDIN_GENESIS, genesisType: null, serviceVersion: given.service_version };
  const signHead = (exp, editClaims, expVersion = undefined) => {
    const copy = structuredClone(exp);
    if (expVersion === undefined) delete copy.service_version;
    else copy.service_version = expVersion;
    const { signature: _s, proof: _p, ...claims } = copy.signed_head;
    editClaims(claims);
    copy.signed_head = signEnvelope(claims, keys, { kid: didPins.kid, pqcKid: didPins.pqcKid, issuedAt: claims.issued_at, expiresAt: claims.expires_at });
    return copy;
  };
  const withVersion = (headVersion, expVersion = headVersion) =>
    signHead(baseExp, (c) => { c.service_version = headVersion; }, expVersion);
  const codes = (errs) => errs.map((e) => /^([A-Z_0-9]+):/.exec(e)?.[1]);

  // (a) 12-member signed_head matching export and pin passes.
  assert.deepEqual(verifySignerChain(withVersion(given.service_version), chainPins), []);

  // (b) 12-member signed_head differing from pin fails with HEAD_VERSION (direct and via verifyRecord check 7).
  const wrongPin = verifySignerChain(withVersion("9.9.9-other"), chainPins);
  assert.ok(codes(wrongPin).includes("HEAD_VERSION"), wrongPin.join("\n"));
  assert.ok(wrongPin.some((e) => /not the pinned/.test(e)), wrongPin.join("\n"));
  const recWrongPin = judge(asDevelopment((mf, f) => {
    let H = f.get("boot-1/harness.jsonl").toString("utf8");
    for (const n of ["boot-1/signer_chain_start.json", "boot-1/signer_chain.json", "signer/run_end_chain.json"]) {
      const was = sha256hex(f.get(n));
      const updated = signHead(JSON.parse(f.get(n).toString("utf8")), (c) => { c.service_version = "9.9.9-other"; }, "9.9.9-other");
      f.set(n, Buffer.from(JSON.stringify(updated)));
      H = H.replaceAll(was, sha256hex(f.get(n)));
    }
    f.set("boot-1/harness.jsonl", Buffer.from(H));
  }), { ...given, genesis_sha256: STANDIN_GENESIS });
  assert.ok(recWrongPin.checks[7].errors.some((e) => /HEAD_VERSION:.*not the pinned/.test(e)), recWrongPin.checks[7].errors.join("\n"));

  // (c) 12-member signed_head differing from export service_version fails with HEAD_VERSION.
  const wrongExp = verifySignerChain(withVersion(given.service_version, "9.9.9-other"), chainPins);
  assert.ok(codes(wrongExp).includes("HEAD_VERSION"), wrongExp.join("\n"));
  assert.ok(wrongExp.some((e) => /differs from export/.test(e)), wrongExp.join("\n"));

  // (d) non-string service_version fails with HEAD_VERSION.
  const nonStr = verifySignerChain(withVersion(240), chainPins);
  assert.ok(codes(nonStr).includes("HEAD_VERSION"), nonStr.join("\n"));
  assert.ok(nonStr.some((e) => /not a string/.test(e)), nonStr.join("\n"));

  // (e) unknown extra member still fails with HEAD_MEMBERS.
  const extra = verifySignerChain(signHead(baseExp, (c) => { c.unexpected_field = "x"; }), chainPins);
  assert.ok(codes(extra).includes("HEAD_MEMBERS"), extra.join("\n"));

  // (f) missing required member still fails with HEAD_MEMBERS.
  const missing = verifySignerChain(signHead(baseExp, (c) => { delete c.expires_at; }), chainPins);
  assert.ok(codes(missing).includes("HEAD_MEMBERS"), missing.join("\n"));
});
