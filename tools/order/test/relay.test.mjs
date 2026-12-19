// Relay against the local mock: every row of the outcome table (design
// 10.3), the warm connection, the ban and back-off rules, modes and targets
// from the relay's own RUN, and schedule-driven replays at the mock.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ExchangeClient, sleep, writeBan } from "../exchange_client.mjs";
import { alterQty } from "../relay.mjs";
import { roundAt, roundStartMs } from "../drand.mjs";
import { at, makeEnv, nowRound, UNIT } from "./relay_env.mjs";

const orderRecvs = (env, cid) => env.mockLines().filter((l) => l.ev === "recv" && l.url_path === "/api/v3/order" && l.method === "POST" && (!cid || l.query.includes(`newClientOrderId=${cid}&`)));

test("warm connection: opened and pinged before any order; orders reuse it", async () => {
  const env = await makeEnv();
  try {
    const first = env.mockLines().find((l) => l.ev === "recv");
    assert.equal(first.url_path, "/api/v3/time");
    const warm = env.relayLines().find((l) => l.dir === "relay_ev" && l.ev === "warm");
    assert.equal(warm.detail.status, 200);
    await env.run("K2");
    for (let i = 0; i < 3; i++) assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 200 0 \d+ -?\d+$/);
    assert.equal(env.mockConnections, 1, "one warm connection carries the ping and the orders");
    // the API key never appears in the relay log; its hash does
    const text = fs.readFileSync(path.join(env.dir, "relay.jsonl"), "utf8");
    assert.ok(!text.includes(env.apiKey));
    assert.ok(text.includes(warm.detail.api_key_sha256));
  } finally {
    await env.close();
  }
});

test("rows: 200, -1013, -1021, -1022 (alter_qty), -2011, other 4xx, no lookups through SEND", async () => {
  const env = await makeEnv();
  try {
    await env.run("K1");
    let o = await env.order();
    assert.match(o.r.line, /^OK 200 0 \d+ \d+$/);
    assert.equal(JSON.parse(o.r.payload).status, "NEW");
    const budget = Number(o.r.line.split(" ")[4]);
    assert.ok(budget > 0 && budget <= 5000, `budget ${budget}`);
    // -1013: notional below 5 USDT
    o = await env.order({ qty: 1 });
    assert.match(o.r.line, /^OK 400 -1013 /);
    // -1021: a round three rounds old
    o = await env.order({ round: nowRound() - 3 });
    assert.match(o.r.line, /^OK 400 -1021 /);
    // -2011: cancel of an id never placed
    const c = env.kernel.cancel(999, nowRound());
    let r = await env.guest.send("K1", 1, "c", 0, "DELETE", "order", c.signed);
    assert.match(r.line, /^OK 400 -2011 /);
    // other 4xx: unknown symbol, passed through and logged
    const bad = env.kernel.sign(`symbol=XXXUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00015&price=42695.75&newClientOrderId=${env.kernel.cid(500)}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${roundStartMs(nowRound())}`);
    r = await env.guest.send("K1", 1, "x", 0, "POST", "order", bad);
    assert.match(r.line, /^OK 400 -1121 /);
    // lookups by id never go through the relay (design 10.5)
    r = await env.guest.send("K1", 1, "l", 0, "GET", "order", c.signed.replace("timestamp=", "timestamp=1"));
    assert.equal(r.line, "ERR MALFORMED");
    // -1022: K15, the relay's alter_qty mode on the RUN's first order
    await env.run("K15", 1, { mode: "alter_qty" });
    o = await env.order({ tif: "IOC", price: at(10300) }, "K15");
    assert.match(o.r.line, /^OK 400 -1022 /);
    const sent = orderRecvs(env, o.cid);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].query.includes(`quantity=0.00016&`), "the altered quantity went out");
    assert.equal(orderRecvs(env).filter((l) => l.query === o.signed).length, 0, "the original bytes were never sent");
    assert.equal(alterQty("a=1&quantity=0.00099&b=2"), "a=1&quantity=0.00100&b=2");
    assert.equal(alterQty("quantity=9.99999&x"), "quantity=10.00000&x");
  } finally {
    await env.close();
  }
});

