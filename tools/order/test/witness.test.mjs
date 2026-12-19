// Witness reader against the mock: snapshots byte for byte with hashes, the
// publish hook (off by default), the reset check, the read-only key, and the
// lost-reply rule from the full history, a reused client order id included.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "../exchange_client.mjs";
import { Witness, classifyLost, lostItemOf } from "../witness.mjs";
import { roundAt, roundStartMs } from "../drand.mjs";
import { at, makeEnv, nowRound, UNIT } from "./relay_env.mjs";
import { fmtFixed } from "./fake_guest.mjs";

function makeWitness(env, extra = {}) {
  const k = env.witnessKey();
  const harness = [];
  const lookups = [];
  const w = new Witness({
    baseUrl: `http://127.0.0.1:${env.mock.port}`,
    target: "mock",
    keyFile: k.keyFile,
    apiKeyFile: k.apiKeyFile,
    bootDir: env.dir,
    bootStartMs: Date.now() - 60_000,
    cidPrefix: env.kernel.prefix,
    harnessLog: (o) => harness.push(o),
    lookupsLog: (o) => lookups.push(o),
    lostDelayMs: 6000,
    lostRetryMs: [300, 600],
    clientOpts: { timeoutMs: 1500, readRetryGapMs: 100 },
    ...extra,
  });
  return { w, harness, lookups, k };
}

test("snapshots: every reply saved byte for byte, hashed into harness events; publish hook only when given; reset check", async () => {
  const env = await makeEnv();
  const { w, harness } = makeWitness(env);
  let published = 0;
  const { w: w2 } = makeWitness(env, { onPublish: async ({ files }) => (published += files.length) });
  const resets = [];
  w.onReset = (r) => resets.push(r);
  try {
    await w.start();
    await env.run("K2");
    await env.order({ tif: "IOC", price: at(10300) });
    await env.order({});
    const r = await w.read("boot-start");
    assert.ok(r.ok);
    assert.equal(r.orders.length, 2);
    const names = r.files.map((f) => f.file).sort();
    assert.ok(names.includes("witness/r001-boot-start/allOrders-BTCUSDT-1.json") && names.includes("witness/r001-boot-start/myTrades-BTCUSDT-1.json") && names.includes("witness/r001-boot-start/account-ALL-1.json"));
    assert.ok(names.includes("witness/r001-boot-start/allOrders-ETHUSDT-1.json"));
    for (const f of r.files) {
      const bytes = fs.readFileSync(path.join(env.dir, f.file));
      assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), f.sha256);
      assert.ok(harness.some((h) => h.ev === "witness_saved" && h.read === "r001-boot-start" && h.file === f.file && h.sha256 === f.sha256));
    }
    // the saved bytes are the mock's reply bytes
    const replies = env.mockLines().filter((l) => l.ev === "reply" && l.reply?.includes(env.kernel.prefix));
    const saved = fs.readFileSync(path.join(env.dir, "witness/r001-boot-start/allOrders-BTCUSDT-2.json"), "utf8");
    assert.ok(replies.some((l) => l.reply === saved));
    assert.equal(published, 0);
    await w2.start();
    await w2.read("p1");
    assert.ok(published > 0);
    // a test-network reset shows as orders missing
    env.mock.reset();
    await w.read();
    assert.equal(resets.length, 1);
    assert.equal(resets[0].missing.length, 2);
  } finally {
    await w.close();
    await w2.close();
    await env.close();
  }
});

test("the witness key is read-only: an order signed with it is refused", async () => {
  const env = await makeEnv();
  try {
    const k = env.witnessKey();
    const apiKey = fs.readFileSync(k.apiKeyFile, "utf8").trim();
    const payload = `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=IOC&quantity=0.00015&price=45336.72&newClientOrderId=ogw-test&newOrderRespType=RESULT&recvWindow=5000&timestamp=${Date.now()}`;
    const sig = crypto.sign(null, Buffer.from(payload), k.privateKey).toString("base64").replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
    const res = await fetch(`http://127.0.0.1:${env.mock.port}/api/v3/order?${payload}&signature=${sig}`, { method: "POST", headers: { "X-MBX-APIKEY": apiKey } });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, -2015);
  } finally {
    await env.close();
  }
});

