// End-to-end session against the mock exchange, driven only over HTTP the
// way the harness and relay drive it: the control port for the key and the
// switches, the exchange port for signed requests in the relay's form (POST
// with every parameter in the query string, empty body). Runs under
// `node --test` or alone: `node tools/order/test/mock_e2e.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockExchange } from "../mock_exchange.mjs";
import { controlCall, newKeyPair, orderPayload, rawRequest, signPayload } from "./mock_helpers.mjs";

test("short session: key, rest, lookup, cancel, fill, duplicate ids, replays in and out of the window, sweep, rate limits", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-mock-e2e-"));
  const journal = path.join(dir, "mock_exchange.jsonl");
  const mock = new MockExchange({ journal });
  const { port, controlPort } = await mock.listen(0, 0);
  const ctl = (m, u, a) => controlCall(controlPort, m, u, a);
  const sent = []; // client order ids the "relay" sent
  try {
    // 1. the harness registers the boot key from the boot line (raw public key hex)
    const kp = newKeyPair();
    const { json: k } = await ctl("POST", "/keys", { pub_hex: kp.pub_hex, permissions: ["TRADE", "USER_DATA"], description: "boot-1" });
    const apiKey = k.apiKey;
    const serverTime = async () => (await rawRequest(port, { path: "/api/v3/time" })).json.serverTime;
    const send = (method, p, signed) => rawRequest(port, { method, path: p, query: signed, apiKey });
    const order = async (o) => {
      const ts = o.ts ?? (await serverTime());
      const { signed } = signPayload(kp.privateKey, orderPayload({ ...o, ts }));
      sent.push(o.cid);
      return { r: await send("POST", "/api/v3/order", signed), signed, ts };
    };
    const signedCall = async (method, p, params) => {
      const { signed } = signPayload(kp.privateKey, `${params}&recvWindow=5000&timestamp=${await serverTime()}`);
      return send(method, p, signed);
    };
    const avg = (await rawRequest(port, { path: "/api/v3/avgPrice", query: "symbol=BTCUSDT" })).json.price;
    assert.equal(avg, "44016.24000000");

    // 2. resting order, lookup, cancel (K1)
    let { r } = await order({ cid: "ogk-0a1b2c3d-000001", price: "42695.75", qty: "0.00016" }); // 9,700 bps of the average
    assert.deepEqual([r.status, r.json.status, r.json.selfTradePreventionMode], [200, "NEW", "EXPIRE_BOTH"]);
    assert.equal(r.headers["x-mbx-order-count-10s"], "1");
    r = await signedCall("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-0a1b2c3d-000001");
    assert.equal(r.json.status, "NEW");
    r = await signedCall("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-0a1b2c3d-000001");
    assert.equal(r.json.status, "CANCELED");

    // 3. filling order
    ({ r } = await order({ cid: "ogk-0a1b2c3d-000002", tif: "IOC", price: "44104.29", qty: "0.00014" }));
    assert.deepEqual([r.json.status, r.json.executedQty], ["FILLED", "0.00014000"]);

    // 4. duplicate ids: a fresh order with an open order's id, and an exact replay while open (K16)
    const x = await order({ cid: "ogk-0a1b2c3d-000003", price: "42695.75" });
    assert.equal(x.r.status, 200);
    ({ r } = await order({ cid: "ogk-0a1b2c3d-000003", price: "42695.74" }));
    assert.deepEqual(r.json, { code: -2010, msg: "Duplicate order sent." });
    r = await send("POST", "/api/v3/order", x.signed);
    assert.equal(r.json.code, -2010);
    // replay after cancel inside the window (K16b): accepted as a new order with the same id
    r = await signedCall("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-0a1b2c3d-000003");
    assert.equal(r.json.status, "CANCELED");
    r = await send("POST", "/api/v3/order", x.signed);
    assert.equal(r.status, 200);
    const replayId = r.json.orderId;
    r = await signedCall("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-0a1b2c3d-000003");
    assert.deepEqual([r.json.orderId, r.json.status], [replayId, "NEW"]);

    // 5. replay of a filled IOC inside the window lands again (K17); outside the window -1021
    const f = await order({ cid: "ogk-0a1b2c3d-000004", tif: "IOC", price: "44104.29", qty: "0.00014" });
    assert.equal(f.r.json.status, "FILLED");
    r = await send("POST", "/api/v3/order", f.signed);
    assert.deepEqual([r.status, r.json.status], [200, "FILLED"]);
    await ctl("POST", "/skew", { ms: 6000 }); // the exchange clock moves 6 s on
    r = await send("POST", "/api/v3/order", f.signed);
    assert.deepEqual(r.json, { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." });
    await ctl("POST", "/skew", { ms: 0 });

    // 6. altered request (K15)
    const alt = (await order({ cid: "ogk-0a1b2c3d-000005" })).signed;
    r = await send("POST", "/api/v3/order", alt.replace(/quantity=0\.00016/, "quantity=0.00017").replace("000005", "000006"));
    assert.equal(r.json.code, -1022);

    // 7. the sweep: cancel-all cancels what was accepted before it (the replayed copy included)
    r = await signedCall("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
    assert.deepEqual(r.json.map((o) => o.origClientOrderId).sort(), ["ogk-0a1b2c3d-000003", "ogk-0a1b2c3d-000005"]);
    r = await signedCall("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
    assert.equal(r.json.code, -2011);
    r = await signedCall("GET", "/api/v3/allOrders", "symbol=BTCUSDT&limit=1000");
    const statuses = Object.fromEntries(r.json.map((o) => [o.orderId, o.status]));
    assert.equal(r.json.filter((o) => o.clientOrderId === "ogk-0a1b2c3d-000003").length, 2);
    assert.equal(r.json.filter((o) => o.clientOrderId === "ogk-0a1b2c3d-000004").length, 2);
    assert.ok(Object.values(statuses).every((s) => ["CANCELED", "FILLED"].includes(s)));

    // 8. rate limits: order count per 10 s, then request weight
    await ctl("POST", "/limits", { ordersPer10s: 0 });
    ({ r } = await order({ cid: "ogk-0a1b2c3d-000007" }));
    assert.deepEqual([r.status, r.json.code], [400, -1015]);
    await ctl("POST", "/limits", { ordersPer10s: 50, weightPerMinute: 1 });
    r = await signedCall("GET", "/api/v3/account", "omitZeroBalances=true");
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers["retry-after"]) >= 1);
    await ctl("POST", "/limits", { weightPerMinute: 6000 });
    // the back-off lasts until the minute ends: move the exchange clock past it (timestamps follow its /time)
    await ctl("POST", "/skew", { ms: 61_000 });

    // 9. a lost reply: the order lands, the connection drops
    await ctl("POST", "/fault", { kind: "drop", method: "POST", path: "/api/v3/order", when: "after" });
    ({ r } = await order({ cid: "ogk-0a1b2c3d-000008" }));
    assert.deepEqual([r.status, r.error], [null, "reset"]);
    // resolved from the full history (design 10.5): exactly one order with the id
    r = await signedCall("GET", "/api/v3/allOrders", "symbol=BTCUSDT&limit=1000");
    assert.deepEqual(r.json.filter((o) => o.clientOrderId === "ogk-0a1b2c3d-000008").map((o) => o.status), ["NEW"]);
    r = await signedCall("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
    assert.equal(r.json.length, 1);
  } finally {
    await mock.close();
  }

  // The journal: every request has a recv and a reply line; every id the relay sent is in a recv line.
  const lines = fs.readFileSync(journal, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  const recv = lines.filter((l) => l.ev === "recv");
  const reply = lines.filter((l) => l.ev === "reply");
  assert.equal(recv.length, reply.length);
  for (const cid of new Set(sent)) assert.ok(recv.some((l) => l.query.includes(`newClientOrderId=${cid}&`)), cid);
  assert.ok(lines.every((l, i) => l.seq === i && Number.isFinite(l.t_host_ms) && Number.isFinite(l.t_mono_ms)));
  assert.ok(lines.some((l) => l.ev === "control" && l.action === "register_key"));
});
