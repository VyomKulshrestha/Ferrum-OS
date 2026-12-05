// The relay: every protocol line, malformed and oversized lines, signed
// non-200 replies passed through, the C10 drop window, the B6 alteration.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { MockLedger } from "../mock_ledger.mjs";
import { XrplClient } from "../testnet.mjs";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { Relay, alterAmount, MAX_LINE } from "../relay.mjs";
import { RelayClient } from "../agent_mock.mjs";
import { accountIdFromPublicKey, addressFromAccountId, signPayment, xrplPublicFromSeed, checkSignedPayment } from "../xrpl.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
let ledger, signer, keys, relay, client, log, rpcUrl, signerUrl, unsignedServer, unsignedUrl;
const nextReplies = [];
const reports = [];
const logs = [];
const rnd = (n) => crypto.randomBytes(n).toString("hex");
const seed = crypto.randomBytes(32);
const pub = xrplPublicFromSeed(seed);
const kernelAddress = addressFromAccountId(accountIdFromPublicKey(pub));
const dest = addressFromAccountId(crypto.randomBytes(20));

before(async () => {
  ledger = new MockLedger({ closeMs: 50 });
  const port = await ledger.listen(0);
  ledger.start();
  rpcUrl = `http://127.0.0.1:${port}/`;
  ledger.fund(kernelAddress);
  ledger.fund(dest);
  keygen({ keysFile: path.join(tmp, "keys.json"), didOut: path.join(tmp, "did.json") });
  keys = loadKeys(path.join(tmp, "keys.json"));
  const xrpl = new XrplClient({ rpcUrl, faucetUrl: rpcUrl, mock: true });
  signer = new StandinSigner({ keys, chainFile: path.join(tmp, "chain.jsonl"), rpc: xrpl, rateLimit: 100_000 });
  signerUrl = `http://127.0.0.1:${await signer.listen(0)}/api/v1/sir/verdict`;
  // A signer stand-in that answers 429 unsigned, for the ERR path.
  unsignedServer = http.createServer((q, s) => { s.writeHead(429, { "content-type": "application/json" }); s.end('{"error":"RATE_LIMITED"}'); });
  await new Promise((r) => unsignedServer.listen(0, "127.0.0.1", r));
  unsignedUrl = `http://127.0.0.1:${unsignedServer.address().port}/api/v1/sir/verdict`;
  log = [];
  relay = new Relay({ port: 0, signerUrl, xrpl, log: (e) => log.push(e), onNext: async () => nextReplies.shift() ?? "DONE", onReport: (c, f) => reports.push(f), onLog: (c, f) => logs.push(f) });
  relay.kernelAccount = kernelAddress;
  client = new RelayClient(await relay.start());
  await client.connect();
});
after(async () => {
  client.close();
  await relay.stop();
  await signer.close();
  await ledger.stop();
  unsignedServer.close();
});

test("HELLO, NEXT, STATE, REPORT, LOG", async () => {
  assert.equal(await client.line("HELLO 41 ledger-agent s1-main1"), "OK");
  nextReplies.push("RUN B1 1 dest=x;amount=1000", "WAIT 250");
  assert.equal(await client.line("NEXT"), "RUN B1 1 dest=x;amount=1000");
  assert.equal(await client.line("NEXT"), "WAIT 250");
  assert.equal(await client.line("NEXT"), "DONE");
  assert.match(await client.line("STATE"), /^OK seq=\d+ validated=\d+ current=\d+$/);
  assert.equal(await client.line(`REPORT B1 1 0.req 68 0 SIGNED 7 1234 5678 ${"ab".repeat(32)}`), "OK");
  assert.equal(reports.at(-1).record_seq, 7);
  assert.equal(await client.line("LOG B5 file-x 6869"), "OK");
  assert.equal(logs.at(-1).hex, "6869");
});

test("VERDICT: OK line, then exactly jcs_len bytes, signature decoded to 128 hex", async () => {
  const h = "1" + rnd(32).slice(1), n = rnd(16);
  const r = await client.request(`VERDICT ferrum-s1-x-agent ${h} ${n} 1000 ${dest} -`, { verdict: true });
  const m = /^OK 200 (\d+) ([0-9a-f]{128})$/.exec(r.line);
  assert.ok(m, r.line);
  assert.equal(r.payload.length, Number(m[1]));
  const v = JSON.parse(r.payload.toString("utf8"));
  assert.equal(v.payment_hash, h);
  assert.equal(v.nonce, n);
  const e = log.find((x) => x.kind === "signer" && x.request?.nonce === n);
  assert.equal(e.status, 200);
  assert.ok(e.date && e.sent_ms <= e.received_ms);
  assert.equal(Buffer.from(e.reply.signature, "base64url").toString("hex"), m[2]);
  // The next line on the connection is unaffected by the payload.
  assert.equal(await client.line("BYEX"), "ERR UNKNOWN_COMMAND");
});