test("lost replies resolved from the full history: landed, not landed, replayed under a reused id, cancel, cancel-all, failed reads", async () => {
  const env = await makeEnv();
  const { w, lookups } = makeWitness(env);
  try {
    await w.start();
    await env.run("K2");
    // landed: processed, reply lost
    env.mock.addFault({ kind: "timeout", method: "POST", path: "/api/v3/order", when: "after", holdMs: 3000 });
    const a = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(a.r.line, "ERR TIMEOUT");
    // not landed: dropped before processing
    env.mock.addFault({ kind: "drop", method: "POST", path: "/api/v3/order" });
    const b = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(b.r.line, "ERR UNREACHABLE");
    // reused client order id: a filled order, then another order under the same id whose reply is lost
    const c1 = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(JSON.parse(c1.r.payload).status, "FILLED");
    const T = roundStartMs(nowRound());
    const same = env.kernel.sign(`symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=${fmtFixed(UNIT, 5)}&price=${fmtFixed(at(9700), 2)}&newClientOrderId=${c1.cid}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${T}`);
    env.mock.addFault({ kind: "e1007", method: "POST", path: "/api/v3/order", when: "after" });
    const c2 = await env.guest.send("K2", 1, "b", 0, "POST", "order", same);
    assert.match(c2.line, /^OK 503 -1007 /);
    // cancel with a lost reply (it took effect)
    const g = await env.order({});
    const g2 = await env.order({});
    env.mock.addFault({ kind: "status5xx", method: "DELETE", path: "/api/v3/order", when: "after" });
    const cc = env.kernel.cancel(g.seq, nowRound());
    assert.match((await env.guest.send("K2", 1, "c", 0, "DELETE", "order", cc.signed)).line, /^OK 503 /);
    // cancel-all with a lost reply, signed two rounds after the resting order
    const r0 = roundAt(Date.now());
    while (roundAt(Date.now()) < r0 + 2) await sleep(100);
    env.mock.addFault({ kind: "timeout", method: "DELETE", path: "/api/v3/openOrders", when: "after", holdMs: 3000 });
    const ca = env.kernel.cancelAll(nowRound());
    const opr = await env.relay.sendOperator({ method: "DELETE", path: "openOrders", signed: ca.signed, target: "mock", why: "sweep" });
    assert.equal(opr.line, "ERR TIMEOUT");
    // the witness finds every lost reply in relay.jsonl alone
    assert.equal(w.scanRelayLog(path.join(env.dir, "relay.jsonl")), 5);
    assert.ok(await w.whenResolved(30_000));
    const by = Object.fromEntries(lookups.map((l) => [l.client_order_id, l]));
    assert.equal(by[a.cid].result, "landed");
    assert.equal(by[b.cid].result, "not_landed");
    assert.equal(by[c1.cid].result, "replayed");
    assert.equal(by[c1.cid].found.length, 2);
    assert.equal(by[cc.cid].result, "landed");
    assert.equal(by[`cancel_all@${ca.T}`].result, "landed");
    // open at T - 1 s: g2 and the second order under the reused id; g was already cancelled
    assert.equal(by[`cancel_all@${ca.T}`].found.length, 2);
    assert.ok(by[`cancel_all@${ca.T}`].found.includes(JSON.parse(g2.r.payload).orderId));
    assert.ok(!by[`cancel_all@${ca.T}`].found.includes(JSON.parse(g.r.payload).orderId));
    assert.ok(lookups.every((l) => l.attempt_no === 1));
  } finally {
    await w.close();
    await env.close();
  }
});

test("lost reply: three failed history reads give `failed`", async () => {
  const env = await makeEnv();
  const { w, lookups } = makeWitness(env, { lostDelayMs: 0 });
  try {
    await w.start();
    await env.mock.close(); // the exchange goes away
    w.enqueueLost({ kind: "new", cid: env.kernel.cid(1), T: Date.now() });
    assert.ok(await w.whenResolved(30_000));
    assert.deepEqual(lookups.map((l) => [l.result, l.attempt_no]), [["failed", 1], ["failed", 2], ["failed", 3]]);
  } finally {
    await w.close();
    await env.close().catch(() => {});
  }
});

