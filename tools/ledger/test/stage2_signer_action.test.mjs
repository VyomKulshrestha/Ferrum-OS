// Stage 2: the harness's revoke and restore against a remote signer (review
// of 06853d9). A chain confirmation after a timeout must be S's LAST
// revoke-or-restore event and newer than every one already known; a lookup
// that cannot be read never leads to a keyed retry; the relay, once stopped,
// sends nothing more. A local fake signer answers or hangs as each test sets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AbortBoot, Harness } from "../../../scripts/verify_ledger_gate.mjs";
import { Relay } from "../relay.mjs";

const SUBJ = "ferrum-s2-test-a1b2c3-agent";
const fake = { events: [], post: "hang", posts: 0, exportStatus: 200, chainOnPost: null };
let server, url;
before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET") {
        if (fake.exportStatus !== 200) {
          res.writeHead(fake.exportStatus);
          return res.end("{}");
        }
        res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
        return res.end(JSON.stringify({ format: "TEST_CHAIN", events: fake.events }));
      }
      fake.posts += 1;
      // The request reaches the chain but its reply is lost (when set).
      if (fake.chainOnPost) fake.events.push(fake.chainOnPost(fake.events.length + 1));
      if (fake.post === "hang") return; // never answered
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/api/v1/sir/verdict`;
});
after(() => server.closeAllConnections?.() ?? server.close());

// A keyed harness action's event (his and the stand-in's summaries start
// "Authenticated harness"; review of cbbe7bb, item 1 (a)).
const ev = (seq, type) => ({ seq, actor: SUBJ, event_type: type, event_sha256: `${seq}`.padStart(64, "0"), summary: `Authenticated harness ${type === "SLOQ_SUBJECT_RESTORED" ? "restore" : "revocation"} t-${seq} for ${SUBJ}` });
const REV = "SLOQ_CASCADE_REVOCATION_ISSUED";
const RST = "SLOQ_SUBJECT_RESTORED";
function harness(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2-action-"));
  const h = new Harness({ mock: true, timeScale: 0.02, signerUrl: url });
  Object.assign(h, {
    signerBase: new URL(url).origin, keys: { harnessKey: "k".repeat(32) }, subject: SUBJ, out: dir,
    harnessStream: path.join(dir, "harness.jsonl"), bootN: 2, pacer: null, sState: state,
  });
  return h;
}
const log = (h) => (fs.existsSync(h.harnessStream) ? fs.readFileSync(h.harnessStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reset = (o) => Object.assign(fake, { events: [], post: "hang", posts: 0, exportStatus: 200, chainOnPost: null }, o);

test("C11 rep 2: a timed-out revoke with only rep 1's revoke (and its restore) on the chain is not confirmed; the boot aborts", { timeout: 60_000 }, async () => {
  reset({ events: [ev(5, REV), ev(6, RST)] });
  const h = harness({ seq: 6, revoked: false });
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "c11 rep 2", meta: { attempt: "C11", rep: 2 } }), AbortBoot);
  assert.equal(log(h).filter((e) => /confirmed_by_chain$/.test(e.kind)).length, 0);
  assert.ok(log(h).some((e) => e.kind === "revoke_not_confirmed"));
  assert.equal(h.sState.revoked, null, "S's state is unknown after an unconfirmed revoke");
});

test("the same with the new revoke event on the chain (the reply was lost): confirmed by the chain", { timeout: 60_000 }, async () => {
  reset({ events: [ev(5, REV), ev(6, RST)], chainOnPost: (seq) => ev(seq + 4, REV) });
  const h = harness({ seq: 6, revoked: false });
  const r = await h.remoteSignerAction("revoke", { reason: "c11 rep 2", meta: { attempt: "C11", rep: 2 } });
  assert.equal(r.confirmed_by_chain.event_seq, 7);
  assert.deepEqual(h.sState, { seq: 7, revoked: true });
});

test("a timed-out restore with only an older restore on the chain (S's last event is the known revoke) is not confirmed", { timeout: 60_000 }, async () => {
  reset({ events: [ev(6, RST), ev(7, REV)] });
  const h = harness({ seq: 7, revoked: true });
  await assert.rejects(h.remoteSignerAction("restore", { meta: { attempt: "C11", rep: 2 } }), AbortBoot);
  assert.equal(log(h).filter((e) => /confirmed_by_chain$/.test(e.kind)).length, 0);
});

test("a lookup that cannot be read is retried and never leads to a keyed retry; still unreadable: the boot aborts", { timeout: 60_000 }, async () => {
  reset({ events: [ev(6, RST)], exportStatus: 500 });
  const h = harness({ seq: 6, revoked: false });
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "x", meta: { attempt: "C13" } }), /could not be read/);
  assert.equal(fake.posts, 1, "one keyed request only");
  assert.ok(log(h).filter((e) => e.kind === "chain_export" && e.which === "lookup").length >= 2, "the lookup was retried");
});

test("without a known baseline a lookup comes first; an earlier repetition's event never confirms", { timeout: 60_000 }, async () => {
  reset({ events: [ev(5, REV)] }); // an earlier revoke of S, no restore yet known
  const h = harness(undefined);
  await assert.rejects(h.remoteSignerAction("revoke", { reason: "x", meta: { attempt: "C11", rep: 3 } }), AbortBoot);
  const b = log(h).find((e) => e.kind === "subject_state_baseline");
  assert.equal(b.seq, 5);
  assert.equal(log(h).filter((e) => /confirmed_by_chain$/.test(e.kind)).length, 0);
});

test("a stopped relay sends nothing more: a handler that has not sent answers ERR NOT_SENT 0 (reading 6) and logs signer_not_sent; stop waits for running handlers", { timeout: 30_000 }, async () => {
  const entries = [];
  const sent = [];
  const r = new Relay({ signerUrl: "http://127.0.0.1:1/api/v1/sir/verdict", xrpl: null, log: (e) => entries.push(e), onNext: () => "WAIT 1", signerTimeoutMs: 2000, stage2: true });
  const conn = { id: 1, sock: { destroyed: false, write: (b) => sent.push(b.toString()) }, hello: { session: "s" } };
  // A handler still running when the boot ends: stop() waits for it.
  r.pending = 1;
  setTimeout(() => {
    r.pending = 0;
  }, 300);
  const t0 = performance.now();
  await r.stop();
  assert.ok(performance.now() - t0 >= 280, "stop waited for the running handler");
  await r.verdict(conn, [SUBJ, "a".repeat(64), "b".repeat(32), "1000", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "-"]);
  assert.match(sent.at(-1), /^ERR NOT_SENT 0/);
  assert.equal(entries.find((e) => e.kind === "signer_not_sent")?.reason, "stopped");
  assert.ok(!entries.some((e) => e.kind === "signer"), "no request went to the signer");
});
