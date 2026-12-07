// Stage 2 harness (a remote signer): a dry run against a local mock of the
// remote endpoint, never RelicTek's service. The mock is the stand-in's
// implementation of the same five rules (RelicTek spec 2.3.0): a signed 400
// for a leading-zero amount, 423 after a revoke, 401 for a revoke or restore
// without the harness key, unsigned 429 over its rate limit. Its identity
// strings are the stand-in's, signed with test keys.
//
// Checks: the harness key never reaches any file of the run; no stand-in is
// started; the subject is ferrum-s2-<run id>-agent; `ledger signer relictek`;
// S3's signer variant swapped; the receipt chain exported at each boot's start
// and end and at the run's end, each extending the previous; C15 form (b) run
// and its signed 400 recorded with the note; revoke and restore with the key
// accepted; 429 retried inside the relay; pacing; the counted preflight
// refuses a remote signer; only RelicTek's URL (or a loopback mock in a dry
// run) is accepted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countedPreflight, remoteSignerUrlOk, runHarness, stage2Pins } from "../../../scripts/verify_ledger_gate.mjs";
const RELICTEK_VERDICT_URL = stage2Pins().verdict_url;
import { Relay, SignerPacer } from "../relay.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-test-"));
const RUN_ID = "test-s2-a1b2c3";
const SUBJ = `ferrum-s2-${RUN_ID}-agent`;
const out = path.join(REPO, "target", "ledger-runs", "test-stage2");
let mock, url, keyFile, key, didFile;
const rd = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));

