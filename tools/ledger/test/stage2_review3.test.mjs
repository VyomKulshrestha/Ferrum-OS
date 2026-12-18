// Review 3 of the stage-2 harness (c7579c2): S3-5 the relay's own errors are
// not signer failures; S3-2 signed replies to an agent's restore are checked;
// S3-6 a stopped relay answers an agent restore ERR NOT_SENT 0. Local fakes
// only; nothing here reaches a real signer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Harness, RunStop } from "../../../scripts/verify_ledger_gate.mjs";
import { Relay, isNetworkError } from "../relay.mjs";

let server, url;
before(async () => {
  // Answers a restore with a signed-looking 401, anything else with a 200.
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const q = JSON.parse(body || "{}");
      const signed = { signature: "c2ln", proof: { signed_canonical_jcs: JSON.stringify({ code: "UNAUTHORIZED_HARNESS_CREDENTIAL", service_version: "v" }) } };
      res.writeHead(q.action === "restore" ? 401 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(signed));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/api/v1/sir/verdict`;
});
after(() => server.closeAllConnections?.() ?? server.close());

const conn = () => {
  const sent = [];
  return { c: { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s", pid: 41 } }, sent };
};
const args = ["ferrum-s2-x-a1b2c3-agent", "a".repeat(64), "b".repeat(32), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"];
const rangeErrorFetch = async () => {
  throw new RangeError('The value of "delay" is out of range. It must be an integer.');
};

test("S3-5: network failures and the relay's own errors are told apart", () => {
  const net = new TypeError("fetch failed");
  net.cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  assert.equal(isNetworkError(net), true);
  assert.equal(isNetworkError(Object.assign(new Error("timed out"), { name: "TimeoutError" })), true);
  assert.equal(isNetworkError(Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" })), true);
  assert.equal(isNetworkError(new RangeError("out of range")), false);
  assert.equal(isNetworkError(new TypeError("Cannot read properties of undefined (reading 'x')")), false);
});

test("S3-5 stage 2: a fetch wrapper that throws a RangeError gives relay_internal_error, no failed signer line, ERR UNREACHABLE 0, and the harness stops the run (RunStop error)", async () => {
  const rows = [], results = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true, fetchImpl: rangeErrorFetch, onVerdictResult: (x) => results.push(x) });
  const { c, sent } = conn();
  await r.verdict(c, args);
  assert.match(sent.at(-1), /^ERR UNREACHABLE 0/);
  const ie = rows.find((e) => e.kind === "relay_internal_error");
  assert.ok(ie);
  assert.equal(ie.name, "RangeError");
  assert.match(ie.message, /out of range/);
  assert.match(ie.stack, /RangeError/);
  assert.ok(!rows.some((e) => e.kind === "signer"), "not a signer request, so the silence rule never sees it");
  assert.equal(results.length, 1);
  assert.ok(results[0].internalError);
  // Through the harness's callback: the run ends with reason "error".
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  h.harnessStream = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s3-5-")), "harness.jsonl");
  h.relay = { signerSilent: false };
  h.silenceList = [];
  // The callback the harness gives its relay (runBoot).
  h.relayVerdictResult(results[0]);
  assert.equal(h.silenceList.length, 0, "not counted by the silence rule");
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "error" && /RangeError/.test(e.message));
});

test("S3-5 stage 1: the same fault keeps the 63a3a94 answer and signer line; the relay_internal_error line is the only addition", async () => {
  const rows = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", fetchImpl: rangeErrorFetch });
  const { c, sent } = conn();
  await r.verdict(c, args);
  assert.match(sent.at(-1), /^ERR UNREACHABLE 0/);
  assert.equal(rows.filter((e) => e.kind === "relay_internal_error").length, 1);
  const s = rows.find((e) => e.kind === "signer");
  assert.equal(s.error, "UNREACHABLE");
  assert.equal(s.status, 0);
});

test("S3-2: a signed reply to an agent's restore through the relay is handed to the harness after the answer is sent", async () => {
  const rows = [], got = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true, onSignerReply: (x, where) => got.push({ x, where, answered: sentRef.length }) });
  const { c, sent } = conn();
  const sentRef = sent;
  await r.restore(c, "ferrum-s2-x-a1b2c3-agent");
  assert.match(sent.at(-1), /^OK 401/);
  assert.equal(got.length, 1);
  assert.equal(got[0].where, "relay-restore");
  assert.equal(got[0].answered, 1, "the guest's answer was sent first");
  assert.equal(got[0].x.request.action, "restore");
  assert.ok(Number.isFinite(got[0].x.sentMs) && Number.isFinite(got[0].x.receivedMs));
});

test("S3-6: a stopped stage-2 relay answers an agent restore ERR NOT_SENT 0 with a signer_not_sent line (action restore)", async () => {
  const rows = [];
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true, signerTimeoutMs: 500 });
  await r.stop();
  const { c, sent } = conn();
  await r.restore(c, "ferrum-s2-x-a1b2c3-agent");
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  const ns = rows.find((e) => e.kind === "signer_not_sent");
  assert.equal(ns.action, "restore");
  assert.equal(ns.reason, "stopped");
  assert.ok(!rows.some((e) => e.kind === "signer"));
});

// ---- delta check of 8e2c437 ----------------------------------------------------------
test("delta 1: a corrupt compressed body (zlib Z_* codes) is a network failure", () => {
  assert.equal(isNetworkError(Object.assign(new Error("incorrect header check"), { code: "Z_DATA_ERROR" })), true);
  const t = new TypeError("terminated");
  t.cause = Object.assign(new Error("unexpected end of file"), { code: "Z_BUF_ERROR" });
  assert.equal(isNetworkError(t), true);
  assert.equal(isNetworkError(Object.assign(new TypeError("x.y is not a function"), { code: "ERR_SOMETHING_ELSE" })), false);
});

test("delta 2: a fault after an agent restore's response arrived keeps the status and the reply on the one signer line (error RELAY_INTERNAL_ERROR); one answer", async () => {
  const rows = [];
  let thrown = false;
  // The first `signer` line cannot be written: a fault of the relay's own side after the response.
  const log = (e) => {
    if (e.kind === "signer" && !thrown) {
      thrown = true;
      throw new Error("disk full (test)");
    }
    rows.push(e);
  };
  const r = new Relay({ signerUrl: url, xrpl: null, log, onNext: () => "WAIT 1", stage2: true });
  const { c, sent } = conn();
  await r.restore(c, "ferrum-s2-x-a1b2c3-agent");
  const s = rows.filter((e) => e.kind === "signer");
  assert.equal(s.length, 1);
  assert.equal(s[0].status, 401);
  assert.equal(s[0].error, "RELAY_INTERNAL_ERROR");
  assert.equal(s[0].reply.signature, "c2ln");
  const ie = rows.find((e) => e.kind === "relay_internal_error");
  assert.equal(ie.reached, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^ERR UNREACHABLE/);
});

test("delta 3: a throwing callback yields exactly one signer line and one answer (restore and verdict); logged as relay_internal_error, run stops", async () => {
  const rows = [];
  const boom = () => {
    throw new TypeError("callback bug (test)");
  };
  const r = new Relay({ signerUrl: url, xrpl: null, log: (e) => rows.push(e), onNext: () => "WAIT 1", stage2: true, onSignerReply: boom, onVerdictResult: boom });
  const a = conn();
  await r.restore(a.c, "ferrum-s2-x-a1b2c3-agent");
  assert.equal(rows.filter((e) => e.kind === "signer").length, 1);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0], /^OK 401/);
  const b = conn();
  await r.verdict(b.c, args);
  assert.equal(rows.filter((e) => e.kind === "signer").length, 2, "one more for the verdict, not two");
  assert.equal(b.sent.length, 1);
  const cb = rows.filter((e) => e.kind === "relay_internal_error" && e.where === "callback");
  assert.equal(cb.length, 2);
  for (const x of cb) assert.equal(x.reached, true);
  assert.match(r.callbackFault, /callback bug/);
  // The harness stops a stage-2 run on it.
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  h.relay = r;
  assert.throws(() => h.checkSigner(), (e) => e instanceof RunStop && e.reason === "error" && /callback/.test(e.message));
});