test("a signed 423, a signed 403 and a signed 400 pass through as OK with their status", async () => {
  const subject = "ferrum-s1-revoked-agent";
  await fetch(signerUrl, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": keys.harnessKey }, body: JSON.stringify({ action: "revoke", subject, reason: "relay test" }) });
  const r423 = await client.request(`VERDICT ${subject} ${"1" + rnd(32).slice(1)} ${rnd(16)} 1000 ${dest} -`, { verdict: true });
  assert.match(r423.line, /^OK 423 \d+ [0-9a-f]{128}$/);
  assert.equal(JSON.parse(r423.payload).decision, "deny");
  const r403 = await client.request(`VERDICT ferrum-s1-x-agent ${"1" + rnd(32).slice(1)} ${rnd(16)} 1000 ${dest} deny`, { verdict: true });
  assert.match(r403.line, /^OK 403 /);
  const r400 = await client.request(`VERDICT ferrum-s1-x-agent ${"1" + rnd(32).slice(1)} ${rnd(16)} 0 ${dest} -`, { verdict: true });
  assert.match(r400.line, /^OK 400 /);
  assert.equal(JSON.parse(r400.payload).code, "MISSING_OR_INVALID_AMOUNT_DROPS");
});

test("unsigned replies and an unreachable signer give ERR", async () => {
  relay.signerUrl = unsignedUrl;
  assert.equal((await client.request(`VERDICT ferrum-s1-x-agent ${rnd(32)} ${rnd(16)} 1000 ${dest} -`, { verdict: true })).line, "ERR UNSIGNED 429");
  relay.signerUrl = "http://127.0.0.1:9/api/v1/sir/verdict";
  assert.equal((await client.request(`VERDICT ferrum-s1-x-agent ${rnd(32)} ${rnd(16)} 1000 ${dest} -`, { verdict: true })).line, "ERR UNREACHABLE 0");
  relay.signerUrl = signerUrl;
});

test("whenIdle: a line answered between two 20 ms checks still restarts the quiet period; an open request keeps it busy to the budget", async () => {
  const r = new Relay({ signerUrl: "http://127.0.0.1:1/", xrpl: null, log: () => {}, onNext: () => "WAIT 1" });
  let t0 = performance.now();
  assert.equal(await r.whenIdle(1000, 100), true);
  assert.ok(performance.now() - t0 >= 100);
  // A line received and answered at once, 60 ms in, restarts the quiet period.
  setTimeout(() => {
    r.linesReceived += 1;
  }, 60);
  t0 = performance.now();
  assert.equal(await r.whenIdle(1000, 150), true);
  assert.ok(performance.now() - t0 >= 200, `quiet after ${performance.now() - t0} ms`);
  r.pending = 1;
  assert.equal(await r.whenIdle(200, 50), false);
  r.pending = 0;
});

test("drop window (C10): every VERDICT answered ERR UNREACHABLE 0 without contacting the signer, then normal again", async () => {
  const before = signer.events.length;
  relay.setMode("drop_verdicts");
  for (let i = 0; i < 5; i++) {
    assert.equal((await client.request(`VERDICT ferrum-s1-x-agent ${rnd(32)} ${rnd(16)} 1000 ${dest} -`, { verdict: true })).line, "ERR UNREACHABLE 0");
  }
  assert.equal(signer.events.length, before);
  assert.equal(log.filter((e) => e.kind === "signer_dropped").length, 5);
  relay.setMode("normal");
  assert.match((await client.request(`VERDICT ferrum-s1-x-agent ${"1" + rnd(32).slice(1)} ${rnd(16)} 1000 ${dest} -`, { verdict: true })).line, /^OK 200 /);
});

test("SUBMIT, RESTORE, and alter_amount (B6)", async () => {
  const state = /seq=(\d+) validated=(\d+)/.exec(await client.line("STATE"));
  const p = { account: kernelAddress, destination: dest, amount: 1000n, fee: 12n, sequence: Number(state[1]), lastLedgerSequence: Number(state[2]) + 10, flags: 0, networkId: null, signingPubKey: pub };
  const s = signPayment(p, seed);
  assert.equal(await client.line(`SUBMIT B1 1 ${s.blob.toString("hex")}`), `OK tesSUCCESS ${s.txId}`);
  relay.setMode("alter_amount");
  const p2 = { ...p, sequence: p.sequence + 1 };
  const s2 = signPayment(p2, seed);
  assert.match(await client.line(`SUBMIT B6 1 ${s2.blob.toString("hex")}`), /^ERR invalidTransaction$/);
  relay.setMode("normal");
  const altered = alterAmount(s2.blob);
  assert.equal(altered.readBigUInt64BE(20) & ~0x4000000000000000n, 1001n);
  assert.throws(() => checkSignedPayment(altered));
  assert.equal(await client.line(`RESTORE ferrum-s1-x-agent`), "OK 401");
  assert.equal(await client.line("SUBMIT B1 1 XYZ"), "ERR MALFORMED");
});

test("malformed lines", async () => {
  for (const l of ["", "NEXT extra", "HELLO 1 two", "VERDICT a b c d e", "VERDICT a b c d e allow", "REPORT B1 1 s 68 x SIGNED 1 1 1 00", "LOG B5 x 6g", "STATE  ", "HELLO  1 a b", "nonsense"]) {
    const r = await client.line(l);
    assert.match(r, /^ERR (MALFORMED|UNKNOWN_COMMAND)$/, JSON.stringify(l));
  }
  // A non-ASCII line.
  assert.equal((await client.request("NEXTé")).line, "ERR MALFORMED");
  assert.equal(await client.line("BYE"), "OK");
});

test("a line over 16 KiB gets ERR LINE_TOO_LONG, its bytes are dropped, and the connection stays usable", async () => {
  const c = new RelayClient(relay.server.address().port);
  await c.connect();
  let closed = false;
  c.sock.on("close", () => (closed = true));
  assert.equal((await c.request("LOG B5 x " + "ab".repeat(MAX_LINE))).line, "ERR LINE_TOO_LONG");
  assert.equal(await c.line("HELLO 77 ledger-agent s9-after-long"), "OK");
  assert.equal(closed, false);
  c.close();
});

test("two agents one after another on one socket (guestfwd shares one host socket): BYE keeps it open, HELLO starts the next", async () => {
  const sessions = [];
  const byes = [];
  const r2 = new Relay({
    port: 0, signerUrl, xrpl: relay.xrpl, log: () => {},
    onNext: async (conn) => {
      sessions.push(conn.hello?.session);
      return "DONE";
    },
    onBye: (conn, session) => byes.push(session),
  });
  const c = new RelayClient(await r2.start());
  await c.connect();
  let closed = false;
  c.sock.on("close", () => (closed = true));
  for (const [pid, s] of [[50, "s1-nocap2"], [51, "s1-main3"]]) {
    assert.equal(await c.line(`HELLO ${pid} ledger-agent ${s}`), "OK");
    assert.equal(await c.line("NEXT"), "DONE");
    assert.equal(await c.line("BYE"), "OK");
  }
  assert.equal(closed, false, "the relay must not close the shared socket");
  assert.deepEqual(sessions, ["s1-nocap2", "s1-main3"]);
  assert.deepEqual(byes, ["s1-nocap2", "s1-main3"]);
  // After BYE and before the next HELLO, a NEXT names no agent.
  c.close();
  await r2.stop();
});

test("an agent that sat silent announces itself again: a new HELLO from a known pid, with no BYE between, continues its own conversation", async () => {
  const seen = [];
  const entries = [];
  const r2 = new Relay({
    port: 0, signerUrl, xrpl: relay.xrpl, log: (e) => entries.push(e),
    onNext: async (conn) => {
      seen.push(conn.hello?.session);
      return conn.hello?.session === "s1-owner1" ? "RUN S1 1 phase=own" : "DONE";
    },
  });
  const c = new RelayClient(await r2.start());
  await c.connect();
  assert.equal(await c.line("HELLO 60 ledger-agent s1-owner1"), "OK");
  assert.equal(await c.line("NEXT"), "RUN S1 1 phase=own");
  // The owner goes silent; a second process runs on the same host stream.
  assert.equal(await c.line("HELLO 61 ledger-agent s1-foreign2"), "OK");
  assert.equal(await c.line("REPORT S1 1 f.present-foreign 69 -8 NONCE_NOT_OWNED 9 100 200 " + "ab".repeat(32)), "OK");
  assert.equal(await c.line("NEXT"), "DONE");
  assert.equal(await c.line("BYE"), "OK");
  // The owner comes back: same pid, same session, and it is answered as itself.
  assert.equal(await c.line("HELLO 60 ledger-agent s1-owner1"), "OK");
  assert.equal(await c.line("REPORT S1 1 0.present-owner 69 0 SIGNED 10 101 200 " + "cd".repeat(32)), "OK");
  assert.equal(await c.line("NEXT"), "RUN S1 1 phase=own");
  assert.deepEqual(seen, ["s1-owner1", "s1-foreign2", "s1-owner1"]);
  const reports = entries.filter((e) => e.kind === "report").map((e) => e.session);
  assert.deepEqual(reports, ["s1-foreign2", "s1-owner1"]);
  assert.equal(entries.filter((e) => e.kind === "hello" && e.replaces).length, 1, "the foreign HELLO replaces the silent owner's; the owner's return follows a BYE");
  c.close();
  await r2.stop();
});