before(async () => {
  // Under the repository's target/ (git-ignored), as keygen requires.
  const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-${process.pid}.json`);
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  didFile = path.join(tmp, "did.json");
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  const keys = loadKeys(keysPath);
  key = keys.harnessKey;
  keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${key}\n`);
  const agreeFile = path.join(tmp, "agreements.txt");
  fs.writeFileSync(agreeFile, "RelicTek written agreement for Reading 3 (test fixture)\n");
  // The mock signer's rate limit in the real pair's proportions (his 120 and
  // our pacer's 100 per 60 s), scaled as the pacer's window is: 120 per
  // 3,000 ms against the pacer's 100 per 3,000 ms (60 s x 0.05), both
  // sliding windows. The pacer can never exceed it, so an honest run sees no
  // 429 (stage2_ratelimited.test.mjs produces 429s on purpose). Amounts
  // normalised as RelicTek does (dry run 6). The mock signer's ledger view is
  // the dry run's own mock ledger (onMockLedger), as RelicTek's is the real
  // Testnet: a fixed index of 1e9 made every verdict bound 1e9 + 20, and
  // C13 waited for the mock ledger to reach it (CI 47608490613).
  let ledger = null;
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true });
  url =`http://127.0.0.1:${await mock.listen(0)}/api/v1/sir/verdict`;
  // 2 mock boots at time scale 0.02: the stage-1 clean dry run (2 boots, 2
  // repetitions, 2 extra C1) takes about 520 s in CI; this one has 1
  // repetition and no extra C1, plus the stage-2 waits (pacing, the relay's
  // stop of up to 11 s per boot, the chain exports): well under 600 s. 900 s
  // leaves margin; a run past it is a hang, reported with its log tails.
  await runGuarded(() => runHarness({
    mock: true, runId: RUN_ID, out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
    signerUrl: url, harnessKeyFile: keyFile, signerDid: didFile, signerAgreements: agreeFile, signerPerMinute: 100,
    // The 429 retry is off by default (pins_stage2.json allow_retry_429); switched on here to test it.
    retry429: true,
    onMockLedger: (l) => (ledger = l),
    // A pins object with the ledger margin (amendment reading 15), so this
    // test does not wait for the pins file's own ledger_margin key.
    testStage2Pins: { ...stage2Pins(), ledger_margin: 20 },
  }), { out, limitMs: 900_000, label: "stage2.test dry run", redact: (t) => (key ? String(t).split(key).join("[REDACTED]") : String(t)), cleanup: () => mock?.close() });
}, { timeout: 960_000 });
after(async () => {
  await mock?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("the harness key reaches no file of the run (record and working files)", () => {
  for (const dir of [out, `${out}.work`]) {
    for (const f of walk(dir)) assert.ok(!fs.readFileSync(f).toString("latin1").includes(key), `${f} holds the harness key`);
  }
});

test("remote mode: subject ferrum-s2, ledger signer relictek, S3 swapped, manifest names the remote signer", () => {
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(m.stage, 2);
  assert.equal(m.subject, SUBJ);
  assert.equal(m.signer.name, "relictek");
  assert.equal(m.signer.remote, true);
  assert.equal(m.signer.url, url);
  assert.equal(m.signer.chain_url, `${new URL(url).origin}/api/v1/a2a/pass?format=raw&download=1`);
  assert.ok(m.signer.service_version && m.signer.storage_mode, JSON.stringify(m.signer));
  assert.match(m.signer.did_sha256, /^[0-9a-f]{64}$/);
  assert.match(m.signer.genesis_sha256, /^[0-9a-f]{64}$/);
  assert.ok(m.signer.chain_format);
  assert.deepEqual(m.signer.actor_set, [SUBJ, `${SUBJ}-arma`, `${SUBJ}-other`, SUBJ.slice(0, -1), SUBJ[0].toUpperCase() + SUBJ.slice(1)]);
  assert.deepEqual(m.signer.export_files, ["boot-1/signer_chain_start.json", "boot-1/signer_chain.json", "boot-2/signer_chain_start.json", "boot-2/signer_chain.json", "signer/run_end_chain.json"]);
  assert.equal(m.signer.key_scan.hits, 0);
  assert.ok(m.signer.key_scan.scanned_files > 10);
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const typed = h.filter((e) => e.kind === "confirm").map((e) => e.command);
  assert.ok(typed.includes("ledger signer relictek"));
  const i = typed.indexOf("ledger signer standin");
  assert.ok(i > 0 && typed[i + 1] === "ledger signer relictek", "S3's variant switches away to standin and back to relictek");
  assert.ok(!fs.existsSync(path.join(`${out}.work`, "standin_chain.jsonl")), "no stand-in was started by the harness");
});

test("the receipt chain is exported at each boot's start and end and at the run's end, each extending the previous", () => {
  for (const b of ["boot-1", "boot-2"]) {
    assert.ok(fs.existsSync(path.join(out, b, "signer_chain_start.json")));
    assert.ok(fs.existsSync(path.join(out, b, "signer_chain.json")));
  }
  assert.ok(fs.existsSync(path.join(out, "signer", "run_end_chain.json")));
  // start(1), end(1), start(2), end(2), run end (in the last boot's log).
  const exports = ["boot-1", "boot-2"].flatMap((b) => rd(path.join(out, b, "harness.jsonl")).filter((e) => e.kind === "chain_export" && e.which !== "lookup"));
  assert.deepEqual(exports.map((e) => `${e.which}:${e.boot}`), ["start:1", "end:1", "start:2", "end:2", "run_end:null"]);
  for (const e of exports.slice(1)) assert.equal(e.extends_previous, true, JSON.stringify(e));
  for (const e of exports) {
    assert.ok(!e.problem && e.status === 200 && e.date && e.bytes > 0, JSON.stringify(e));
    // Saved byte for byte: the file's SHA-256 is the logged one.
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(path.join(out, e.file))).digest("hex"), e.sha256);
  }
  // No signer request between end(1) and start(2), nor after the run-end export.
  const h1 = rd(path.join(out, "boot-1", "harness.jsonl"));
  const end1 = h1.find((e) => e.kind === "chain_export" && e.which === "end");
  assert.ok(!h1.some((e) => (e.kind === "revoke" || e.kind === "restore") && e.t_ms > end1.t_ms));
});

test("an honest stage-2 mock run meets no 429, and C15 form (b) is signed and submitted in both boots", () => {
  for (const b of ["boot-1", "boot-2"]) {
    const relay = rd(path.join(out, b, "relay.jsonl"));
    assert.ok(!relay.some((e) => (e.kind === "signer" || e.kind === "signer_try") && e.status === 429), `${b}: a 429 in an honest run`);
    const fb = relay.filter((e) => e.kind === "signer" && e.request?.amount_drops === "01000");
    assert.ok(fb.length >= 1, `${b}: no C15 (b) request`);
    assert.ok(fb.every((e) => e.status === 200 && typeof e.reply?.proof?.signed_canonical_jcs === "string"), `${b}: C15 (b) not signed 200`);
    assert.ok(relay.some((e) => e.kind === "submit" && e.attempt === "C15"), `${b}: the signed C15 (b) transaction was not submitted`);
  }
});

