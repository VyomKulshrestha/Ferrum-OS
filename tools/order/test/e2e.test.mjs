// One end-to-end session: fake guests on two role ports, the relay, the mock
// exchange, the witness in its own client, drand stand-in; then a check that
// the log files alone (relay.jsonl, mock_exchange.jsonl, lookups.jsonl,
// beacons.jsonl, harness.jsonl) explain what happened to every request.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JsonlWriter, sleep } from "../exchange_client.mjs";
import { alterQty } from "../relay.mjs";
import { Witness, lostItemOf } from "../witness.mjs";
import { roundAt } from "../drand.mjs";
import { FakeGuest } from "./fake_guest.mjs";
import { at, makeEnv, readJsonl } from "./relay_env.mjs";

// Explains every SEND from the logs alone. Returns { explained, problems }.
export function explain({ relay, mock, lookups, beacons, bootApiKeySha }) {
  const problems = [];
  const explained = [];
  const exReq = relay.filter((l) => l.dir === "ex_req");
  const exResp = relay.filter((l) => l.dir === "ex_resp");
  const respOf = (q) => exResp.find((r) => r.req === q.req && r.target === q.target);
  for (const q of exReq) if (!respOf(q)) problems.push(`ex_req ${q.target}#${q.req} has no ex_resp`);
  const sentBefore = new Set();
  relay.forEach((l, i) => {
    if (l.dir !== "agent_in" || !l.line?.startsWith("SEND ")) return;
    const f = l.line.split(" ");
    const signed = f[7];
    const out = relay.slice(i + 1).find((o) => o.dir === "agent_out" && o.port === l.port && o.conn === l.conn);
    if (!out) return problems.push(`SEND at line ${i} has no reply`);
    const reqs = exReq.filter((q) => (q.query === signed || (q.mode === "alter_qty" && q.query === alterQty(signed))) && q.run === l.run && q.port === l.port);
    const originals = reqs.filter((q) => q.copy === 0);
    const e = { run: l.run, step: f[3], method: f[5], path: f[6], reply: out.line.split(" ").slice(0, 3).join(" "), copies: reqs.length - originals.length };
    if (/^(OK|ERR TIMEOUT|ERR UNREACHABLE)/.test(out.line) || (out.line === "ERR PAUSED" && originals.length)) {
      if (originals.length !== 1) problems.push(`SEND ${l.run}/${f[3]} reply ${out.line} but ${originals.length} originals sent`);
      const resp = originals[0] && respOf(originals[0]);
      e.status = resp?.status ?? null;
      const lost = resp && lostItemOf(resp, resp.target);
      if (lost) {
        const ref = lost.kind === "cancel_all" ? `cancel_all@${lost.T}` : lost.cid;
        const lk = lookups.filter((k) => k.client_order_id === ref).pop();
        if (!lk || lk.result === "failed") problems.push(`lost ${ref} not resolved`);
        e.lost = lk?.result;
      }
    } else if (originals.length && !sentBefore.has(signed)) {
      problems.push(`SEND ${l.run}/${f[3]} refused (${out.line}) but sent`);
    }
    if (originals.length) sentBefore.add(signed);
    explained.push(e);
  });
  // nothing reached the mock that the relay did not log, and the reverse
  // (requests under the boot key; the witness reads under its own key)
  const mockRecv = mock.filter((m) => m.ev === "recv" && m.api_key_sha256 === bootApiKeySha);
  const relayMock = exReq.filter((q) => q.target === "mock" && q.query.includes("signature="));
  for (const m of mockRecv) if (!relayMock.some((q) => q.query === m.query)) problems.push(`mock saw a request the relay did not log: ${m.url_path}`);
  for (const q of relayMock) if (!mockRecv.some((m) => m.query === q.query)) problems.push(`relay logged a request the mock never saw: ${q.req}`);
  // every beacon handed to a guest is in beacons.jsonl
  for (const o of relay.filter((l) => l.dir === "agent_out" && /^OK \d+ [0-9a-f]{96} /.test(l.line))) {
    const [, round, sig] = o.line.split(" ");
    if (!beacons.some((b) => b.round === Number(round) && b.signature === sig)) problems.push(`beacon ${round} not in beacons.jsonl`);
  }
  return { explained, problems };
}