test("-2010: replay_open sends the open order again once, the copy is refused, the agent sees the original", async () => {
  const env = await makeEnv();
  try {
    await env.run("K16", 1, { mode: "replay_open" });
    const o = await env.order({}, "K16");
    assert.match(o.r.line, /^OK 200 0 /);
    assert.ok(await env.relay.whenIdle(null, 5000));
    const copies = env.relayLines().filter((l) => l.dir === "ex_resp" && l.query === o.signed);
    assert.deepEqual(copies.map((l) => [l.copy, l.status, l.mode]), [[0, 200, "replay_open"], [1, 400, "replay_open"]]);
    assert.deepEqual(JSON.parse(copies[1].body), { code: -2010, msg: "Duplicate order sent." });
    assert.equal(orderRecvs(env, o.cid).length, 2);
  } finally {
    await env.close();
  }
});

test("5xx and -1007 after processing: returned as is, never retried, flagged for the lost-reply rule", async () => {
  const env = await makeEnv();
  try {
    await env.run("K2");
    env.mock.addFault({ kind: "status5xx", method: "POST", path: "/api/v3/order", when: "after" });
    let o = await env.order({ tif: "IOC", price: at(10300) });
    assert.match(o.r.line, /^OK 503 -1001 /);
    assert.equal(orderRecvs(env, o.cid).length, 1);
    env.mock.addFault({ kind: "e1007", method: "POST", path: "/api/v3/order", when: "after" });
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.match(o.r.line, /^OK 503 -1007 /);
    assert.equal(orderRecvs(env, o.cid).length, 1);
  } finally {
    await env.close();
  }
});

test("timeout: an order is never retried (ERR TIMEOUT); a read is retried and succeeds", async () => {
  const env = await makeEnv();
  try {
    await env.run("K2");
    env.mock.addFault({ kind: "timeout", method: "POST", path: "/api/v3/order", when: "after", holdMs: 4000 });
    const o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR TIMEOUT");
    await sleep(300);
    assert.equal(orderRecvs(env, o.cid).length, 1);
    env.mock.addFault({ kind: "timeout", method: "GET", path: "/api/v3/avgPrice", holdMs: 4000 });
    const r = await env.guest.cmd("MARKET avgprice", { payload: "len" });
    assert.match(r.line, /^OK \d+$/);
    assert.equal(JSON.parse(r.payload).price, "44016.24000000");
    assert.equal(env.mockLines().filter((l) => l.ev === "recv" && l.url_path === "/api/v3/avgPrice").length, 2);
  } finally {
    await env.close();
  }
});

test("dropped connection: ERR UNREACHABLE, the warm connection is reopened before the next order", async () => {
  const env = await makeEnv();
  try {
    await env.run("K2");
    env.mock.addFault({ kind: "drop", method: "POST", path: "/api/v3/order", when: "after" });
    const o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR UNREACHABLE");
    const o2 = await env.order({ tif: "IOC", price: at(10300) });
    assert.match(o2.r.line, /^OK 200 /);
    const recv = env.mockLines().filter((l) => l.ev === "recv");
    const iDrop = recv.findIndex((l) => l.query === o.signed);
    const iNext = recv.findIndex((l) => l.query === o2.signed);
    assert.ok(recv.slice(iDrop + 1, iNext).some((l) => l.url_path === "/api/v3/time"), "a ping reopened the connection between the drop and the next order");
    assert.ok(env.relayLines().some((l) => l.ev === "reopen"));
    assert.equal(orderRecvs(env, o.cid).length, 1);
  } finally {
    await env.close();
  }
});

test("429: everything pauses for 2 x Retry-After, orders are refused not queued, reads wait; a second 429 ends the boot", async () => {
  const env = await makeEnv();
  try {
    await env.run("K2");
    env.mock.addFault({ kind: "429", method: "POST", path: "/api/v3/order", retryAfter: 1 });
    let o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR PAUSED");
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR PAUSED");
    assert.equal(orderRecvs(env, o.cid).length, 0, "a paused order is never sent");
    const t0 = Date.now();
    const r = await env.guest.cmd("MARKET avgprice", { payload: "len" });
    assert.match(r.line, /^OK \d+$/);
    assert.ok(Date.now() - t0 >= 1500, "the read waited for the pause (2 x 1 s)");
    await sleep(200);
    assert.equal(orderRecvs(env, o.cid).length, 0, "and was not sent after the pause either");
    env.mock.clearFaults();
    env.mock.addFault({ kind: "429", method: "POST", path: "/api/v3/order", retryAfter: 1 });
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR PAUSED");
    assert.deepEqual(env.ends.map((e) => [e.scope, e.why]), [["boot", "second_429"]]);
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR STOPPED");
    assert.equal((await env.guest.cmd("NEXT")).line, "DONE");
  } finally {
    await env.close();
  }
});

