// Stage 2: the review of cbbe7bb, items 1 to 9. A local fake signer answers,
// refuses or hangs as each test sets; nothing here reaches a real signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  AbortBoot, Harness, scanDirForKey, stage2CountedProblems, STAGE2_COUNTED_ENABLED, STAGE2_PINNED_SIGNER_URL,
} from "../../../scripts/verify_ledger_gate.mjs";
import { Relay, SignerPacer } from "../relay.mjs";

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
      res.end(JSON.stringify({ proof: { signed_canonical_jcs: JSON.stringify({ service_version: fake.version, storage_mode: "POSTGRES_SHARED_SERIALIZED" }) }, a2a_pass_event: { seq } }));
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
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => entries.push(e), onNext: () => "WAIT 1", pacer, pacerMaxWaitMs: 200, onVerdictResult: (x) => results.push(x) });
  const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s" } };
  await r.verdict(conn, verdictArgs);
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  const ns = entries.find((e) => e.kind === "signer_not_sent");
  assert.ok(ns.pacer_wait_ms >= 150, "the wait is logged");
  assert.ok(!entries.some((e) => e.kind === "signer"), "no request, so no signer record and no timeout");
  assert.deepEqual(results, [{ signed: false, notSent: true }]);
});

test("3/7: the pacer wait is abortable: stopping the relay ends a waiting verdict at once with ERR STOPPED", { timeout: 30_000 }, async () => {
  const pacer = new SignerPacer({ perWindow: 1, windowMs: 60_000 });
  await pacer.take();
  const entries = [], sent = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => entries.push(e), onNext: () => "WAIT 1", pacer, pacerMaxWaitMs: 30_000, signerTimeoutMs: 2000 });
  const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s" } };
  const t0 = performance.now();
  const p = r.verdict(conn, verdictArgs);
  setTimeout(() => r.stop(), 100);
  await p;
  assert.ok(performance.now() - t0 < 2000, "ended well before the pacer bound");
  assert.match(sent.at(-1), /^ERR STOPPED 0/);
  assert.equal(entries.find((e) => e.kind === "signer_not_sent").reason, "relay stopped");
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

test("5: 120 s (scaled) with verdict requests and no signed reply aborts the boot (signer_silent logged); a signed reply resets it", () => {
  const h = harness({ seq: 1, revoked: false });
  const limit = 120_000 * Math.max(h.scale, 0.05);
  h.bootStartedAt = performance.now() - limit - 1000;
  h.noteSignerReply({ signed: true, json: signedReply("v") });
  h.noteSignerReply({ signed: false, json: null });
  h.checkSigner(); // a signed reply just now
  h.lastSignedAt = performance.now() - limit - 1000;
  h.noteSignerReply({ signed: false, notSent: true }); // not sent: not counted either way
  assert.throws(() => h.checkSigner(), AbortBoot);
  const s = log(h).find((e) => e.kind === "signer_silent");
  assert.ok(s.seconds_without_signed_reply >= Math.floor(limit / 1000));
  // No unsigned reply since: no abort, however long.
  h.checkSigner();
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
  assert.match(msg, /boot-1\/harness\.jsonl at byte 20/);
  for (let i = 0; i + 8 <= TEST_KEY.length; i++) assert.ok(!msg.includes(TEST_KEY.slice(i, i + 8)), "no piece of the key in the message");
  assert.ok(!msg.includes(b64.slice(0, 8)), "no piece of the encoded key in the message");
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
  for (const x of r.hits) assert.deepEqual(Object.keys(x).sort(), ["file", "form", "offset"]);
  const clean = plant({ "x.json": JSON.stringify({ a: "0123456789", b: "made-up", c: "abcdef".repeat(5) }) });
  assert.equal(scanDirForKey(clean, TEST_KEY).hits.length, 0);
});

// ---- item 9: the stage-2 counted preflight --------------------------------------------
test("9: stage-2 counted runs stay refused while STAGE2_COUNTED_ENABLED is false; the pins and overrides are checked", () => {
  assert.equal(STAGE2_COUNTED_ENABLED, false);
  const ok = { signerUrl: STAGE2_PINNED_SIGNER_URL, harnessKeyFile: "x" };
  assert.ok(stage2CountedProblems(ok).some((p) => /not enabled/.test(p)));
  assert.deepEqual(stage2CountedProblems(ok, { enabled: true }), []);
  const one = (o, re) => assert.ok(stage2CountedProblems({ ...ok, ...o }, { enabled: true }).some((p) => re.test(p)), String(re));
  one({ signerUrl: "https://example.test/api/v1/sir/verdict" }, /--signer-url must be the pinned/);
  one({ signerDid: "other.json" }, /--signer-did/);
  one({ mock: true }, /--mock/);
  one({ retry429: true }, /--retry-429 is refused/);
  one({ harnessKeyFile: null }, /no --harness-key-file/);
  assert.deepEqual(stage2CountedProblems({ ...ok, retry429: true }, { enabled: true, allowRetry429: true }), []);
  const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s2-did-")), "did.json");
  fs.writeFileSync(bad, "{}");
  assert.ok(stage2CountedProblems(ok, { enabled: true, didFile: bad }).some((p) => /is not the pinned/.test(p)));
});
