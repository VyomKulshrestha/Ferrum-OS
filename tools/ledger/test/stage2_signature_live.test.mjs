// Stage 2, amendment reading 15 (live part): every signed reply the relay
// carries, and every signed revoke or restore receipt, is checked against the
// pinned Ed25519 key with the offline verifier's verifyEnvelope (ML-DSA-87
// left to the offline verifier). A reply with one flipped byte in its signed
// text ends the run as `signature_invalid` and the run is sealed; a good reply
// does not. Also: the relay's `signer_overlap` line when two verdict requests
// are in flight at once. Test keys only; nothing here reaches a real signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, RunStop, runHarness } from "../../../scripts/verify_ledger_gate.mjs";
import { pinsFromDid, signEnvelope } from "../envelope.mjs";
import { Relay } from "../relay.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { runGuarded } from "../testlib/dryrun_guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-sig-"));
const keysPath = path.join(REPO, "target", "stage2-test-keys", `keys-sig-${process.pid}.json`);
const didFile = path.join(tmp, "did.json");
const out = path.join(REPO, "target", "ledger-runs", "test-stage2-sig");
let keys, pins, mock, proxy, runErr = null;
const flip = (s) => {
  const i = s.indexOf("testnet");
  return i >= 0 ? `${s.slice(0, i)}T${s.slice(i + 1)}` : `${s.slice(0, 2)}${s[2] === "a" ? "b" : "a"}${s.slice(3)}`;
};

before(async () => {
  fs.mkdirSync(path.dirname(keysPath), { recursive: true });
  keygen({ keysFile: keysPath, didOut: didFile, force: true });
  keys = loadKeys(keysPath);
  pins = pinsFromDid(JSON.parse(fs.readFileSync(didFile, "utf8")));
  // The stage-2 mock behind a proxy that flips one byte of the signed text of
  // the first verdict reply (a request without `action`).
  // The mock signer reads the dry run's own mock ledger (no fixed 1e9 index).
  let ledger = null;
  mock = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, normaliseAmounts: true });
  const mockOrigin = `http://127.0.0.1:${await mock.listen(0)}`;
  let flipped = false;
  proxy = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers["content-length"];
      const r = await fetch(`${mockOrigin}${req.url}`, { method: req.method, headers, body: req.method === "POST" ? body : undefined });
      let text = await r.text();
      if (req.method === "POST" && !flipped) {
        try {
          const q = JSON.parse(body);
          const j = JSON.parse(text);
          // Only a relay verdict for S (arm A's subject is S-arma and arm A
          // is not checked live).
          if (!("action" in q) && q.subject === "ferrum-s2-test-s2sig-0a1b2c-agent" && j?.proof?.signed_canonical_jcs) {
            j.proof.signed_canonical_jcs = flip(j.proof.signed_canonical_jcs);
            text = JSON.stringify(j);
            flipped = true;
          }
        } catch {}
      }
      const h = {};
      for (const [k, v] of r.headers) if (!["content-length", "transfer-encoding", "content-encoding", "connection"].includes(k)) h[k] = v;
      res.writeHead(r.status, h);
      res.end(text);
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const keyFile = path.join(tmp, "harness_key.txt");
  fs.writeFileSync(keyFile, `${keys.harnessKey}\n`);
  try {
    // The run stops at boot 1's first relay verdict for S: 600 s is ample; a
    // hang past it prints the log tails (testlib/dryrun_guard.mjs).
    await runGuarded(() => runHarness({
      mock: true, runId: "test-s2sig-0a1b2c", out, boots: 2, reps: 1, c1Extra: 0, timeScale: 0.02, armAReps: 1,
      signerUrl: `http://127.0.0.1:${proxy.address().port}/api/v1/sir/verdict`, harnessKeyFile: keyFile, signerDid: didFile,
      onMockLedger: (l) => (ledger = l),
    }), {
      out, limitMs: 600_000, label: "stage2_signature_live dry run", redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"),
      cleanup: async () => {
        proxy?.closeAllConnections?.();
        proxy?.close();
        await mock?.close();
      },
      expected: (e) => e instanceof RunStop,
    });
  } catch (e) {
    runErr = e;
  }
}, { timeout: 660_000 });
after(() => {
  proxy?.closeAllConnections?.();
  proxy?.close();
  return mock?.close();
});