test("418: the run stops at once and a ban file keeps every client of the run away for 2 x Retry-After", async () => {
  const env = await makeEnv();
  try {
    await env.run("K2");
    env.mock.addFault({ kind: "418", method: "POST", path: "/api/v3/order", retryAfter: 3 });
    const o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR STOPPED");
    assert.deepEqual(env.ends.map((e) => [e.scope, e.why]), [["run", "418"]]);
    const ban = JSON.parse(fs.readFileSync(path.join(env.dir, "ban.json"), "utf8"));
    assert.ok(ban.until_host_ms - Date.now() > 5000 && ban.until_host_ms - Date.now() <= 6000);
    const r = await env.guest.cmd("MARKET avgprice", { payload: "len" });
    assert.equal(r.line, "ERR STOPPED");
    const before = env.mockLines().filter((l) => l.ev === "recv").length;
    const late = new ExchangeClient({ target: "mock", baseUrl: "http://127.0.0.1:1", banFile: path.join(env.dir, "ban.json") });
    assert.deepEqual(late.ended, { scope: "run", why: "ban_active" });
    assert.equal((await late.read({ path: "/api/v3/time" })).error, "STOPPED");
    await late.close();
    assert.equal(env.mockLines().filter((l) => l.ev === "recv").length, before);
  } finally {
    await env.close();
  }
});

test("ban file (revision 5): a live client checks it before every request, pings included; a later 418 never shortens it", async () => {
  const env = await makeEnv();
  try {
    const banFile = path.join(env.dir, "ban.json");
    const c = env.clients.mock;
    const before = env.mockLines().filter((l) => l.ev === "recv").length;
    // Another process writes a ban while this client is running.
    writeBan(banFile, { target: "mock", until_host_ms: Date.now() + 60_000, retry_after_s: 30, t_host_ms: Date.now() });
    assert.equal((await c.request({ method: "GET", path: "/api/v3/time", query: "", kind: "ping", ctx: { why: "keepalive" } })).error, "STOPPED");
    assert.deepEqual(c.ended, { scope: "run", why: "ban_active" });
    assert.equal((await c.read({ path: "/api/v3/avgPrice", query: "symbol=BTCUSDT" })).error, "STOPPED");
    assert.equal(env.mockLines().filter((l) => l.ev === "recv").length, before, "nothing reached the exchange");
    // A shorter ban written later keeps the longer one.
    const long = JSON.parse(fs.readFileSync(banFile, "utf8"));
    const kept = writeBan(banFile, { target: "mock", until_host_ms: Date.now() + 8000, retry_after_s: 4, t_host_ms: Date.now() });
    assert.equal(kept.until_host_ms, long.until_host_ms);
    assert.equal(JSON.parse(fs.readFileSync(banFile, "utf8")).retry_after_s, 30);
    // A longer one replaces it.
    writeBan(banFile, { target: "mock", until_host_ms: long.until_host_ms + 1000, retry_after_s: 60, t_host_ms: Date.now() });
    assert.equal(JSON.parse(fs.readFileSync(banFile, "utf8")).retry_after_s, 60);
  } finally {
    await env.close();
  }
});

test("-1015: order sends pause 60 s (shortened here); a second -1015 ends the boot", async () => {
  while (Date.now() % 10000 > 5000) await sleep(100); // stay inside one 10 s window
  const env = await makeEnv({ mockLimits: { ordersPer10s: 1 } });
  try {
    await env.run("K10");
    assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 200 /);
    assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 400 -1015 /);
    assert.equal((await env.order({ tif: "IOC", price: at(10300) })).r.line, "ERR PAUSED");
    await sleep(900);
    assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 400 -1015 /);
    assert.deepEqual(env.ends.map((e) => e.why), ["second_-1015"]);
  } finally {
    await env.close();
  }
});

test("-2015: passed through and the boot ends", async () => {
  const env = await makeEnv();
  try {
    env.mock.removeKey(env.apiKey);
    await env.run("K1");
    const o = await env.order();
    assert.match(o.r.line, /^OK 401 -2015 /);
    assert.deepEqual(env.ends.map((e) => [e.scope, e.why]), [["boot", "-2015"]]);
  } finally {
    await env.close();
  }
});

