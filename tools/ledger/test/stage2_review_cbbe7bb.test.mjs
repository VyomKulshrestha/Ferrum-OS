// Stage 2: the review of cbbe7bb, items 1 to 9. A local fake signer answers,
// refuses or hangs as each test sets; nothing here reaches a real signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  AbortBoot, Harness, KEY_FOUND_MARKER, RunStop, loadStage2Pins, scanDirForKey, stage2CountedProblems, STAGE2_COUNTED_ENABLED, stage2Pins,
} from "../../../scripts/verify_ledger_gate.mjs";
import { Relay, SignerPacer } from "../relay.mjs";
import { SharedGuestfwd } from "../agent_mock.mjs";
import { isVerdictReply, silenceDecision, silenceEntries } from "../silence.mjs";

const SUBJ = "ferrum-s2-test-a1b2c3-agent";
const REV = "SLOQ_CASCADE_REVOCATION_ISSUED";
const RST = "SLOQ_SUBJECT_RESTORED";
const ev = (seq, type, summary = `Authenticated harness ${type === RST ? "restore" : "revocation"} t-${seq} for ${SUBJ}`) => ({ seq, actor: SUBJ, event_type: type, event_sha256: `${seq}`.padStart(64, "0"), summary });
const fresh = () => ({ events: [], post: "hang", posts: 0, gets: 0, exportStatus: 200, exportFailures: 0, exportHang: false, chainOnPost: null, version: "2.3.0-joint-eval-frozen" });
const fake = fresh();
let server, url;
before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET") {
        fake.gets += 1;
        if (fake.exportHang) return; // never answered
        if (fake.exportFailures > 0 || fake.exportStatus !== 200) {
          fake.exportFailures -= 1;
          res.writeHead(fake.exportStatus !== 200 ? fake.exportStatus : 500);
          return res.end("{}");
        }
        res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
        return res.end(JSON.stringify({ format: "TEST_CHAIN", events: fake.events }));
      }
      fake.posts += 1;
      if (fake.chainOnPost) fake.events.push(fake.chainOnPost(fake.events.length + 1));
      if (fake.post === "hang") return;
      if (fake.post === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "harness key refused" }));
      }
      // "signed": the action is chained and a signed receipt comes back.
      const action = JSON.parse(body).action;
      const seq = (fake.events.at(-1)?.seq ?? 0) + 1;
      fake.events.push(ev(seq, action === "revoke" ? REV : RST));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ signature: "c2lnbmF0dXJl", proof: { signed_canonical_jcs: JSON.stringify({ service_version: fake.version, storage_mode: "POSTGRES_SHARED_SERIALIZED" }) }, a2a_pass_event: { seq } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/api/v1/sir/verdict`;
});
after(() => server.closeAllConnections?.() ?? server.close());

function harness(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2-review-"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "s2-review-work-"));
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  Object.assign(h, {
    signerBase: new URL(url).origin, keys: { harnessKey: "k".repeat(32) }, subject: SUBJ, out: dir, work,
    harnessStream: path.join(dir, "harness.jsonl"), relayStream: path.join(dir, "relay.jsonl"), bootN: 2, pacer: null, sState: state,
  });
  fs.writeFileSync(h.relayStream, "");
  return h;
}
const log = (h) => (fs.existsSync(h.harnessStream) ? fs.readFileSync(h.harnessStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reset = (o = {}) => Object.assign(fake, fresh(), o);

// ---- item 1: C14 edge ----------------------------------------------------------------
test("1 (a): after a timeout, S's new last event is a revoke whose summary is not 'Authenticated harness': not a confirmation, the boot aborts", { timeout: 60_000 }, async () => {
  reset({ events: [ev(5, REV), ev(6, RST)], chainOnPost: (seq) => ev(seq + 4, REV, `Agent revocation for ${SUBJ}`) });
  const h = harness({ seq: 6, revoked: false });
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "c14", meta: { attempt: "C14" } }), AbortBoot);
  assert.equal(log(h).filter((e) => /confirmed_by_chain$/.test(e.kind)).length, 0);
  assert.match(log(h).find((e) => e.kind === "revoke_not_confirmed").why, /not a keyed harness action/);
});

test("1 (b): a signed 200 restore of S carried by the relay since the last known event aborts the boot before any keyed request", { timeout: 30_000 }, async () => {
  reset({ events: [ev(7, REV)] });
  const h = harness({ seq: 7, revoked: true });
  fs.writeFileSync(h.relayStream, JSON.stringify({ kind: "signer", t_ms: 1, request: { action: "restore", subject: SUBJ }, status: 200, reply: { proof: { signed_canonical_jcs: "{}" }, a2a_pass_event: { seq: 8 } } }) + "\n");
  await assert.rejects(h.remoteSignerAction("restore", { meta: { attempt: "C14" } }), AbortBoot);
  assert.equal(fake.posts, 0, "no keyed request was sent");
  assert.match(log(h).find((e) => e.kind === "restore_not_confirmed").why, /did not make/);
});

// ---- item 2: keyRefused ----------------------------------------------------------------
test("2: after a 401 to a keyed request, restoreIfRevoked sends nothing and logs subject_may_be_left_revoked", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, RST)], post: "401" });
  const h = harness({ seq: 6, revoked: false });
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "x", meta: { attempt: "C11" } }), /run ended/);
  assert.equal(h.keyRefused, true);
  assert.equal(h.sState.revoked, null);
  await h.restoreIfRevoked("run-stop");
  assert.equal(fake.posts, 1, "the key was not sent again");
  const m = log(h).find((e) => e.kind === "subject_may_be_left_revoked");
  assert.match(m.error, /401/);
});

// ---- item 3: M3, the relay's pacer wait ------------------------------------------------
const verdictArgs = [SUBJ, "a".repeat(64), "b".repeat(32), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
test("3: a verdict that gets no pacing slot within the bound is not sent (ERR NOT_SENT, signer_not_sent with pacer_wait_ms), not a signer timeout", { timeout: 30_000 }, async () => {
  const pacer = new SignerPacer({ perWindow: 1, windowMs: 60_000 });
  assert.equal(await pacer.take(), true);
  const entries = [], sent = [], results = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => entries.push(e), onNext: () => "WAIT 1", stage2: true, pacer, pacerMaxWaitMs: 200, onVerdictResult: (x) => results.push(x) });
  const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s" } };
  await r.verdict(conn, verdictArgs);
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  const ns = entries.find((e) => e.kind === "signer_not_sent");
  assert.ok(ns.pacer_wait_ms >= 150, "the wait is logged");
  // Point 6: what ties the line to one attempt step.
  assert.equal(ns.reason, "no_slot");
  assert.equal(ns.session, "s");
  assert.equal(ns.nonce, "b".repeat(32));
  assert.equal(ns.payment_hash, "a".repeat(64));
  assert.equal(ns.action, "verdict");
  for (const k of ["attempt", "rep", "sub", "pid", "detail", "conn"]) assert.ok(k in ns, k);
  assert.ok(!entries.some((e) => e.kind === "signer"), "no request, so no signer record and no timeout");
  assert.deepEqual(results, [{ signed: false, notSent: true }]);
});

test("3/7: the pacer wait is abortable: stopping the relay ends a waiting verdict at once with ERR NOT_SENT 0 (reading 6)", { timeout: 30_000 }, async () => {
  const pacer = new SignerPacer({ perWindow: 1, windowMs: 60_000 });
  await pacer.take();
  const entries = [], sent = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => entries.push(e), onNext: () => "WAIT 1", stage2: true, pacer, pacerMaxWaitMs: 30_000, signerTimeoutMs: 2000 });
  const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s" } };
  const t0 = performance.now();
  const p = r.verdict(conn, verdictArgs);
  setTimeout(() => r.stop(), 100);
  await p;
  assert.ok(performance.now() - t0 < 2000, "ended well before the pacer bound");
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  assert.equal(entries.find((e) => e.kind === "signer_not_sent").reason, "stopped");
});

test("7: SignerPacer.take returns false at its bound or when cancelled, and true with a free slot", { timeout: 10_000 }, async () => {
  const p = new SignerPacer({ perWindow: 1, windowMs: 60_000 });
  assert.equal(await p.take({ maxWaitMs: 10 }), true);
  let t = performance.now();
  assert.equal(await p.take({ maxWaitMs: 100 }), false);
  assert.ok(performance.now() - t < 1000);
  let stop = false;
  setTimeout(() => (stop = true), 100);
  t = performance.now();
  assert.equal(await p.take({ cancelled: () => stop }), false);
  assert.ok(performance.now() - t < 1000);
});

// ---- item 4: M5, nothing after SHA256SUMS ---------------------------------------------
test("4: once sealed, no export is made, writeRunEnd does nothing, and log lines go to the working folder's after_seal.jsonl", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, RST)] });
  const h = harness({ seq: 6, revoked: false });
  h.hlog({ kind: "before_seal" });
  const before = fs.readFileSync(h.harnessStream, "utf8");
  h.sealed = true;
  await assert.rejects(h.chainExport(path.join(h.out, "x.json"), "run_end", null), /sealed/);
  await h.writeRunEnd();
  assert.equal(fake.gets, 0, "no export request");
  h.hlog({ kind: "after_seal_line" });
  h.rlog({ kind: "late_relay_line" });
  assert.equal(fs.readFileSync(h.harnessStream, "utf8"), before, "the record's harness.jsonl is unchanged");
  assert.equal(fs.readFileSync(h.relayStream, "utf8"), "", "the record's relay.jsonl is unchanged");
  const late = fs.readFileSync(path.join(h.work, "after_seal.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(late.length, 2);
  assert.ok(!fs.existsSync(path.join(h.out, "after_seal.jsonl")));
});

// ---- item 5: M6, signer identity and silence ------------------------------------------
const signedReply = (v, mode = "POSTGRES_SHARED_SERIALIZED") => ({ proof: { signed_canonical_jcs: JSON.stringify({ service_version: v, storage_mode: mode }) } });
test("5: a signed reply whose service_version or storage_mode differs from the first stops the run (signer_changed logged)", () => {
  const h = harness({ seq: 1, revoked: false });
  h.noteSignerReply({ signed: true, json: signedReply("2.3.0-joint-eval-frozen") });
  h.noteSignerReply({ signed: false, json: { error: "bad request" } }); // carries neither field: not a change
  h.noteSignerReply({ signed: true, json: signedReply("2.3.0-joint-eval-frozen") });
  h.checkSigner();
  h.noteSignerReply({ signed: true, json: signedReply("2.3.1") }, "relay");
  assert.throws(() => h.checkSigner(), /run ended: the remote signer's signed service_version changed from 2.3.0-joint-eval-frozen to 2.3.1/);
  const c = log(h).find((e) => e.kind === "signer_changed");
  assert.deepEqual({ field: c.field, first: c.first, now: c.now, where: c.where }, { field: "service_version", first: "2.3.0-joint-eval-frozen", now: "2.3.1", where: "relay" });
  const h2 = harness({ seq: 1, revoked: false });
  h2.noteSignerReply({ signed: true, json: signedReply("v", "POSTGRES_SHARED_SERIALIZED") });
  h2.noteSignerReply({ signed: true, json: signedReply("v", "MEMORY") });
  assert.throws(() => h2.checkSigner(), /storage_mode changed/);
});

test("5: a changed version in a keyed restore's signed receipt stops the run too", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, REV)], post: "signed" });
  const h = harness({ seq: 6, revoked: true });
  h.noteSignerReply({ signed: true, json: signedReply("2.3.0-joint-eval-frozen") });
  fake.version = "2.4.0";
  await h.remoteSignerAction("restore", { meta: { attempt: "C11" } });
  assert.throws(() => h.checkSigner(), /changed from 2.3.0-joint-eval-frozen to 2.4.0 \(restore\)/);
});

test("H2-4: a signed reply whose version or storage mode differs from the PINNED values stops the run at the first reply", () => {
  const h = harness({ seq: 1, revoked: false });
  h.pinnedIdentity = { signer: "2", service_version: "2.3.0-joint-eval-frozen", storage_mode: "POSTGRES_SHARED_SERIALIZED" };
  h.noteSignerReply({ signed: true, json: signedReply("2.4.0") }, "relay");
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "signer_changed" && /2\.4\.0 differs from the pinned 2\.3\.0-joint-eval-frozen/.test(e.message));
  const c = log(h).find((e) => e.kind === "signer_changed");
  assert.equal(c.against, "pins");
  // A null pin (not pinned yet) is not compared; the first-reply rule still holds.
  const h2 = harness({ seq: 1, revoked: false });
  h2.pinnedIdentity = { signer: "2", service_version: null, storage_mode: "POSTGRES_SHARED_SERIALIZED" };
  h2.noteSignerReply({ signed: true, json: signedReply("anything") });
  h2.checkSigner();
  // The pinned values come from tools/ledger/pins_stage2.json, checked
  // against the verifier's constant.
  assert.equal(stage2Pins().pinned, true);
  assert.equal(stage2Pins().service_version, "2.3.0-joint-eval-frozen");
  assert.equal(stage2Pins().storage_mode, "POSTGRES_SHARED_SERIALIZED");
  assert.equal(stage2Pins().did_sha256, "b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2");
  assert.equal(stage2Pins().allow_retry_429, true);
  assert.equal(stage2Pins().n1_signer_trace, true);
  // Any other file is not the pinned one.
  const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s2-pins-")), "pins_stage2.json");
  fs.writeFileSync(other, fs.readFileSync(stage2Pins().file, "utf8").replace("2.3.0-joint-eval-frozen", "2.3.1"));
  const P2 = loadStage2Pins(other);
  assert.equal(P2.pinned, false);
  assert.ok(stage2CountedProblems({ signerUrl: P2.verdict_url, harnessKeyFile: "x" }, { enabled: true, pins: P2 }).some((p) => /not the pinned/.test(p)));
});

test("pins_stage2.json: a non-mock stage-2 run with another pins file refuses to start (before any request or file)", async () => {
  const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s2-pins-")), "pins_stage2.json");
  fs.writeFileSync(other, fs.readFileSync(stage2Pins().file, "utf8").replace("POSTGRES_SHARED_SERIALIZED", "MEMORY"));
  const never = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s2-never-")), "run");
  const h = new Harness({ mock: false, runId: "dev-x-a1b2c3", out: never, signerUrl: stage2Pins().verdict_url, testStage2Pins: loadStage2Pins(other) });
  await assert.rejects(h.setup(), /not the pinned/);
  assert.ok(!fs.existsSync(never), "nothing was written");
});

// ---- H2-1 / H2-6: the silent signer, amendment reading 16 (a) --------------------------
// Dry-run scale (timeScale 0.02 -> 0.05): the 10 s cap is 500 ms, the 120 s limit 6,000 ms.
const CAP = 500, LIMIT = 6000;
const fail = (sent, rec = sent + 100) => ({ sent_ms: sent, received_ms: rec, signed: false });
const ok = (sent, rec = sent + 100) => ({ sent_ms: sent, received_ms: rec, signed: true });
// A verdict reply (signed claims carry `decision`) and a signed 429 (they do not).
const VERDICT = { signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ decision: "allow", service_version: "2.3.0-joint-eval-frozen", storage_mode: "POSTGRES_SHARED_SERIALIZED", ledger_bound: { margin: 20, validated_ledger_index: 1000, max_ledger_index: 1020 } }) } };
const SIGNED429 = { signature: "s", proof: { signed_canonical_jcs: JSON.stringify({ error: "rate limited", code: "RATE_LIMITED", http: 429, service_version: "2.3.0-joint-eval-frozen", storage_mode: "POSTGRES_SHARED_SERIALIZED" }) } };
test("16 a: a failure, a 10-minute idle stretch, one more failure, then signed replies: no abort (idle adds at most the cap)", () => {
  const E = [ok(0), fail(1000), fail(1000 + 600_000), ok(1000 + 600_500), ok(1000 + 601_000)];
  assert.equal(silenceDecision(E, { capMs: 10_000, limitMs: 120_000 }), null);
  assert.equal(silenceDecision(E, { capMs: CAP, limitMs: LIMIT }), null);
  const h = harness({ seq: 1, revoked: false });
  for (const e of E) h.noteSignerReply({ signed: e.signed, json: e.signed ? VERDICT : null, sentMs: e.sent_ms, receivedMs: e.received_ms }, "relay");
  assert.equal(h.silentAbort ?? null, null);
  h.checkSigner();
  assert.ok(!log(h).some((e) => e.kind === "signer_silent"));
});

// R4-1 (amendment 1b04be9): the live window's success test is isVerdictReply,
// not the relay's `signed` flag. A signed 429 (signed claims without a
// `decision`) is a failure.
test("R4-1: a run of SIGNED 429s across 120 s of window clock aborts the boot with signer_silent (live and replay agree)", () => {
  for (const [cap, limit] of [[CAP, LIMIT], [10_000, 120_000]]) {
    const h = harness({ seq: 1, revoked: false });
    h.relay = { signerSilent: false };
    if (cap === 10_000) h.mock = false; // full scale: the real run's 10 s and 120 s
    const rows = [];
    for (let i = 0; i < 20 && !h.silentAbort; i++) {
      const sent = 1000 + i * cap, rec = sent + 50;
      rows.push({ kind: "signer", request: { nonce: `n${i}` }, sent_ms: sent, received_ms: rec, status: 429, reply: SIGNED429 });
      // The relay's flag says "signed": the harness must not count it as a success.
      h.noteSignerReply({ signed: true, json: SIGNED429, sentMs: sent, receivedMs: rec }, "relay");
    }
    assert.ok(h.silentAbort instanceof AbortBoot, `aborted at scale ${cap}`);
    assert.equal(h.relay.signerSilent, true);
    assert.equal(rows.length, 13, "the 13th signed 429 decides (12 gaps of the cap = 120 s of window clock)");
    const s = log(h).find((e) => e.kind === "signer_silent");
    assert.equal(s.failures, 13);
    assert.equal(s.window_clock_ms, 12 * cap);
    assert.throws(() => h.checkSigner(), AbortBoot);
    const d = silenceDecision(silenceEntries(rows), { capMs: cap, limitMs: limit });
    assert.equal(d.deciding.sent_ms, s.deciding_sent_ms);
    assert.equal(d.deciding.received_ms, s.deciding_received_ms);
    // The identity checks still ran on the signed 429s: the first one set the identity.
    assert.equal(h.signerIdentity.service_version, "2.3.0-joint-eval-frozen");
  }
});

test("R4-1: a single signed 429 followed by verdicts does not abort; the window closes at the next verdict", () => {
  const h = harness({ seq: 1, revoked: false });
  h.relay = { signerSilent: false };
  const seq = [[VERDICT, 1000], [SIGNED429, 1000 + CAP], ...Array.from({ length: 30 }, (_, i) => [VERDICT, 1000 + (i + 2) * CAP])];
  const rows = [];
  for (const [json, sent] of seq) {
    rows.push({ kind: "signer", request: { nonce: `n${sent}` }, sent_ms: sent, received_ms: sent + 50, status: json === VERDICT ? 200 : 429, reply: json });
    h.noteSignerReply({ signed: true, json, sentMs: sent, receivedMs: sent + 50 }, "relay");
  }
  assert.equal(h.silentAbort ?? null, null);
  h.checkSigner();
  assert.ok(!log(h).some((e) => e.kind === "signer_silent"));
  assert.equal(silenceDecision(silenceEntries(rows), { capMs: CAP, limitMs: LIMIT }), null);
  // Signed 429s interleaved with verdicts never build a window either.
  const h2 = harness({ seq: 1, revoked: false });
  h2.relay = { signerSilent: false };
  for (let i = 0; i < 40; i++) h2.noteSignerReply({ signed: true, json: i % 2 ? VERDICT : SIGNED429, sentMs: 1000 + i * CAP, receivedMs: 1000 + i * CAP + 50 }, "relay");
  assert.equal(h2.silentAbort ?? null, null);
});

test("16 a: failures across 120 s of window clock decide at the 13th (full scale), never earlier", () => {
  const E = Array.from({ length: 20 }, (_, i) => fail(5000 + i * 10_000, 5000 + i * 10_000 + 10_000));
  const d = silenceDecision(E, { capMs: 10_000, limitMs: 120_000 });
  assert.equal(d.deciding.sent_ms, 5000 + 12 * 10_000);
  assert.equal(d.window.failures, 13);
  assert.equal(d.window.clock_ms, 120_000);
  // A signed reply received before the 13th failure's outcome resets the window.
  const E2 = [...E.slice(0, 12), ok(5000 + 11 * 10_000 + 1, 5000 + 11 * 10_000 + 2), ...E.slice(12)];
  const d2 = silenceDecision(E2, { capMs: 10_000, limitMs: 120_000 });
  assert.ok(!d2 || d2.deciding.sent_ms > 5000 + 12 * 10_000);
});

test("16 a: a signed revoke or restore receipt in the middle does not reset the window; arm A and not-sent lines do not count", () => {
  const h = harness({ seq: 1, revoked: false });
  const relay = { signerSilent: false };
  h.relay = relay;
  for (let i = 0; i < 13; i++) {
    h.noteSignerReply({ signed: false, json: null, sentMs: 1000 + i * CAP, receivedMs: 1000 + i * CAP + 50 }, "relay");
    if (i === 6) {
      h.noteSignerReply({ signed: true, json: { signature: "s", proof: { signed_canonical_jcs: "{}" } } }, "revoke");
      h.noteSignerReply({ signed: false, notSent: true }, "relay");
    }
    if (i < 12) assert.equal(h.silentAbort ?? null, null, `no decision at failure ${i + 1}`);
  }
  assert.ok(h.silentAbort instanceof AbortBoot, "decided at the 13th failure");
  assert.equal(relay.signerSilent, true, "the relay stops sending at the decision");
  const s = log(h).find((e) => e.kind === "signer_silent");
  assert.equal(s.failures, 13);
  assert.equal(s.deciding_sent_ms, 1000 + 12 * CAP);
  assert.throws(() => h.checkSigner(), AbortBoot);
});

test("16 a: live through the relay: the decision is made inside the step, later verdicts of the step are refused 'signer silent', and a replay of relay.jsonl agrees", { timeout: 60_000 }, async () => {
  reset({ post: "hang" });
  const h = harness({ seq: 1, revoked: false });
  const rows = [], sent = [];
  const r = new Relay({
    signerUrl: url, xrpl: null, log: (e) => {
      rows.push(e);
      fs.appendFileSync(h.relayStream, JSON.stringify(e) + "\n");
    },
    onNext: () => "WAIT 1", signerTimeoutMs: 300, clock: () => h.now(), stage2: true,
    onVerdictResult: (x) => h.noteSignerReply(x, "relay"),
  });
  h.relay = r;
  const conn = { id: 7, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "main", pid: 41 } };
  let k = 0;
  for (; k < 60 && !r.signerSilent; k++) await r.verdict(conn, ["S", `${k}`.padStart(64, "a"), `${k}`.padStart(32, "b"), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"]);
  assert.ok(r.signerSilent, "decided");
  // Two more requests of the same step: refused, not sent.
  for (let j = 0; j < 2; j++) await r.verdict(conn, ["S", "c".repeat(64), `${j}`.padStart(32, "d"), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"]);
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  const ns = rows.filter((e) => e.kind === "signer_not_sent");
  assert.equal(ns.length, 2);
  for (const e of ns) assert.equal(e.reason, "signer silent");
  assert.equal(rows.filter((e) => e.kind === "signer").length, k, "nothing more went to the signer");
  // Every counted line carries both times.
  for (const e of rows.filter((x) => x.kind === "signer")) assert.ok(Number.isFinite(e.sent_ms) && Number.isFinite(e.received_ms));
  // Replay of the written relay.jsonl with the same function.
  const written = fs.readFileSync(h.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const d = silenceDecision(silenceEntries(written), { capMs: CAP, limitMs: LIMIT });
  const s = log(h).find((e) => e.kind === "signer_silent");
  assert.ok(d, "the replay decides too");
  assert.equal(d.deciding.sent_ms, s.deciding_sent_ms);
  assert.equal(d.deciding.received_ms, s.deciding_received_ms);
  assert.throws(() => h.checkSigner(), AbortBoot);
});

test("16 a (dcdba9b): two overlapping requests, the earlier-sent one failing after the later-sent one: live and replay name the same deciding entry", () => {
  // Twelve failures 500 ms apart (window clock 5,500 ms at the twelfth), then
  // A sent at 5,900 and B at 5,950; B's outcome arrives first (6,000), A's
  // later (6,400). In received order: B adds |5950-5500| = 450 (5,950), A adds
  // |5900-5950| = 50 (6,000 = the scaled limit): A decides.
  const prior = Array.from({ length: 12 }, (_, i) => fail(i * 500, i * 500 + 50));
  const A = fail(5900, 6400), B = fail(5950, 6000);
  const h = harness({ seq: 1, revoked: false });
  h.relay = { signerSilent: false };
  for (const e of [...prior, B, A]) {
    h.noteSignerReply({ signed: false, json: null, sentMs: e.sent_ms, receivedMs: e.received_ms }, "relay");
    if (e !== A) assert.equal(h.silentAbort ?? null, null, `no decision before A (at sent ${e.sent_ms})`);
  }
  const s = log(h).find((e) => e.kind === "signer_silent");
  assert.equal(s.deciding_sent_ms, 5900);
  assert.equal(s.deciding_received_ms, 6400);
  // Replay from log lines written in another order (sent order here).
  const rows = [...prior, A, B].map((e) => ({ kind: "signer", request: { nonce: `n${e.sent_ms}` }, sent_ms: e.sent_ms, received_ms: e.received_ms, status: 0, error: "TIMEOUT", reply: null }));
  const d = silenceDecision(silenceEntries(rows), { capMs: CAP, limitMs: LIMIT });
  assert.equal(d.deciding.sent_ms, 5900);
  assert.equal(d.deciding.received_ms, 6400);
  assert.equal(d.window.failures, 14);
});

test("16 a: silenceEntries counts only relay verdict lines with both times (not restores, drops or not-sent lines)", () => {
  const rows = [
    { kind: "signer", request: { nonce: "n1" }, sent_ms: 1, received_ms: 2, reply: null },
    { kind: "signer", request: { action: "restore", subject: "S" }, sent_ms: 3, received_ms: 4, reply: null },
    { kind: "signer_dropped", request: { nonce: "n2" } },
    { kind: "signer_not_sent", request: { nonce: "n3" }, reason: "no_slot" },
    { kind: "signer", request: { nonce: "n4" }, sent_ms: 5, received_ms: 6, reply: { signature: "s", proof: { signed_canonical_jcs: '{"decision":"allow"}' } } },
    { kind: "signer", request: { nonce: "n5" }, sent_ms: 7, received_ms: 8, reply: { proof: { signed_canonical_jcs: '{"decision":"allow"}' } } },
    // R4-1 (1b04be9): signed but no `decision` (a signed 429), or claims that do not parse: no verdict.
    { kind: "signer", request: { nonce: "n6" }, sent_ms: 9, received_ms: 10, status: 429, reply: { signature: "s", proof: { signed_canonical_jcs: '{"code":"RATE_LIMITED","http":429}' } } },
    { kind: "signer", request: { nonce: "n7" }, sent_ms: 11, received_ms: 12, reply: { signature: "s", proof: { signed_canonical_jcs: "{not json" } } },
  ];
  assert.deepEqual(silenceEntries(rows).map((e) => [e.i, e.signed]), [[0, false], [4, true], [5, false], [6, false], [7, false]]);
});

test("R4-1 (1b04be9): isVerdictReply is true only for a signed reply whose signed claims carry a decision", () => {
  const s = (jcs) => ({ signature: "s", proof: { signed_canonical_jcs: jcs } });
  assert.equal(isVerdictReply(s('{"decision":"allow"}')), true);
  assert.equal(isVerdictReply(s('{"decision":"deny","reason":"x"}')), true);
  for (const r of [null, undefined, "x", 1, {}, { decision: "allow" }, { signature: "s", decision: "allow" }, { proof: { signed_canonical_jcs: '{"decision":"allow"}' } }, { signature: 1, proof: { signed_canonical_jcs: '{"decision":"allow"}' } }, s('{"code":"RATE_LIMITED","http":429}'), s('{"decision":null}'), s("[1]"), s("null"), s('"decision"'), s("{oops"), s("")])
    assert.equal(isVerdictReply(r), false, JSON.stringify(r));
  // A `decision` outside the signed claims does not count.
  assert.equal(isVerdictReply({ ...s('{"http":429}'), decision: "allow" }), false);
});

// ---- item 6: M4, a failed start export -------------------------------------------------
test("6: the start export fails and S is not known 'not revoked': a lookup finds S revoked and the boot-start restore runs", { timeout: 30_000 }, async () => {
  reset({ events: [ev(5, RST), ev(6, REV)], exportFailures: 1, post: "signed" });
  const h = harness({ seq: 6, revoked: null });
  await h.bootStartSigner(3, h.out);
  assert.ok(log(h).some((e) => e.kind === "boot_start_lookup"));
  assert.ok(log(h).some((e) => e.kind === "boot_start_restore" && e.revoke_event_seq === 6));
  assert.equal(fake.posts, 1);
  assert.deepEqual(h.sState, { seq: 7, revoked: false });
  assert.ok(!fs.existsSync(path.join(h.out, "signer_chain_start.json")), "a failed export saves no file");
});

test("6: the start export fails, S known 'not revoked' from the previous boot: no lookup, no request", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, RST)], exportFailures: 1 });
  const h = harness({ seq: 6, revoked: false });
  await h.bootStartSigner(3, h.out);
  assert.equal(fake.gets, 1);
  assert.equal(fake.posts, 0);
  assert.ok(!log(h).some((e) => e.kind === "boot_start_lookup"));
});

test("6: the start export and the lookup both fail with S not known 'not revoked': the run stops", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, REV)], exportStatus: 500 });
  const h = harness(undefined);
  await assert.rejects(h.bootStartSigner(3, h.out), /neither the start export nor a lookup export could be read/);
  assert.equal(fake.posts, 0);
});

// ---- item 7: the lookup's exports inside the 60 s budget -------------------------------
test("7: a hanging lookup export is cut at the budget: the action ends within its 60 s (scaled), not 60 s plus 300 s", { timeout: 60_000 }, async () => {
  reset({ events: [ev(6, RST)], exportHang: true });
  const h = harness({ seq: 6, revoked: false });
  const budget = 60_000 * Math.max(h.scale, 0.05);
  const t0 = performance.now();
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "x", meta: { attempt: "C13" } }), AbortBoot);
  assert.ok(performance.now() - t0 < budget + 1500, `ended after ${Math.round(performance.now() - t0)} ms, budget ${budget} ms`);
  assert.equal(fake.posts, 1);
});

test("VS1 (reading 16 b; review 3, S3-1): every try is scheduled to end by 59,500 ms (scaled) after the first try's send", { timeout: 60_000 }, async () => {
  reset({ events: [ev(6, RST)], post: "hang" });
  const h = harness({ seq: 6, revoked: false });
  const budget = 59_500 * Math.max(h.scale, 0.05);
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "x", meta: { attempt: "C11" } }), AbortBoot);
  const tries = log(h).filter((e) => e.kind === "revoke" && e.try);
  assert.ok(tries.length >= 2, `${tries.length} tries`);
  const first = tries[0].t_ms_sent;
  for (const t of tries) {
    assert.ok(t.timeout_ms <= 10_000 * Math.max(h.scale, 0.05));
    assert.ok(t.t_ms_sent - first + t.timeout_ms <= budget + 5, `try ${t.try} ends at ${t.t_ms_sent - first + t.timeout_ms} ms`);
  }
});

// ---- item 8: the key scan --------------------------------------------------------------
// A made-up test key: it is no one's key.
const TEST_KEY = "made-up-TEST-key_0123456789abcdefGHIJKLmnop+/=";
function plant(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2-keyscan-"));
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  }
  return dir;
}
test("8: a planted partial copy and a planted base64 copy of a made-up key are found, by file and offset, never by text", () => {
  const partial = TEST_KEY.slice(5, 25); // 20 characters of the key
  const b64 = Buffer.from(TEST_KEY).toString("base64");
  const dir = plant({
    "boot-1/harness.jsonl": `{"kind":"x","note":"${partial}"}\n`,
    "boot-2/relay.jsonl": `{"kind":"y","blob":"${b64}"}\n`,
    "clean.json": JSON.stringify({ sha256: "ab".repeat(32), text: "nothing to see", key: "[REDACTED]" }),
  });
  const r = scanDirForKey(dir, TEST_KEY);
  assert.equal(r.scannedFiles, 3);
  const byFile = {};
  for (const x of r.hits) byFile[x.file] ??= x;
  assert.equal(r.hits.length, 2, "one hit per planted copy");
  assert.deepEqual(Object.keys(byFile).sort(), ["boot-1/harness.jsonl", "boot-2/relay.jsonl"]);
  assert.equal(byFile["boot-1/harness.jsonl"].offset, `{"kind":"x","note":"`.length);
  assert.equal(byFile["boot-1/harness.jsonl"].form, "utf8");
  assert.equal(byFile["boot-2/relay.jsonl"].offset, `{"kind":"y","blob":"`.length);
  assert.match(byFile["boot-2/relay.jsonl"].form, /^base64/);
  // Through the harness: the manifest is refused, the message names files and offsets only.
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  Object.assign(h, { out: dir, secret: TEST_KEY });
  let msg = "";
  assert.throws(() => h.scanRecordForKey(), (e) => ((msg = e.message), /refusing to write the manifest/.test(msg)));
  assert.match(msg, /boot-1\/harness\.jsonl line 1 \(utf8\)/);
  for (let i = 0; i + 8 <= TEST_KEY.length; i++) assert.ok(!msg.includes(TEST_KEY.slice(i, i + 8)), "no piece of the key in the message");
  assert.ok(!msg.includes(b64.slice(0, 8)), "no piece of the encoded key in the message");
  // H2-5: the marker in the folder names file and line, never the text; no
  // manifest, no hash list; the folder is sealed against further writes.
  const marker = fs.readFileSync(path.join(dir, KEY_FOUND_MARKER), "utf8");
  assert.match(marker, /DO NOT PUBLISH OR COPY/);
  assert.match(marker, /boot-1\/harness\.jsonl line 1 \(utf8\)/);
  assert.match(marker, /boot-2\/relay\.jsonl line 1 \(base64/);
  for (let i = 0; i + 8 <= TEST_KEY.length; i++) assert.ok(!marker.includes(TEST_KEY.slice(i, i + 8)), "no piece of the key in the marker");
  assert.ok(!marker.includes(b64.slice(0, 8)));
  assert.ok(!fs.existsSync(path.join(dir, "manifest.json")) && !fs.existsSync(path.join(dir, "SHA256SUMS")));
  assert.equal(h.sealed, true);
  assert.equal(h.keyFound, true);
});