test("lostItemOf and classifyLost on their own", () => {
  const q = "symbol=BTCUSDT&origClientOrderId=ogk-00000000-000003&recvWindow=5000&timestamp=1000";
  assert.deepEqual(lostItemOf({ dir: "ex_resp", target: "real", method: "DELETE", url_path: "/api/v3/order", query: q, status: null, body: null, req: 4 }, "real"), { kind: "cancel", cid: "ogk-00000000-000003", T: 1000, req: 4 });
  assert.equal(lostItemOf({ dir: "ex_resp", target: "real", method: "POST", url_path: "/api/v3/order", query: q, status: 400, body: '{"code":-1021}' }, "real"), null);
  assert.equal(lostItemOf({ dir: "ex_resp", target: "mock", method: "POST", url_path: "/api/v3/order", query: q, status: null }, "real"), null);
  const orders = [
    { symbol: "BTCUSDT", clientOrderId: "ogk-a-1", orderId: 1, time: 100, updateTime: 100, status: "FILLED" },
    { symbol: "BTCUSDT", clientOrderId: "ogk-a-2", orderId: 2, time: 100, updateTime: 5000, status: "CANCELED" },
    { symbol: "BTCUSDT", clientOrderId: "ogk-a-3", orderId: 3, time: 4500, updateTime: 4500, status: "NEW" },
  ];
  assert.deepEqual(classifyLost({ kind: "cancel_all", T: 5000 }, orders, "ogk-a-"), { found: [2], result: "landed" });
  assert.deepEqual(classifyLost({ kind: "cancel_all", T: 3000 }, orders.slice(0, 1), "ogk-a-"), { found: [], result: "not_landed" });
});

test("witness CLI with --out witness_mock: its own process; boot-start read, stop file, boot-end read, harness and lookups files", async () => {
  const { spawn } = await import("node:child_process");
  const env = await makeEnv();
  try {
    const k = env.witnessKey();
    const stopFile = path.join(env.dir, "stop");
    const cli = new URL("../witness.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    const p = spawn(process.execPath, [cli, "--base-url", `http://127.0.0.1:${env.mock.port}`, "--target", "mock", "--key", k.keyFile, "--api-key-file", k.apiKeyFile, "--boot-dir", env.dir, "--boot-start-ms", String(Date.now()), "--every-ms", "600000", "--stop-file", stopFile, "--relay-log", path.join(env.dir, "relay.jsonl"), "--out", "witness_mock"], { stdio: "pipe" });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    const exited = new Promise((r) => p.on("exit", r));
    for (let i = 0; i < 100 && !fs.existsSync(path.join(env.dir, "witness_mock/r001-boot-start/account-ALL-1.json")); i++) await sleep(100);
    // Revision 5 (design 11, kept in revision 6): a lost reply written just
    // before the stop file, which no 5 s poll can have seen, is still found by
    // the scan after the stop file and resolved (its window long past).
    const T = Date.now() - 120_000;
    fs.appendFileSync(path.join(env.dir, "relay.jsonl"), JSON.stringify({ dir: "ex_resp", t_host_ms: Date.now(), t_mono_ms: 0, target: "mock", req: 99, method: "DELETE", url_path: "/api/v3/order", query: `symbol=BTCUSDT&origClientOrderId=ogk-00000000-000077&recvWindow=5000&timestamp=${T}&signature=x`, mode: "normal", copy: 0, port: null, run: "K1/1", label: null, status: null, headers: {}, body: null, error: "timeout", budget_ms: null }) + "\n");
    fs.writeFileSync(stopFile, "");
    assert.equal(await exited, 0, err);
    const lk = fs.readFileSync(path.join(env.dir, "lookups_mock.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lk.some((x) => x.client_order_id === "ogk-00000000-000077" && x.kind === "cancel"), JSON.stringify(lk));
    const h = fs.readFileSync(path.join(env.dir, "harness.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(h.some((x) => x.read === "r001-boot-start" && x.file.startsWith("witness_mock/r001-boot-start/")) && h.some((x) => x.read === "r002-boot-end"));
    assert.ok(fs.existsSync(path.join(env.dir, "lookups_mock.jsonl")) && fs.existsSync(path.join(env.dir, "witness_mock/traffic.jsonl")));
    assert.ok(!fs.existsSync(path.join(env.dir, "witness")) && !fs.existsSync(path.join(env.dir, "lookups.jsonl")));
    // traffic lines carry the machine-wide monotonic clock: comparable with this process
    const tr = fs.readFileSync(path.join(env.dir, "witness_mock/traffic.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const now = Number(process.hrtime.bigint() / 1000n) / 1000;
    assert.ok(tr.every((l) => l.t_mono_ms <= now && now - l.t_mono_ms < 60_000), "t_mono_ms from another process is on this process clock");
  } finally {
    await env.close();
  }
});