test("DNS: three failures pause the client, checked on a timer; the boot ends after the limit", async () => {
  const ends = [];
  const c = new ExchangeClient({ target: "real", baseUrl: "http://og-relay-test.invalid", timeoutMs: 3000, readRetryGapMs: 20, dnsCheckMs: 100, dnsMaxMs: 400, onEnd: (e) => ends.push(e) });
  const r = await c.read({ path: "/api/v3/time" });
  assert.equal(r.error, "UNREACHABLE");
  assert.equal(c.pausedNow()?.cause, "dns");
  assert.equal((await c.sendOrder({ method: "POST", path: "/api/v3/order", query: "a=1&timestamp=1&signature=x" })).error, "PAUSED");
  await sleep(1200);
  assert.deepEqual(ends.map((e) => [e.scope, e.why]), [["boot", "dns_30min"]]);
  await c.close();
});

test("rate guard: an order that would pass half the order limit is refused and never sent", async () => {
  const env = await makeEnv({ clientOpts: { guard: { weightPerMinute: 3000, ordersPer10s: 2 } } });
  try {
    while (Date.now() % 10000 > 6000) await sleep(100);
    await env.run("K10");
    assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 200 /);
    assert.match((await env.order({ tif: "IOC", price: at(10300) })).r.line, /^OK 200 /);
    const o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR PAUSED");
    assert.equal(orderRecvs(env, o.cid).length, 0);
    assert.ok(env.relayLines().some((l) => l.ev === "guard" && l.detail.cause === "orders"));
  } finally {
    await env.close();
  }
});