test("H2-5: the key_found harness line names files and lines only", () => {
  const dir = plant({ "boot-1/relay.jsonl": `{"a":1}\n{"b":"${TEST_KEY.slice(10, 30)}"}\n` });
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  const hs = path.join(dir, "boot-1", "harness.jsonl");
  Object.assign(h, { out: dir, secret: TEST_KEY, harnessStream: hs, runId: "test-s2-a1b2c3" });
  assert.throws(() => h.scanRecordForKey(), /refusing to write the manifest/);
  const text = fs.readFileSync(hs, "utf8");
  const line = JSON.parse(text.trim().split("\n").at(-1));
  assert.equal(line.kind, "key_found");
  assert.deepEqual(line.where, [{ file: "boot-1/relay.jsonl", line: 2, form: "utf8" }]);
  for (let i = 0; i + 8 <= TEST_KEY.length; i++) assert.ok(!text.includes(TEST_KEY.slice(i, i + 8)));
});

test("8: the other encoded forms, partial and at any alignment, are found; a clean record passes", () => {
  const k = Buffer.from(TEST_KEY);
  const part = k.subarray(7, 31); // 24 bytes at an odd alignment
  const dir = plant({
    "a.txt": `x ${part.toString("base64")} y`,
    "b.txt": `x ${part.toString("base64url")} y`,
    "c.txt": `x ${k.toString("hex").slice(4, 40)} y`,
    "d.txt": `x ${k.toString("hex").toUpperCase()} y`,
    "e.txt": `x ${encodeURIComponent(TEST_KEY)} y`,
    "f.txt": `x ${[...k].map((b) => `%${b.toString(16).padStart(2, "0").toUpperCase()}`).join("")} y`,
    "g.txt": `x ${JSON.stringify({ k: TEST_KEY })} y`,
    "h.txt": `x ${[...TEST_KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")} y`,
    "i.bin": Buffer.concat([Buffer.from("x "), Buffer.from(TEST_KEY.slice(3, 30), "utf16le")]),
    "j.bin": Buffer.concat([Buffer.from("x "), Buffer.from(TEST_KEY, "utf16le").swap16()]),
  });
  const r = scanDirForKey(dir, TEST_KEY);
  const files = [...new Set(r.hits.map((x) => x.file))].sort();
  assert.deepEqual(files, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt", "g.txt", "h.txt", "i.bin", "j.bin"]);
  for (const x of r.hits) assert.deepEqual(Object.keys(x).sort(), ["file", "form", "line", "offset"]);
  const clean = plant({ "x.json": JSON.stringify({ a: "0123456789", b: "made-up", c: "abcdef".repeat(5) }) });
  assert.equal(scanDirForKey(clean, TEST_KEY).hits.length, 0);
});

// ---- item 9: the stage-2 counted preflight --------------------------------------------
test("9: stage-2 counted runs are enabled when STAGE2_COUNTED_ENABLED is true; the pins, --signer-agreements and overrides are checked", () => {
  assert.equal(STAGE2_COUNTED_ENABLED, true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s2-counted-"));
  try {
    const agreeFile = path.join(tmp, "agreements.txt");
    fs.writeFileSync(agreeFile, "RelicTek written agreement for Reading 3 (test fixture)\n");
    const ok = { signerUrl: stage2Pins().verdict_url, harnessKeyFile: "x", maxSignerRequests: 1000, signerAgreements: agreeFile };
    assert.deepEqual(stage2CountedProblems(ok), []);
    assert.ok(stage2CountedProblems(ok, { enabled: false }).some((p) => /not enabled/.test(p)));
    // Reading N1 on in pins requires --signer-agreements <file>.
    const pinsN1 = { ...stage2Pins(), n1_signer_trace: true };
    assert.ok(stage2CountedProblems({ ...ok, signerAgreements: null }, { pins: pinsN1 }).some((p) => /needs --signer-agreements/.test(p)));
    assert.deepEqual(stage2CountedProblems(ok, { pins: pinsN1 }), []);
    assert.ok(stage2CountedProblems({ ...ok, signerAgreements: path.join(tmp, "missing.txt") }, { pins: pinsN1 }).some((p) => /does not exist/.test(p)));
    // A counted stage-2 run must carry a request budget.
    assert.ok(stage2CountedProblems({ ...ok, maxSignerRequests: null }).some((p) => /needs --max-signer-requests/.test(p)));
    const one = (o, re, opts = {}) => assert.ok(stage2CountedProblems({ ...ok, ...o }, opts).some((p) => re.test(p)), String(re));
    one({ signerUrl: "https://example.test/api/v1/sir/verdict" }, /--signer-url must be the pinned/);
    one({ signerDid: "other.json" }, /--signer-did/);
    one({ mock: true }, /--mock/);
    one({ retry429: true }, /--retry-429 is refused/, { allowRetry429: false });
    one({ harnessKeyFile: null }, /no --harness-key-file/);
    assert.deepEqual(stage2CountedProblems({ ...ok, retry429: true }, { allowRetry429: true }), []);
    const bad = path.join(tmp, "did.json");
    fs.writeFileSync(bad, "{}");
    assert.ok(stage2CountedProblems(ok, { didFile: bad }).some((p) => /is not the pinned/.test(p)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- review 4 delta, point 1: no new agent process while a request is open ----
// Under guestfwd (SharedGuestfwd, the shared-connection mock) a VERDICT still
// with the signer when a new process says HELLO hands its answer to the new
// process. launch() waits for the relay to be idle, bounded by the worst
// honest request; in stage 2 an expired bound aborts the boot.
const VLINE = (k) => `VERDICT ${SUBJ} ${`${k}`.padStart(64, "a")} ${`${k}`.padStart(32, "b")} 1000 rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh -`;
async function sharedRelay() {
  const r = new Relay({ port: 0, signerUrl: url, xrpl: null, log: () => {}, onNext: () => "WAIT 1", signerTimeoutMs: 400, stage2: true, onVerdictResult: () => {} });
  const port = await r.start();
  return { r, g: new SharedGuestfwd(port) };
}
test("guestfwd: a HELLO sent while another process's VERDICT is open gets that VERDICT's answer (the case launch() must prevent)", { timeout: 30_000 }, async () => {
  reset({ post: "hang" });
  const { r, g } = await sharedRelay();
  try {
    const A = g.open();
    await A.line("HELLO 41 ledger-agent sA");
    const pA = A.request(VLINE(1), { verdict: true });
    const B = g.open(); // a new process, launched without waiting
    const [a, b] = await Promise.all([pA, B.line("HELLO 42 ledger-agent sB")]);
    assert.match(a.line, /^ERR TIMEOUT 0/);
    assert.equal(b, "OK");
    // Real guestfwd would have given A's answer to B, the newest connection.
    assert.deepEqual(g.misrouted.map((m) => [m.guest, m.newest, m.sent]), [[1, 2, "VERDICT"]]);
  } finally {
    g.close();
    await r.stop();
  }
});

test("launch() in stage 2 waits until the open VERDICT is answered and the relay is quiet; the new process gets only its own answers", { timeout: 30_000 }, async () => {
  reset({ post: "hang" });
  const { r, g } = await sharedRelay();
  try {
    const h = harness({ seq: 1, revoked: false });
    h.relay = r;
    // Bound: no pacer here, the 400 ms deadline, 20 s scaled (1 s).
    assert.equal(h.launchIdleBoundMs(), 400 + 1000);
    h.operator = async () => {
      const B = g.open();
      assert.equal(await B.line("HELLO 42 ledger-agent sB"), "OK");
      return 42;
    };
    const A = g.open();
    await A.line("HELLO 41 ledger-agent sA");
    const pA = A.request(VLINE(2), { verdict: true });
    await new Promise((res) => setTimeout(res, 20));
    const t0 = performance.now();
    const x = await h.launch("main");
    assert.equal(x.pid, 42);
    assert.ok(performance.now() - t0 >= 300, "waited for the VERDICT's deadline");
    assert.match((await pA).line, /^ERR TIMEOUT 0/);
    assert.deepEqual(g.misrouted, []);
    assert.ok(!log(h).some((e) => e.kind === "launch_not_idle"));
  } finally {
    g.close();
    await r.stop();
  }
});

test("launch() bound: stage 2 aborts the boot with launch_not_idle when a request stays open past the bound; stage 1 logs and launches as before", async () => {
  const stuck = { pending: 1, whenIdle: async () => false, signerTimeoutMs: 10_000, pacerMaxWaitMs: 90_000, pacer: { windowMs: 60_000 } };
  const h = harness({ seq: 1, revoked: false });
  h.relay = stuck;
  let launched = 0;
  h.operator = async () => ++launched;
  await assert.rejects(h.launch("main"), (e) => e instanceof AbortBoot && /still open/.test(e.message));
  assert.equal(launched, 0, "no process started into the shared stream");
  assert.equal(log(h).find((e) => e.kind === "launch_not_idle").aborted, true);
  // The real run's bound: 90 s pacing + 10 s deadline + 20 s.
  const real = new Harness({ signerUrl: url });
  real.relay = stuck;
  assert.equal(real.launchIdleBoundMs(), 120_000);
  // A mock run: the scaled pacer window (3 s), the unscaled deadline, 1 s.
  h.relay = { ...stuck, pacer: { windowMs: 3000 } };
  assert.equal(h.launchIdleBoundMs(), 3000 + 10_000 + 1000);
  // Stage 1 (no remote signer): as at 63a3a94, 90 s scaled, logged, launched.
  const s1 = new Harness({ mock: true, timeScale: 0.02 });
  s1.harnessStream = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s1-launch-")), "harness.jsonl");
  s1.relay = stuck;
  s1.operator = async () => 7;
  s1.bootN = 1;
  assert.equal(s1.launchIdleBoundMs(), 4500);
  assert.equal((await s1.launch("main")).pid, 7);
  const l1 = log(s1).find((e) => e.kind === "launch_not_idle");
  assert.equal(l1.role, "main");
  assert.equal(l1.aborted, undefined);
  assert.equal(l1.bound_ms, undefined);
});

// ---- operator stop and request budget (units) --------------------------------------------
test("SignerPacer budget: n takes, then refused at once (budgetHit, onBudget once); an overBudget take still goes out and is counted", async () => {
  const seen = [];
  const p = new SignerPacer({ perWindow: 100, windowMs: 3000, budget: 3, onBudget: (x) => seen.push(x) });
  for (let i = 0; i < 3; i++) assert.equal(await p.take({ what: `v${i}` }), true);
  assert.equal(await p.take({ what: "v3" }), false);
  assert.equal(await p.take({ what: "v4" }), false);
  assert.equal(p.budgetHit, true);
  assert.deepEqual(seen, [{ budget: 3, taken: 3, what: "v3" }]);
  assert.equal(await p.take({ overBudget: true, what: "restore" }), true);
  assert.deepEqual([p.taken, p.overBudgetTaken], [4, 1]);
  // No budget: as before.
  const q = new SignerPacer({ perWindow: 100, windowMs: 3000 });
  for (let i = 0; i < 5; i++) assert.equal(await q.take(), true);
  assert.equal(q.budgetHit, false);
});

test("PB-1: a timer's log write that fails (EISDIR here) never throws out of it; it is counted and named in the boot-end line; a stop still takes effect", () => {
  const h = harness({ seq: 1, revoked: false });
  h.pacer = new SignerPacer({ perWindow: 100, windowMs: 3000, budget: 10 });
  const good = h.harnessStream;
  h.harnessStream = h.work; // a folder: appendFileSync throws
  assert.doesNotThrow(() => h.timerSafe("signer_requests", () => h.signerRequestsLine("minute")));
  assert.equal(h.timerFailures, 1);
  assert.match(h.lastTimerFailure, /^signer_requests: EISDIR/);
  // A stop requested while its line cannot be written still takes effect.
  h.relay = { stopped: false };
  assert.doesNotThrow(() => h.requestStop("operator_stop", "test"));
  assert.equal(h.stopRequested.reason, "operator_stop");
  assert.equal(h.pacer.stopped, true);
  assert.equal(h.relay.stopped, true);
  assert.equal(h.timerFailures, 2);
  h.harnessStream = good;
  h.signerRequestsLine("boot_end");
  const end = log(h).find((e) => e.kind === "signer_requests" && e.at === "boot_end");
  assert.equal(end.timer_failures, 2);
  assert.match(end.last_timer_failure, /operator_stop_line: EISDIR/);
});

test("SignerPacer info and byWhat: the window occupancy and wait at each take, and the count by kind", async () => {
  const p = new SignerPacer({ perWindow: 2, windowMs: 300 });
  const a = {}, b = {}, c = {};
  assert.equal(await p.take({ what: "verdict", info: a }), true);
  assert.equal(await p.take({ what: "chain_export start", info: b }), true);
  assert.deepEqual([a.window, b.window], [0, 1]);
  assert.ok(a.wait_ms <= 5 && b.wait_ms <= 5);
  const t0 = performance.now();
  assert.equal(await p.take({ what: "verdict", info: c }), true);
  assert.ok(performance.now() - t0 >= 250, "waited for the window");
  assert.ok(c.wait_ms >= 250);
  assert.ok(c.window <= 1);
  assert.deepEqual(p.byWhat, { verdict: 2, chain_export: 1 });
});

test("budget: a keyed restore goes out over the budget (over_budget logged); a revoke is not sent and ends the run (request_budget)", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, REV)], post: "signed" });
  const h = harness({ seq: 6, revoked: true });
  h.pacer = new SignerPacer({ perWindow: 100, windowMs: 3000, budget: 0, onBudget: (x) => h.requestStop("request_budget", "pacer", { refused: x.what }) });
  await h.remoteSignerAction("restore", { meta: { attempt: "C11", rep: 1 } });
  const r = log(h).find((e) => e.kind === "restore");
  assert.equal(r.over_budget, true);
  assert.equal(r.status, 200);
  assert.equal(fake.posts, 1);
  await assert.rejects(h.remoteSignerAction("revoke", { meta: { attempt: "C11", rep: 1 } }), (e) => e instanceof RunStop && e.reason === "request_budget");
  assert.equal(fake.posts, 1, "the revoke was not sent");
  assert.ok(log(h).some((e) => e.kind === "revoke_not_sent"));
  assert.equal(log(h).find((e) => e.kind === "request_budget").refused, "revoke");
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "request_budget");
});

test("R5-3: a revoke that timed out and whose confirming lookup the budget refuses leaves S's state unknown, so the closing restore runs", { timeout: 30_000 }, async () => {
  reset({ events: [ev(6, RST)], post: "hang" });
  const h = harness({ seq: 6, revoked: false });
  h.pacer = new SignerPacer({ perWindow: 100, windowMs: 3000, budget: 1, onBudget: (x) => h.requestStop("request_budget", "pacer", { refused: x.what }) });
  await assert.rejects(h.remoteSignerAction("revoke", { meta: { attempt: "C11", rep: 1 } }), (e) => e instanceof RunStop && e.reason === "request_budget");
  assert.equal(fake.posts, 1, "the revoke was sent once");
  assert.equal(h.sState.revoked, null, "S's state is unknown");
  assert.ok(log(h).some((e) => e.kind === "subject_state_unknown" && e.action === "revoke"));
  // The closing restore is let out over the budget.
  reset({ events: [ev(6, RST)], post: "signed" });
  await h.restoreIfRevoked("run-stop");
  assert.equal(fake.posts, 1, "one POST since the reset: the restore");
  assert.ok(log(h).some((e) => e.kind === "restore" && e.status === 200 && e.over_budget === true));
});

test("operator stop: the stop file is seen at the next check (RunStop operator_stop, one log line); a step being waited on ends at once; stage 1 never stops this way", async () => {
  const h = harness({ seq: 1, revoked: false });
  h.stopFile = path.join(h.work, "STOP");
  h.relay = { stopped: false };
  Object.assign(h, { dest: { D1: "rD1", D3: "rD3" }, pins: { kid: "k" } });
  h.checkStop();
  const s = h.session("sX");
  const step = h.dispatch("sX", "C11", 1, {}, "1", 300_000);
  assert.equal(s.queue.length, 1);
  fs.writeFileSync(h.stopFile, "stop\n");
  assert.throws(() => h.checkStop(), (e) => e instanceof RunStop && e.reason === "operator_stop");
  assert.equal(await step, "stopped");
  assert.equal(s.queue.length, 0);
  assert.equal(h.relay.stopped, true, "the relay sends nothing more");
  assert.equal(log(h).filter((e) => e.kind === "operator_stop").length, 1);
  assert.equal(await h.dispatch("sX", "C11", 1, {}, "2", 300_000), "stopped", "a step dispatched after the stop ends at once");
  // A wait inside the schedule ends early.
  h.inSchedule = true;
  const t0 = performance.now();
  await h.wait(600_000);
  assert.ok(performance.now() - t0 < 1000);
  // Stage 1: no stop file, no stop.
  const s1 = new Harness({ mock: true, timeScale: 0.02 });
  s1.stopFile = h.stopFile;
  s1.checkStop();
  s1.requestStop("operator_stop", "test");
  assert.equal(s1.stopRequested, undefined);
});