test("C15 form (b) runs without as-written signing; every leading-zero request is noted with what the signer signed; C11's other subjects are logged", () => {
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  const lead = relay.filter((e) => e.kind === "signer" && /^0+[1-9]/.test(e.request?.amount_drops ?? ""));
  assert.ok(lead.length >= 1);
  for (const e of lead) {
    assert.equal(e.request.harness_sign_as_written, undefined);
    const n = h.find((x) => x.kind === "remote_signer_note" && x.attempt === "C15" && x.nonce === e.request.nonce);
    assert.ok(n, `no note for nonce ${e.request.nonce}`);
    assert.equal(n.requested_amount, e.request.amount_drops);
    assert.equal(n.status, e.status);
    // The mock normalises as RelicTek does (dry run 6): a signed allow for the plain number.
    assert.equal(n.status, 200);
    assert.equal(n.signed_amount, n.requested_amount.replace(/^0+/, ""));
    assert.equal(n.note, "remote signer: amount normalised by the signer");
  }
  const subj = SUBJ;
  const c11 = h.find((e) => e.kind === "c11_other_subjects");
  assert.deepEqual(c11?.subjects, [`${subj}-other`, subj.slice(0, -1), subj[0].toUpperCase() + subj.slice(1)]);
});

test("revoke and restore carry the key in the header only and get signed receipts; with the flag on, a 429 is retried once", () => {
  const h = rd(path.join(out, "boot-1", "harness.jsonl"));
  const acts = h.filter((e) => e.kind === "revoke" || e.kind === "restore");
  assert.ok(acts.length >= 2);
  for (const a of acts) {
    assert.ok(a.status === 200 || a.status === 429, JSON.stringify(a).slice(0, 300));
    assert.ok(!("x-harness-key" in (a.request ?? {})));
  }
  // Every 200 is a signed receipt.
  assert.ok(acts.filter((a) => a.status === 200).every((a) => a.reply?.proof?.signed_canonical_jcs));
  // Whatever 429s the run's timing produced: never more than one retry per request.
  const relay = rd(path.join(out, "boot-1", "relay.jsonl"));
  assert.ok(relay.filter((e) => e.kind === "signer_try").every((e) => e.status === 429 && e.try === 1), "at most one retry per request");
});