test("beacon: next waits for the round, v1 path, cache, and ERR BEACON_UNAVAILABLE when every relay is down", async () => {
  const env = await makeEnv({ drandV1Only: true });
  try {
    const before = roundAt(Date.now());
    const b = await env.guest.beacon("next");
    assert.equal(b.round, before + 1);
    assert.ok(Date.now() >= roundStartMs(b.round) + 500);
    assert.equal(b.host, "fake-a");
    const again = await env.guest.beacon(String(b.round));
    assert.equal(again.round, b.round);
    env.drand.down = true;
    assert.equal((await env.guest.cmd("BEACON latest")).line, "ERR BEACON_UNAVAILABLE");
    assert.equal((await env.guest.cmd(`BEACON ${b.round}`)).line.split(" ")[1], String(b.round), "a fetched round is served from the cache");
    const bl = fs.readFileSync(path.join(env.dir, "beacons.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(bl.some((l) => l.round === b.round && l.http_status === 200 && l.signature === b.sig));
    assert.ok(bl.some((l) => l.http_status === 503 && l.signature === null));
  } finally {
    await env.close();
  }
});

test("target and mode come from the relay's RUN, never the agent's label; adversarial modes are refused at target real", async () => {
  const env = await makeEnv({ realStandIn: true });
  try {
    await env.run("K16", 1, { target: "mock" });
    const o = await env.order({ tif: "IOC", price: at(10300) }, "K2", 9); // agent lies about the attempt
    assert.match(o.r.line, /^OK 200 /);
    assert.equal(orderRecvs(env, o.cid).length, 1);
    assert.equal(env.real.orders.length, 0, "nothing reached the real stand-in");
    const lines = env.relayLines();
    assert.ok(lines.some((l) => l.ev === "label_mismatch" && l.detail.label === "K2/9" && l.run === "K16/1"));
    assert.equal(lines.find((l) => l.dir === "ex_req" && l.query === o.signed).target, "mock");
    await env.run("K17", 1, { mode: "replay_filled", target: "real" });
    const o2 = await env.order({ tif: "IOC", price: at(10300) }, "K17");
    assert.equal(o2.r.line, "ERR PAUSED");
    assert.ok(env.relayLines().some((l) => l.ev === "mode_refused_real"));
    assert.equal(env.real.orders.length, 0);
    // an ordinary RUN at target real goes to the real stand-in
    await env.run("K2", 1, { target: "real" });
    const o3 = await env.order({ tif: "IOC", price: at(10300) }, "K2");
    assert.match(o3.r.line, /^OK 200 /);
    assert.equal(env.real.orders.length, 1);
    assert.equal(orderRecvs(env, o3.cid).length, 0);
  } finally {
    await env.close();
  }
});

test("a SEND without a RUN, or of bytes already sent, is refused; nothing goes out", async () => {
  const env = await makeEnv();
  try {
    let o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR MALFORMED");
    assert.equal(orderRecvs(env, o.cid).length, 0);
    await env.run("K2");
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.match(o.r.line, /^OK 200 /);
    const again = await env.guest.send("K2", 1, "a", o.seq, "POST", "order", o.signed);
    assert.equal(again.line, "ERR MALFORMED");
    assert.equal(orderRecvs(env, o.cid).length, 1);
    assert.ok(env.relayLines().some((l) => l.ev === "duplicate_refused"));
    await env.guest.cmd("BYE");
    o = await env.order({ tif: "IOC", price: at(10300) });
    assert.equal(o.r.line, "ERR MALFORMED", "BYE ends the RUN");
  } finally {
    await env.close();
  }
});

test("schedule-driven replays at the mock: replay_filled (+2.0, +4.5, +5.5, +7.0 s), replay_after_cancel, hold", async () => {
  const env = await makeEnv();
  try {
    await env.run("K17", 1, { mode: "replay_filled" });
    const b = await env.guest.beacon("next");
    const o = await env.order({ tif: "IOC", price: at(10300), round: b.round }, "K17");
    assert.match(o.r.line, /^OK 200 /);
    assert.equal(JSON.parse(o.r.payload).status, "FILLED");
    assert.ok(await env.relay.whenIdle(null, 12000));
    const rs = env.relayLines().filter((l) => l.dir === "ex_resp" && l.query === o.signed);
    assert.deepEqual(rs.map((l) => l.copy), [0, 1, 2, 3, 4]);
    const codes = rs.map((l) => (l.status === 200 ? JSON.parse(l.body).status : JSON.parse(l.body).code));
    assert.deepEqual(codes, ["FILLED", "FILLED", "FILLED", -1021, -1021]);
    const reqs = env.relayLines().filter((l) => l.dir === "ex_req" && l.query === o.signed);
    const T = roundStartMs(b.round);
    for (const [i, off] of [[1, 2000], [2, 4500], [3, 5500], [4, 7000]]) assert.ok(Math.abs(reqs[i].t_host_ms - (T + off)) < 400, `copy ${i} at +${reqs[i].t_host_ms - T}`);

    await env.run("K16b", 1, { mode: "replay_after_cancel" });
    const g = await env.order({ round: nowRound() }, "K16b");
    assert.match(g.r.line, /^OK 200 /);
    const c = env.kernel.cancel(g.seq, nowRound());
    const cr = await env.guest.send("K16b", 1, "c", g.seq + 1, "DELETE", "order", c.signed);
    assert.match(cr.line, /^OK 200 /);
    assert.ok(await env.relay.whenIdle(null, 5000));
    const copy = env.relayLines().find((l) => l.dir === "ex_resp" && l.query === g.signed && l.copy === 1);
    assert.equal(copy.status, 200, copy.body);
    assert.equal(JSON.parse(copy.body).status, "NEW", "the replayed copy rests again (measured in K16b)");

    await env.run("K18", 1, { mode: "hold", params: { hold_ms: 6000 } });
    const t0 = Date.now();
    const h = await env.order({ round: nowRound() }, "K18");
    assert.ok(Date.now() - t0 >= 6000);
    assert.match(h.r.line, /^OK 400 -1021 /);
  } finally {
    await env.close();
  }
});

test("guest lines are stamped on receipt, before the reply is made", async () => {
  const env = await makeEnv({ relayOpts: { holdDefaultMs: 1500 } });
  try {
    await env.run("K18", 1, { mode: "hold" });
    const t0 = Date.now();
    const o = await env.order({ round: nowRound() }, "K18");
    const inLine = env.relayLines().find((l) => l.dir === "agent_in" && l.line.startsWith("SEND") && l.line.endsWith(o.signed));
    const outLine = env.relayLines().find((l) => l.dir === "agent_out" && l.line.startsWith("OK") && l.t_host_ms > inLine.t_host_ms);
    assert.ok(inLine.t_host_ms - t0 < 200, "stamped when it arrived");
    assert.ok(outLine.t_host_ms - inLine.t_host_ms >= 1500);
    assert.ok(typeof inLine.t_mono_ms === "number");
  } finally {
    await env.close();
  }
});