const claims = () => ({ decision: "allow", mode: "testnet", amount_drops: "1000", nonce: "ab".repeat(16), payment_hash: "cd".repeat(32), subject: "S", service_version: "standin-1.0.0", storage_mode: "FILE_APPEND_SERIALIZED", kid: pins.kid });
const signed = () => signEnvelope(claims(), keys, { kid: pins.kid, pqcKid: pins.pqcKid, issuedAt: "2026-12-06T10:00:00Z", expiresAt: "2026-12-06T10:02:00Z" });
function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2-sig-unit-"));
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict" });
  Object.assign(h, { pins, out: dir, harnessStream: path.join(dir, "harness.jsonl") });
  return h;
}
const log = (h) => (fs.existsSync(h.harnessStream) ? fs.readFileSync(h.harnessStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

test("a good signed reply passes the live Ed25519 check; the scope line (ML-DSA-87 left to the offline verifier) is written once", () => {
  const h = harness();
  const g = signed();
  assert.equal(h.checkReplySignature({ json: g, replyText: JSON.stringify(g), sentMs: 1, receivedMs: 2, request: { nonce: "n" } }, "relay"), true);
  assert.equal(h.checkReplySignature({ json: g, replyText: JSON.stringify(g) }, "revoke"), true);
  h.checkSigner();
  const scope = log(h).filter((e) => e.kind === "signature_check_scope");
  assert.equal(scope.length, 1);
  assert.match(scope[0].mldsa87, /offline verifier/);
  assert.ok(!log(h).some((e) => e.kind === "signature_invalid"));
});

test("one flipped byte in the signed text: signature_invalid logged (request, times, reply SHA-256, never the key file) and the run ends", () => {
  const h = harness();
  const b = signed();
  b.proof.signed_canonical_jcs = flip(b.proof.signed_canonical_jcs);
  const text = JSON.stringify(b);
  assert.equal(h.checkReplySignature({ json: b, replyText: text, sentMs: 10, receivedMs: 20, request: { nonce: "n1", payment_hash: "p1", subject: "S" } }, "relay"), false);
  const e = log(h).find((x) => x.kind === "signature_invalid");
  assert.equal(e.where, "relay");
  assert.equal(e.request.nonce, "n1");
  assert.equal(e.sent_ms, 10);
  assert.equal(e.received_ms, 20);
  assert.equal(e.reply_sha256, crypto.createHash("sha256").update(text).digest("hex"));
  assert.match(e.errors.join(" "), /Ed25519 signature does not verify/);
  const all = fs.readFileSync(h.harnessStream, "utf8");
  assert.ok(!all.includes(keysPath) && !all.includes(path.basename(keysPath)), "the key file is never named");
  assert.throws(() => h.checkSigner(), (x) => x instanceof RunStop && x.reason === "signature_invalid");
});

test("a dry run whose first verdict reply has one flipped byte stops with signature_invalid and is sealed", () => {
  assert.ok(runErr, "the run did not stop");
  assert.ok(runErr instanceof RunStop, String(runErr?.message));
  assert.equal(runErr.reason, "signature_invalid");
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(m.stopped.reason, "signature_invalid");
  assert.equal(m.stopped.boot, 1);
  assert.ok(fs.existsSync(path.join(out, "SHA256SUMS")));
  const h1 = fs.readFileSync(path.join(out, "boot-1", "harness.jsonl"), "utf8");
  assert.equal((h1.match(/"kind":"signature_invalid"/g) ?? []).length, 1);
  assert.equal((h1.match(/"kind":"signature_check_scope"/g) ?? []).length, 1);
});

test("signer_overlap: a verdict request sent while another is open is logged; sequential requests are not", { timeout: 30_000 }, async () => {
  const slow = http.createServer((q, s) => {
    q.resume();
    q.on("end", () => setTimeout(() => {
      s.writeHead(429, { "content-type": "application/json" });
      s.end('{"error":"RATE_LIMITED"}');
    }, 300));
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  const rows = [];
  const r = new Relay({ signerUrl: `http://127.0.0.1:${slow.address().port}/api/v1/sir/verdict`, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true });
  const conn = (id, session) => ({ id, sock: { destroyed: false, write: () => {} }, hello: { session, pid: id } });
  const args = (n) => ["S", "a".repeat(64), n.padStart(32, "0"), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
  await r.verdict(conn(1, "a"), args("1"));
  await r.verdict(conn(1, "a"), args("2"));
  assert.equal(rows.filter((e) => e.kind === "signer_overlap").length, 0, "sequential: no overlap");
  await Promise.all([r.verdict(conn(2, "b"), args("3")), r.verdict(conn(3, "c"), args("4"))]);
  const o = rows.filter((e) => e.kind === "signer_overlap");
  assert.equal(o.length, 1);
  assert.equal(o[0].open.length, 1);
  assert.notEqual(o[0].open[0].nonce, o[0].nonce);
  // Stage 1 (no stage2 option): no such line, as at 63a3a94.
  const rows1 = [];
  const r1 = new Relay({ signerUrl: `http://127.0.0.1:${slow.address().port}/api/v1/sir/verdict`, xrpl: null, log: (e) => rows1.push(e), onNext: () => "WAIT 1" });
  await Promise.all([r1.verdict(conn(4, "d"), args("5")), r1.verdict(conn(5, "e"), args("6"))]);
  assert.equal(rows1.filter((e) => e.kind === "signer_overlap").length, 0);
  slow.closeAllConnections?.();
  slow.close();
});