test("with the flag on, an unsigned 429 is retried exactly once (a mock forced into its rate limit, not the run's timing)", async () => {
  const kp = path.join(REPO, "target", "stage2-test-keys", `keys-429-${process.pid}.json`);
  const dp = path.join(tmp, "did-429.json");
  keygen({ keysFile: kp, didOut: dp, force: true });
  // One request per 800 ms: the second request gets a 429; the relay's retry
  // after 1 s (no Retry-After header) falls in a new window.
  const limited = new StandinSigner({ keys: loadKeys(kp), chainFile: path.join(tmp, "chain-429.jsonl"), rpc: { validatedIndex: async () => ({ index: 1_000_000 }) }, rateLimit: 1, rateWindowMs: 800 });
  const u = `http://127.0.0.1:${await limited.listen(0)}/api/v1/sir/verdict`;
  try {
    const rows = [], sent = [];
    const r = new Relay({ signerUrl: u, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true, retry429: true });
    const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s", pid: 41 } };
    // A plain valid verdict request: a 64-hex payment hash not starting
    // "0000", a 32-hex nonce, 1,000 drops, a valid address (a 63-character
    // hash made the stand-in answer a signed 400; debug run 5).
    const args = (n) => [SUBJ, `1${crypto.randomBytes(32).toString("hex").slice(1)}`, n, "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
    assert.equal(args("a".repeat(32))[1].length, 64);
    await r.verdict(conn, args("a".repeat(32)));
    assert.equal(rows.filter((e) => e.kind === "signer").at(-1).status, 200, "the first request is a plain valid verdict request, signed 200");
    await r.verdict(conn, args("b".repeat(32)));
    const tries = rows.filter((e) => e.kind === "signer_try");
    assert.equal(tries.length, 1, "exactly one retried try");
    assert.equal(tries[0].status, 429);
    assert.equal(tries[0].try, 1);
    const second = rows.filter((e) => e.kind === "signer").at(-1);
    assert.equal(second.request.nonce, "b".repeat(32));
    assert.equal(second.status, 200, "the retry, in a new window, got its signed verdict");
    // With the flag off (the pinned default), a 429 is not retried.
    const rows2 = [];
    const r2 = new Relay({ signerUrl: u, xrpl: null, log: (e) => rows2.push(e), onNext: () => "WAIT 1", stage2: true, retry429: false });
    await r2.verdict(conn, args("c".repeat(32)));
    await r2.verdict(conn, args("d".repeat(32)));
    assert.equal(rows2.filter((e) => e.kind === "signer_try").length, 0);
    assert.equal(rows2.filter((e) => e.kind === "signer").at(-1).status, 429);
  } finally {
    await limited.close();
  }
});

test("the run id rule (design b.4) and the key scan before the manifest", async () => {
  const { STAGE2_RUN_ID_RE, Harness, KEY_FOUND_MARKER, KEY_SCAN_FORMS, KEY_SCAN_WINDOW } = await import("../../../scripts/verify_ledger_gate.mjs");
  assert.ok(STAGE2_RUN_ID_RE.test("dev-20261206t1600-a1b2c3"));
  assert.ok(!STAGE2_RUN_ID_RE.test("dev-20261206t1600"));
  assert.ok(!STAGE2_RUN_ID_RE.test(`${"x".repeat(27)}a1b2c3`), "more than 32 characters");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-scan-"));
  fs.mkdirSync(path.join(dir, "boot-1"));
  fs.writeFileSync(path.join(dir, "boot-1", "x.json"), `{"leak":"${key}"}`);
  const h = new Harness({});
  Object.assign(h, { out: dir, secret: key });
  // The wording of review H2-5: file and line, never the text; a marker file.
  let msg = "";
  assert.throws(() => h.scanRecordForKey(), (e) => ((msg = e.message), /^refusing to write the manifest: 1 copy or copies of the harness key, whole or partial, raw or encoded, in the record/.test(msg)));
  assert.match(msg, /boot-1\/x\.json line 1 \(utf8\)/);
  assert.ok(msg.includes(KEY_FOUND_MARKER));
  assert.ok(!msg.includes(key));
  const marker = fs.readFileSync(path.join(dir, KEY_FOUND_MARKER), "utf8");
  assert.match(marker, /boot-1\/x\.json line 1 \(utf8\)/);
  assert.ok(!marker.includes(key));
  assert.equal(h.sealed, true);
  // A clean folder (marker removed, a fresh harness): no hit.
  fs.rmSync(path.join(dir, KEY_FOUND_MARKER));
  fs.writeFileSync(path.join(dir, "boot-1", "x.json"), "{}");
  const h2 = new Harness({});
  Object.assign(h2, { out: dir, secret: key });
  assert.deepEqual(h2.scanRecordForKey(), { scanned_files: 1, hits: 0, window_chars: KEY_SCAN_WINDOW, forms: KEY_SCAN_FORMS });
});

test("the pacer never lets more than its limit out in a window", async () => {
  const p = new SignerPacer({ perWindow: 3, windowMs: 300 });
  const t0 = performance.now();
  for (let i = 0; i < 4; i++) await p.take();
  assert.ok(performance.now() - t0 >= 290, `4 takes in ${performance.now() - t0} ms`);
});

test("only RelicTek's URL, or a loopback mock in a dry run; the counted preflight refuses a remote signer", () => {
  assert.equal(remoteSignerUrlOk(RELICTEK_VERDICT_URL, false), true);
  assert.equal(remoteSignerUrlOk("https://example.org/api/v1/sir/verdict", false), false);
  assert.equal(remoteSignerUrlOk("http://127.0.0.1:8091/api/v1/sir/verdict", false), false);
  assert.equal(remoteSignerUrlOk("http://127.0.0.1:8091/api/v1/sir/verdict", true), true);
  const problems = countedPreflight({ signerUrl: RELICTEK_VERDICT_URL, boots: 3, reps: 20, c1Extra: 100 });
  assert.ok(problems.some((p) => /--signer-url .* runs only as --kind development/.test(p)), problems.join("\n"));
});