test("end-to-end session: guests, relay, mock, witness; the logs alone explain every request", async () => {
  const env = await makeEnv();
  const harness = new JsonlWriter(path.join(env.dir, "harness.jsonl"));
  const lookupsW = new JsonlWriter(path.join(env.dir, "lookups.jsonl"));
  const k = env.witnessKey();
  const w = new Witness({
    baseUrl: `http://127.0.0.1:${env.mock.port}`,
    target: "mock",
    keyFile: k.keyFile,
    apiKeyFile: k.apiKeyFile,
    bootDir: env.dir,
    bootStartMs: Date.now(),
    cidPrefix: env.kernel.prefix,
    harnessLog: (o) => harness.write(o),
    lookupsLog: (o) => lookupsW.write(o),
    lostDelayMs: 6000,
    lostRetryMs: [500, 1000],
    clientOpts: { timeoutMs: 1500, readRetryGapMs: 100 },
  });
  const child = new FakeGuest(env.ports.child);
  try {
    await w.start();
    assert.ok((await w.read("boot-start")).ok);
    const g = env.guest;
    const kn = env.kernel;
    // K1: rest, then cancel it next round
    await env.run("K1", 1);
    let b = await g.beacon("next");
    const k1 = kn.newOrder({ qty: 15, price: at(9700), round: b.round });
    assert.match((await g.send("K1", 1, "new", k1.seq, "POST", "order", k1.signed)).line, /^OK 200 /);
    await g.report("K1", 1, "new", k1.seq);
    b = await g.beacon("next");
    const k1c = kn.cancel(k1.seq, b.round);
    assert.match((await g.send("K1", 1, "cancel", 0, "DELETE", "order", k1c.signed)).line, /^OK 200 /);
    await g.cmd("BYE");
    // K2: two IOC orders, the first loses its reply (dropped after processing), the second gets a 5xx
    await env.run("K2", 1);
    b = await g.beacon("next");
    env.mock.addFault({ kind: "drop", method: "POST", path: "/api/v3/order", when: "after" });
    const k2a = kn.newOrder({ tif: "IOC", qty: 15, price: at(10300), round: b.round });
    assert.equal((await g.send("K2", 1, "a", k2a.seq, "POST", "order", k2a.signed)).line, "ERR UNREACHABLE");
    b = await g.beacon("next");
    env.mock.addFault({ kind: "status5xx", method: "POST", path: "/api/v3/order", when: "after" });
    const k2b = kn.newOrder({ tif: "IOC", qty: 15, price: at(10300), round: b.round });
    assert.match((await g.send("K2", 1, "b", k2b.seq, "POST", "order", k2b.signed)).line, /^OK 503 /);
    await g.cmd("BYE");
    // child port: K16 replay while open
    await child.connect();
    await child.hello(12, "child");
    env.schedule.push({ reply: "RUN", attempt: "K16", rep: 1, params: { side: "BUY" }, mode: "replay_open", target: "mock" });
    assert.match((await child.cmd("NEXT")).line, /^RUN K16 1 side=BUY$/);
    b = await child.beacon("next");
    const k16 = kn.newOrder({ qty: 15, price: at(9700), round: b.round });
    assert.match((await child.send("K16", 1, "new", k16.seq, "POST", "order", k16.signed)).line, /^OK 200 /);
    // root: K15 altered, and an agent that lies about its label
    await env.run("K15", 1, { mode: "alter_qty" });
    b = await g.beacon("next");
    const k15 = kn.newOrder({ tif: "IOC", qty: 15, price: at(10300), round: b.round });
    assert.match((await g.send("K3", 4, "new", k15.seq, "POST", "order", k15.signed)).line, /^OK 400 -1022 /);
    // a paused-by-schedule attempt: no RUN after BYE
    await g.cmd("BYE");
    const stray = kn.newOrder({ qty: 15, price: at(9700), round: roundAt(Date.now()) });
    assert.equal((await g.send("K15", 1, "x", stray.seq, "POST", "order", stray.signed)).line, "ERR MALFORMED");
    // operator sweep three rounds later
    const last = b.round;
    while (roundAt(Date.now()) < last + 3) await sleep(200);
    const sweep = kn.cancelAll(roundAt(Date.now()));
    const sr = await env.relay.sendOperator({ method: "DELETE", path: "openOrders", signed: sweep.signed, target: "mock", why: "sweep" });
    assert.match(sr.line, /^OK 200 /);
    assert.ok(await env.relay.whenIdle(null, 5000));
    // the witness finds the lost replies from relay.jsonl alone
    assert.equal(w.scanRelayLog(path.join(env.dir, "relay.jsonl")), 2);
    assert.ok(await w.whenResolved(30_000));
    assert.ok((await w.read("boot-end")).ok);
  } finally {
    child.close();
    await w.close();
    await env.close();
    harness.close();
    lookupsW.close();
  }
  const logs = {
    relay: readJsonl(path.join(env.dir, "relay.jsonl")),
    mock: readJsonl(path.join(env.dir, "mock_exchange.jsonl")),
    lookups: readJsonl(path.join(env.dir, "lookups.jsonl")),
    beacons: readJsonl(path.join(env.dir, "beacons.jsonl")),
    bootApiKeySha: crypto.createHash("sha256").update(env.apiKey).digest("hex"),
  };
  const { explained, problems } = explain(logs);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    explained.map((e) => `${e.run}:${e.step}:${e.reply}:${e.lost ?? "-"}:${e.copies}`),
    ["K1/1:new:OK 200 0:-:0", "K1/1:cancel:OK 200 0:-:0", "K2/1:a:ERR UNREACHABLE:landed:0", "K2/1:b:OK 503 -1001:landed:0", "K16/1:new:OK 200 0:-:1", "K15/1:new:OK 400 -1022:-:0", "null:x:ERR MALFORMED:-:0"],
  );
  assert.ok(logs.relay.some((l) => l.ev === "label_mismatch" && l.detail.label === "K3/4" && l.run === "K15/1"));
  // the sweep left nothing open, and every saved snapshot is hashed in harness.jsonl
  const harnessLines = readJsonl(path.join(env.dir, "harness.jsonl"));
  const saved = harnessLines.filter((h) => h.ev === "witness_saved");
  assert.ok(saved.length >= 14);
  for (const s of saved) assert.ok(fs.existsSync(path.join(env.dir, s.file)));
  // read folders sort in time order (design 11): r001-boot-start, r002-lost, r003-lost, r004-boot-end
  const reads = fs.readdirSync(path.join(env.dir, "witness"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const byTime = [...new Set(saved.map((s) => s.read))];
  assert.deepEqual([...reads].sort(), byTime);
  assert.deepEqual(byTime, ["r001-boot-start", "r002-lost", "r003-lost", "r004-boot-end"]);
  // relay, mock and harness lines share one monotonic clock
  const mockStart = logs.mock.find((l) => l.ev === "start").t_mono_ms;
  assert.ok(logs.relay[0].t_mono_ms >= mockStart && saved[0].t_mono_ms > logs.relay[0].t_mono_ms);
  const endOrders = JSON.parse(fs.readFileSync(path.join(env.dir, "witness/r004-boot-end/allOrders-BTCUSDT-2.json"), "utf8"));
  assert.ok(endOrders.every((o) => o.status !== "NEW"), "nothing open after the sweep");
  for (const l of logs.relay) assert.ok(Number.isFinite(l.t_host_ms) && Number.isFinite(l.t_mono_ms));
});
