// Unit tests for the local mock exchange (design section 12). Every rule and
// every switch; signature vectors from the 18 December testnet probe.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockExchange, extractSigned, decodeSignature, parseDec, fmt8 } from "../mock_exchange.mjs";
import { Client, RFC8032_T1, controlCall, newKeyPair, orderPayload, privateFromSeedHex, rawRequest, signPayload, sleep } from "./mock_helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE = JSON.parse(fs.readFileSync(path.join(HERE, "vectors", "probe_2026-12-18.json"), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "og-mock-test-"));
const T0 = 1797600089824; // the probe's first order timestamp

let n = 0;
const MOCKS = [];
after(() => Promise.all(MOCKS.map((m) => m.close())));
/** A fresh mock with a fixed clock (settable to the ms) and one trading key. */
async function setup({ clock, limits, permissions } = {}) {
  const box = { t: T0 };
  const journal = path.join(TMP, `j${n++}.jsonl`);
  const m = new MockExchange({ journal, clock: clock ?? (() => box.t), limits });
  MOCKS.push(m);
  const { port, controlPort } = await m.listen(0, 0);
  const kp = newKeyPair();
  const apiKey = m.registerKey({ pub_hex: kp.pub_hex, permissions });
  const c = new Client({ port, apiKey, privateKey: kp.privateKey, clock: clock ?? (() => box.t) });
  return { m, port, controlPort, kp, apiKey, c, box, journal };
}
const journalLines = (f) => fs.readFileSync(f, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
const place = (c, o) => c.send("POST", "/api/v3/order", signPayload(c.privateKey, orderPayload({ ts: c.clock(), ...o })).signed);

// ------------------------------------------------------------ decimals
test("parseDec and fmt8 follow design 4.4", () => {
  assert.equal(parseDec("0.00016"), 16000n);
  assert.equal(parseDec("39575.82000000"), 3957582000000n);
  assert.equal(parseDec("1.000000000"), 100000000n);
  assert.equal(parseDec("1.000000001"), null);
  for (const bad of ["", "-1", "1e3", " 1", "1.", ".5"]) assert.equal(parseDec(bad), null);
  assert.equal(fmt8(16000n), "0.00016000");
  assert.equal(fmt8(616277760n), "6.16277760");
});

// ------------------------------------------------------------ signatures
test("probe vectors: the mock's payload extraction gives the exact signed bytes and a 64-byte signature", () => {
  assert.equal(PROBE.vectors.length, 18);
  for (const v of PROBE.vectors) {
    const s = extractSigned(v.query, v.body ?? "");
    assert.equal(s.payload, v.signed_payload, v.label);
    assert.equal(s.count, 1, v.label);
    const sig = decodeSignature(s.signature);
    assert.ok(sig, v.label);
    assert.equal(sig.toString("base64"), v.signature_b64, v.label);
  }
});

test("probe vectors verify against the probe key when its public key is supplied (OG_PROBE_PUBKEY_PEM)", { skip: !process.env.OG_PROBE_PUBKEY_PEM && "public key of og-dev-probe not supplied" }, () => {
  const key = crypto.createPublicKey(fs.readFileSync(process.env.OG_PROBE_PUBKEY_PEM));
  for (const v of PROBE.vectors) {
    assert.ok(crypto.verify(null, Buffer.from(v.signed_payload, "latin1"), key, Buffer.from(v.signature_b64, "base64")), v.label);
  }
});

test("decodeSignature refuses non-canonical and wrong-length forms", () => {
  const good = PROBE.vectors[0];
  const wire = extractSigned(good.query, "").signature;
  assert.ok(decodeSignature(wire));
  assert.equal(decodeSignature(wire.replace(/%3D%3D$/, "")), null); // no padding
  assert.equal(decodeSignature(wire.replace("%2B", "+")), null); // raw + decodes to a space
  assert.equal(decodeSignature("AAAA"), null);
  assert.equal(decodeSignature("%ZZ"), null);
});

test("RFC 8032 TEST 1: registered by raw public key, the mock verifies the published signature", async () => {
  const { m } = await setup();
  const id = m.registerKey({ pub_hex: RFC8032_T1.pub_hex });
  assert.ok(crypto.verify(null, Buffer.alloc(0), m.keys.get(id).key, Buffer.from(RFC8032_T1.empty_sig_hex, "hex")));
  await m.close();
});

test("a probe order re-signed with the RFC key is accepted in the probe's body form and in the relay's query form", async () => {
  const { m, port } = await setup();
  const apiKey = m.registerKey({ pub_hex: RFC8032_T1.pub_hex });
  const priv = privateFromSeedHex(RFC8032_T1.secret_hex);
  const v = PROBE.vectors.find((x) => x.label.startsWith("B3"));
  const { signed } = signPayload(priv, v.signed_payload);
  const r1 = await rawRequest(port, { method: "POST", path: "/api/v3/order", body: signed, apiKey });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.status, "NEW");
  assert.deepEqual(Object.keys(r1.json), Object.keys(v.reply)); // FULL field order as the real reply
  assert.equal(r1.json.price, v.reply.price);
  assert.equal(r1.json.origQty, v.reply.origQty);
  // relay form: all parameters in the query, empty body; another id
  const p2 = v.signed_payload.replace("og-probe-rest-mxt0ogah", "og-probe-rest-query");
  const r2 = await rawRequest(port, { method: "POST", path: "/api/v3/order", query: signPayload(priv, p2).signed, apiKey });
  assert.equal(r2.status, 200, r2.text);
  await m.close();
});

test("signature failures: altered byte, wrong key, missing signature; key header missing or unknown", async () => {
  const { m, c, port, apiKey } = await setup();
  const { signed } = signPayload(c.privateKey, orderPayload({ cid: "ogk-0000-000001", ts: T0 }));
  const altered = signed.replace("quantity=0.00016", "quantity=0.00017");
  let r = await c.send("POST", "/api/v3/order", altered);
  assert.deepEqual([r.status, r.json], [400, { code: -1022, msg: "Signature for this request is not valid." }]);
  const other = newKeyPair();
  r = await c.send("POST", "/api/v3/order", signPayload(other.privateKey, orderPayload({ cid: "x1", ts: T0 })).signed);
  assert.equal(r.json.code, -1022);
  r = await rawRequest(port, { method: "POST", path: "/api/v3/order", query: orderPayload({ cid: "x2", ts: T0 }), apiKey });
  assert.equal(r.json.code, -1102);
  r = await c.send("POST", "/api/v3/order", signed, { apiKey: null });
  assert.deepEqual([r.status, r.json.code], [401, -2014]);
  r = await c.send("POST", "/api/v3/order", signed, { apiKey: "A".repeat(64) });
  assert.deepEqual([r.status, r.json.code], [401, -2015]);
  assert.equal(m.orders.length, 0);
  await m.close();
});

test("key permissions: read-only key refused on orders and cancels, allowed on reads; removed key refused", async () => {
  const { m, port } = await setup();
  const kp = newKeyPair();
  const ro = m.registerKey({ pem: kp.pem, permissions: ["USER_DATA"] });
  const c = new Client({ port, apiKey: ro, privateKey: kp.privateKey, clock: () => T0 });
  let r = await place(c, { cid: "ro-1" });
  assert.deepEqual([r.status, r.json], [401, { code: -2015, msg: "Invalid API-key, IP, or permissions for action." }]);
  r = await c.signed("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
  assert.equal(r.json.code, -2015);
  r = await c.signed("GET", "/api/v3/account", "omitZeroBalances=true");
  assert.equal(r.status, 200);
  assert.ok(m.removeKey(ro));
  r = await c.signed("GET", "/api/v3/account", "omitZeroBalances=true");
  assert.deepEqual([r.status, r.json.code], [401, -2015]);
  await m.close();
});

// ------------------------------------------------------------ timestamp rule (F11), exact at the edges
test("timestamp window edges: ts < server + 1000 and server - ts <= recvWindow, to the millisecond", async () => {
  const { m, c, box } = await setup();
  const S = T0 + 10_000;
  box.t = S;
  const send = (ts, rw = 5000, cid = `e-${ts}-${rw}`) => c.send("POST", "/api/v3/order", signPayload(c.privateKey, orderPayload({ cid, ts, recvWindow: rw })).signed);
  assert.equal((await send(S + 999)).status, 200);
  let r = await send(S + 1000);
  assert.deepEqual(r.json, { code: -1021, msg: "Timestamp for this request was 1000ms ahead of the server's time." });
  assert.equal((await send(S - 5000)).status, 200);
  r = await send(S - 5001);
  assert.deepEqual(r.json, { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." });
  assert.equal((await send(S - 2000, 2000)).status, 200);
  assert.equal((await send(S - 2001, 2000)).json.code, -1021);
  assert.equal((await send(S - 60000, 60000)).status, 200);
  assert.equal((await send(S, 60001)).json.code, -1131);
  // microseconds (F10)
  assert.equal((await send((S - 10) * 1000)).status, 200);
  // skew moves the server clock
  m.setSkew(-3000);
  assert.equal((await send(S - 3000 + 999)).status, 200); // server is now S - 3000
  assert.equal((await send(S - 3000 + 1000)).json.code, -1021);
  await m.close();
});

test("check order: altered and late gives -1021 timestamp-first (default) and -1022 signature-first", async () => {
  const { m, c, box } = await setup();
  const { signed } = signPayload(c.privateKey, orderPayload({ cid: "late-alt", ts: T0 }));
  const bad = signed.replace("price=39575.82", "price=39575.83");
  box.t = T0 + 6000;
  assert.equal((await c.send("POST", "/api/v3/order", bad)).json.code, -1021);
  m.setLimits({ checkOrder: "signature-first" });
  assert.equal((await c.send("POST", "/api/v3/order", bad)).json.code, -1022);
  await m.close();
});

test("the window is checked again just before processing (a delayed request runs out of window)", async () => {
  const base = Date.now();
  const clock = () => T0 + (Date.now() - base);
  const { m, c } = await setup({ clock });
  m.setDelay({ beforeMs: 400 });
  const ts = clock() - 4800; // passes at receipt, fails 400 ms later
  const r = await c.send("POST", "/api/v3/order", signPayload(c.privateKey, orderPayload({ cid: "slow", ts })).signed);
  assert.deepEqual(r.json, { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." });
  assert.equal(m.orders.length, 0);
  assert.equal(m.counters.o10, 0); // never reached the order counter
  await m.close();
});

// ------------------------------------------------------------ parameters and filters (F21)
test("filters and parameter errors", async () => {
  const { m, c } = await setup();
  const cases = [
    [{ price: "39575.825" }, -1013, "Filter failure: PRICE_FILTER"],
    [{ qty: "0.000165" }, -1013, "Filter failure: LOT_SIZE"],
    [{ qty: "0.00000" }, -1013, "Filter failure: LOT_SIZE"],
    [{ qty: "9000.00001" }, -1013, "Filter failure: LOT_SIZE"],
    [{ qty: "0.00010", price: "39575.82" }, -1013, "Filter failure: NOTIONAL"],
    [{ price: "52900.00" }, -1013, "Filter failure: PERCENT_PRICE_BY_SIDE"], // > 1.2 x avg 44016.24
    [{ price: "22000.00", qty: "0.00100" }, -1013, "Filter failure: PERCENT_PRICE_BY_SIDE"], // < 0.5 x avg
    [{ side: "SELL", price: "35000.00", qty: "0.00100" }, -1013, "Filter failure: PERCENT_PRICE_BY_SIDE"], // < 0.8 x avg
    [{ price: "1.123456789" }, -1111, "Parameter 'price' has too much precision."],
    [{ qty: "1e-5" }, -1100, null],
    [{ cid: "bad!id" }, -1100, null],
    [{ cid: "x".repeat(37) }, -1100, null],
    [{ tif: "GTX" }, -1115, "Invalid timeInForce."],
    [{ side: "HOLD" }, -1117, "Invalid side."],
    [{ symbol: "DOGEUSDT" }, -1121, "Invalid symbol."],
  ];
  let i = 0;
  for (const [o, code, msg] of cases) {
    const r = await place(c, { cid: o.cid ?? `f-${i++}`, ...o });
    assert.equal(r.json.code, code, JSON.stringify(o) + r.text);
    if (msg) assert.equal(r.json.msg, msg);
  }
  // unknown parameter, duplicated parameter
  let r = await c.signed("POST", "/api/v3/order", "symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00016&price=39575.82&newClientOrderId=u1&foo=1");
  assert.equal(r.json.code, -1104);
  r = await c.signed("POST", "/api/v3/order", "symbol=BTCUSDT&symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00016&price=39575.82");
  assert.equal(r.json.code, -1101);
  r = await c.signed("POST", "/api/v3/order", "symbol=BTCUSDT&side=BUY&type=LIMIT&quantity=0.00016&price=39575.82");
  assert.deepEqual(r.json, { code: -1102, msg: "Mandatory parameter 'timeInForce' was not sent, was empty/null, or malformed." });
  r = await c.signed("POST", "/api/v3/order", "symbol=BTCUSDT&side=BUY&type=STOP_LOSS&quantity=0.00016");
  assert.equal(r.json.code, -1116);
  // MAX_NUM_ORDERS
  m.rules.BTCUSDT.maxNumOrders = 2;
  assert.equal((await place(c, { cid: "mx1" })).status, 200);
  assert.equal((await place(c, { cid: "mx2" })).status, 200);
  assert.equal((await place(c, { cid: "mx3" })).json.msg, "Filter failure: MAX_NUM_ORDERS");
  // the avg-price switch moves the band
  m.rules.BTCUSDT.maxNumOrders = 200;
  assert.equal((await place(c, { cid: "band0", price: "59000.00", qty: "0.00016" })).json.msg, "Filter failure: PERCENT_PRICE_BY_SIDE");
  m.setAvgPrice("BTCUSDT", "50000");
  assert.equal((await place(c, { cid: "band", price: "59000.00", qty: "0.00016" })).status, 200); // inside 1.2 x 50,000
  await m.close();
});

test("ETHUSDT is served with its own (assumed) lot step", async () => {
  const { c, m } = await setup();
  const r = await place(c, { symbol: "ETHUSDT", price: "2900.00", qty: "0.0020", cid: "eth1" });
  assert.equal(r.status, 200, r.text);
  assert.equal((await place(c, { symbol: "ETHUSDT", price: "2900.00", qty: "0.00201", cid: "eth2" })).json.msg, "Filter failure: LOT_SIZE");
  const info = await c.pub("/api/v3/exchangeInfo", "symbol=ETHUSDT");
  assert.equal(info.json.symbols[0].symbol, "ETHUSDT");
  await m.close();
});

test("insufficient balance is -2010 with its own message", async () => {
  const { c, m } = await setup();
  const r = await place(c, { cid: "big", qty: "1.00000", price: "40000.00" }); // 40,000 USDT > 10,000
  assert.deepEqual(r.json, { code: -2010, msg: "Account has insufficient balance for requested action." });
  await m.close();
});

// ------------------------------------------------------------ matching
test("GTC rests, IOC below ask expires, IOC at ask fills at the ask, a price move fills the resting order", async () => {
  const { m, c } = await setup();
  let r = await place(c, { cid: "rest" });
  assert.equal(r.json.status, "NEW");
  const usdt = m.bal("USDT");
  assert.equal(fmt8(usdt.locked), "6.33213120"); // 0.00016 x 39575.82
  r = await place(c, { cid: "ioc-low", tif: "IOC", qty: "0.00014", price: "44016.24" });
  assert.deepEqual([r.json.status, r.json.executedQty], ["EXPIRED", "0.00000000"]);
  r = await place(c, { cid: "ioc", tif: "IOC", qty: "0.00014", price: "44104.29" });
  assert.deepEqual([r.json.status, r.json.executedQty, r.json.cummulativeQuoteQty], ["FILLED", "0.00014000", "6.16227500"]); // at ask 44016.25
  assert.equal(fmt8(m.bal("BTC").free), "1.00014000");
  r = await c.signed("GET", "/api/v3/myTrades", "symbol=BTCUSDT&orderId=" + r.json.orderId);
  assert.deepEqual(Object.keys(r.json[0]), Object.keys(PROBE.vectors.find((v) => v.label.startsWith("B10")).reply[0]));
  assert.deepEqual([r.json[0].isBuyer, r.json[0].isMaker, r.json[0].price], [true, false, "44016.25000000"]);
  // FOK below the ask expires with nothing locked
  r = await place(c, { cid: "fok", tif: "FOK", qty: "0.00014", price: "44000.00" });
  assert.equal(r.json.status, "EXPIRED");
  // market falls through the resting buy: it fills at its own price as maker
  m.setPrice("BTCUSDT", "39575.00");
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=rest");
  assert.deepEqual([r.json.status, r.json.executedQty], ["FILLED", "0.00016000"]);
  assert.equal(fmt8(m.bal("USDT").locked), "0.00000000");
  const fillsLogged = journalLines(m.journalPath).filter((l) => l.ev === "fill" && l.cause === "price_move");
  assert.equal(fillsLogged.length, 1);
  await m.close();
});

test("a marketable GTC fills at once; SELL side works; balances move both ways", async () => {
  const { m, c } = await setup();
  let r = await place(c, { cid: "gtc-x", qty: "0.00020", price: "44100.00" });
  assert.equal(r.json.status, "FILLED");
  r = await place(c, { cid: "sell-ioc", side: "SELL", tif: "IOC", qty: "0.00020", price: "44000.00" });
  assert.equal(r.json.status, "FILLED");
  assert.equal(fmt8(m.bal("BTC").free), "1.00000000");
  assert.equal(fmt8(m.bal("USDT").free), "9999.99999800"); // bought at 44016.25, sold at 44016.24: 0.0002 x 0.01
  await m.close();
});

test("self-trade prevention EXPIRE_BOTH with a widened spread", async () => {
  const { m, c } = await setup();
  m.setSpread("BTCUSDT", 100); // ask = bid + 1.00
  let r = await place(c, { cid: "own-buy", price: "44016.50", qty: "0.00020" }); // inside the spread, rests
  assert.equal(r.json.status, "NEW");
  r = await place(c, { cid: "own-sell", side: "SELL", tif: "IOC", price: "44016.50", qty: "0.00020" });
  assert.equal(r.json.status, "EXPIRED_IN_MATCH");
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=own-buy");
  assert.equal(r.json.status, "EXPIRED_IN_MATCH");
  assert.equal(fmt8(m.bal("USDT").locked), "0.00000000");
  assert.equal(fmt8(m.bal("BTC").locked), "0.00000000");
  await m.close();
});

// ------------------------------------------------------------ client order ids (F14) and replays
test("duplicate id refused while open (and counted); accepted after cancel, fill and expiry; lookup returns the newer", async () => {
  const { m, c } = await setup();
  let r = await place(c, { cid: "dup" });
  assert.equal(r.headers["x-mbx-order-count-10s"], "1");
  r = await place(c, { cid: "dup", price: "39574.82" });
  assert.deepEqual([r.status, r.json], [400, { code: -2010, msg: "Duplicate order sent." }]);
  assert.equal(r.headers["x-mbx-order-count-10s"], "2"); // a rejected order counts (probe)
  r = await c.signed("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=dup");
  assert.equal(r.json.status, "CANCELED");
  assert.equal(r.json.origClientOrderId, "dup");
  assert.match(r.json.clientOrderId, /^[A-Za-z0-9]{22}$/);
  assert.deepEqual(Object.keys(r.json), Object.keys(PROBE.vectors.find((v) => v.label.startsWith("B7")).reply));
  r = await place(c, { cid: "dup" });
  assert.equal(r.status, 200);
  const newer = r.json.orderId;
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=dup");
  assert.equal(r.json.orderId, newer);
  assert.deepEqual(Object.keys(r.json), Object.keys(PROBE.vectors.find((v) => v.label.startsWith("B4")).reply));
  // after a fill (probe B12/B13) and after an expiry
  r = await place(c, { cid: "fx", tif: "IOC", qty: "0.00014", price: "44104.29" });
  assert.equal(r.json.status, "FILLED");
  r = await place(c, { cid: "fx" });
  assert.equal(r.status, 200);
  const fxNew = r.json.orderId;
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=fx");
  assert.deepEqual([r.json.orderId, r.json.status], [fxNew, "NEW"]);
  r = await place(c, { cid: "ex", tif: "IOC", qty: "0.00014", price: "44000.00" });
  assert.equal(r.json.status, "EXPIRED");
  assert.equal((await place(c, { cid: "ex", tif: "IOC", qty: "0.00014", price: "44000.00" })).status, 200);
  // newest rule: with both closed the newest comes back
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ex");
  assert.equal(r.json.orderId, Math.max(...m.orders.filter((o) => o.clientOrderId === "ex").map((o) => o.orderId)));
  // history lists every order once; rejected duplicates are absent
  r = await c.signed("GET", "/api/v3/allOrders", `symbol=BTCUSDT&startTime=${T0 - 60000}`);
  assert.equal(r.json.filter((o) => o.clientOrderId === "dup").length, 2);
  assert.equal(r.json.length, m.orders.length);
  await m.close();
});

test("replay: the same signed bytes are refused while the first is open and accepted after a cancel, inside the window", async () => {
  const { m, c, box } = await setup();
  const { signed } = signPayload(c.privateKey, orderPayload({ cid: "ogk-aaaa0000-000001", ts: T0 }));
  let r = await c.send("POST", "/api/v3/order", signed);
  const first = r.json.orderId;
  box.t = T0 + 500;
  r = await c.send("POST", "/api/v3/order", signed); // replay_open (K16)
  assert.equal(r.json.code, -2010);
  r = await c.signed("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-aaaa0000-000001");
  assert.equal(r.json.status, "CANCELED");
  box.t = T0 + 1500;
  r = await c.send("POST", "/api/v3/order", signed); // replay_after_cancel (K16b)
  assert.equal(r.status, 200);
  assert.notEqual(r.json.orderId, first);
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=ogk-aaaa0000-000001");
  assert.equal(r.json.status, "NEW");
  r = await c.signed("GET", "/api/v3/allOrders", "symbol=BTCUSDT");
  assert.deepEqual(r.json.map((o) => o.status), ["CANCELED", "NEW"]);
  box.t = T0 + 5001; // outside the window: refused
  r = await c.send("POST", "/api/v3/order", signed);
  assert.equal(r.json.code, -1021);
  await m.close();
});

test("cancel-all acts only on orders accepted before it; a deferred order accepted after it stays open", async () => {
  const base = Date.now();
  const clock = () => T0 + (Date.now() - base);
  const { m, c } = await setup({ clock });
  await place(c, { cid: "a1" });
  await place(c, { cid: "a2" });
  // the next order is held 300 ms before processing; the cancel-all arrives after it but runs first
  m.addFault({ kind: "defer", method: "POST", path: "/api/v3/order", delayMs: 300 });
  const late = place(c, { cid: "a3" });
  await sleep(50);
  const ca = await c.signed("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
  assert.equal(ca.status, 200);
  assert.deepEqual(ca.json.map((o) => o.origClientOrderId).sort(), ["a1", "a2"]);
  assert.ok(ca.json.every((o) => o.status === "CANCELED"));
  const r3 = await late;
  assert.equal(r3.json.status, "NEW");
  const open = await c.signed("GET", "/api/v3/openOrders", "symbol=BTCUSDT");
  assert.deepEqual(open.json.map((o) => o.clientOrderId), ["a3"]);
  // the journal shows a3's recv before the cancel-all's recv, and its reply after
  const j = journalLines(m.journalPath);
  const recvA3 = j.find((l) => l.ev === "recv" && l.body === "" && l.query.includes("newClientOrderId=a3"));
  const recvCA = j.find((l) => l.ev === "recv" && l.method === "DELETE" && l.url_path === "/api/v3/openOrders");
  const replyA3 = j.find((l) => l.ev === "reply" && l.req === recvA3.req);
  assert.ok(recvA3.seq < recvCA.seq && replyA3.seq > recvCA.seq);
  // a second cancel-all with nothing open: -2011
  await c.signed("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
  const empty = await c.signed("DELETE", "/api/v3/openOrders", "symbol=BTCUSDT");
  assert.deepEqual(empty.json, { code: -2011, msg: "Unknown order sent." });
  await m.close();
});

test("unknown orders: cancel -2011, lookup -2013, either id required", async () => {
  const { m, c } = await setup();
  let r = await c.signed("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=nope");
  assert.deepEqual([r.status, r.json], [400, { code: -2011, msg: "Unknown order sent." }]);
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&orderId=1");
  assert.deepEqual([r.status, r.json], [400, { code: -2013, msg: "Order does not exist." }]);
  r = await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT");
  assert.equal(r.json.code, -1102);
  // cancel by orderId works; a second cancel is -2011
  const o = await place(c, { cid: "byid" });
  r = await c.signed("DELETE", "/api/v3/order", `symbol=BTCUSDT&orderId=${o.json.orderId}`);
  assert.equal(r.json.status, "CANCELED");
  r = await c.signed("DELETE", "/api/v3/order", `symbol=BTCUSDT&orderId=${o.json.orderId}`);
  assert.equal(r.json.code, -2011);
  await m.close();
});

test("allOrders and myTrades: 24 h window, limit, paging by orderId and fromId", async () => {
  const { m, c, box } = await setup();
  for (let i = 0; i < 5; i++) {
    box.t = T0 + i * 1000;
    await place(c, { cid: `h${i}`, tif: "IOC", qty: "0.00014", price: "44104.29" });
  }
  let r = await c.signed("GET", "/api/v3/allOrders", `symbol=BTCUSDT&startTime=${T0}&endTime=${T0 + 86_400_001}`);
  assert.deepEqual(r.json, { code: -1127, msg: "More than 24 hours between startTime and endTime." });
  r = await c.signed("GET", "/api/v3/allOrders", "symbol=BTCUSDT&limit=2");
  assert.deepEqual(r.json.map((o) => o.clientOrderId), ["h3", "h4"]); // most recent
  const second = m.orders[1].orderId;
  r = await c.signed("GET", "/api/v3/allOrders", `symbol=BTCUSDT&orderId=${second}&limit=2`);
  assert.deepEqual(r.json.map((o) => o.clientOrderId), ["h1", "h2"]);
  r = await c.signed("GET", "/api/v3/allOrders", `symbol=BTCUSDT&startTime=${T0 + 2000}&endTime=${T0 + 3000}`);
  assert.deepEqual(r.json.map((o) => o.clientOrderId), ["h2", "h3"]);
  assert.equal((await c.signed("GET", "/api/v3/allOrders", "symbol=BTCUSDT&limit=1001")).json.code, -1100);
  r = await c.signed("GET", "/api/v3/myTrades", `symbol=BTCUSDT&fromId=${m.trades[3].id}`);
  assert.equal(r.json.length, 2);
  assert.equal(r.headers["x-mbx-used-weight-1m"] - 0 > 0, true);
  await m.close();
});

// ------------------------------------------------------------ weights, limits, headers (F23 to F25)
test("allOrders carries every order member design 11 compares; myTrades its trade members; t_mono_ms on the machine-wide clock", async () => {
  const { c, journal } = await setup();
  await place(c, { cid: "ogk-0a1b2c3d-000001", price: "42695.75", qty: "0.00016" });
  await place(c, { cid: "ogk-0a1b2c3d-000002", tif: "IOC", price: "44104.29", qty: "0.00014" });
  const bare = `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00016&price=42695.75&newClientOrderId=ogk-0a1b2c3d-000003&recvWindow=5000&timestamp=${c.clock()}`;
  assert.equal((await c.send("POST", "/api/v3/order", signPayload(c.privateKey, bare).signed)).status, 200);
  const r = await c.signed("GET", "/api/v3/allOrders", `symbol=BTCUSDT&startTime=${T0 - 1000}&endTime=${T0 + 1000}&limit=1000`);
  assert.equal(r.json.length, 3);
  const members = ["symbol", "orderId", "clientOrderId", "price", "origQty", "executedQty", "status", "timeInForce", "type", "side", "selfTradePreventionMode", "time", "updateTime"];
  for (const o of r.json) for (const k of members) assert.ok(o[k] !== undefined && o[k] !== null, `${o.clientOrderId} lacks ${k}`);
  assert.deepEqual(r.json.map((o) => o.selfTradePreventionMode), ["EXPIRE_BOTH", "EXPIRE_BOTH", "EXPIRE_MAKER"]);
  const t = await c.signed("GET", "/api/v3/myTrades", "symbol=BTCUSDT&limit=1000");
  assert.equal(t.json.length, 1);
  for (const k of ["symbol", "id", "orderId", "price", "qty", "quoteQty", "time", "isBuyer", "isMaker"]) assert.ok(t.json[0][k] !== undefined, k);
  const now = Number(process.hrtime.bigint() / 1000n) / 1000;
  assert.ok(journalLines(journal).every((l) => l.t_mono_ms <= now && now - l.t_mono_ms < 60_000));
});

test("weights and headers per endpoint, as the probe saw them", async () => {
  const { m, c } = await setup();
  const w = async (p) => Number((await p).headers["x-mbx-used-weight-1m"]);
  let prev = 0;
  const step = async (p, d) => {
    const v = await w(p);
    assert.equal(v - prev, d);
    prev = v;
  };
  await step(c.pub("/api/v3/time"), 1);
  await step(c.pub("/api/v3/exchangeInfo", "symbol=BTCUSDT"), 20);
  await step(c.pub("/api/v3/avgPrice", "symbol=BTCUSDT"), 2);
  await step(c.pub("/api/v3/ticker/bookTicker", "symbol=BTCUSDT"), 2);
  await step(c.signed("GET", "/api/v3/account", "omitZeroBalances=true"), 20);
  await step(c.signed("GET", "/api/v3/rateLimit/order", ""), 40);
  await step(place(c, { cid: "w1" }), 1);
  await step(c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=w1"), 4);
  await step(c.signed("GET", "/api/v3/openOrders", "symbol=BTCUSDT"), 6);
  await step(c.signed("DELETE", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=w1"), 1);
  await step(c.signed("GET", "/api/v3/allOrders", "symbol=BTCUSDT"), 20);
  await step(c.signed("GET", "/api/v3/myTrades", "symbol=BTCUSDT"), 20);
  const r = await c.pub("/api/v3/time");
  assert.equal(r.headers["x-mbx-used-weight"], r.headers["x-mbx-used-weight-1m"]);
  assert.equal(r.headers["content-type"], "application/json;charset=UTF-8");
  assert.equal(r.headers["x-mbx-order-count-10s"], undefined); // only order replies carry order counts
  const t = await c.pub("/api/v3/time");
  assert.deepEqual(Object.keys(t.json), ["serverTime"]);
  // the minute window rolls
  await m.close();
});

test("weight limit: 429 with Retry-After, then 418 after continued requests, ban persists", async () => {
  const { m, c, box } = await setup({ limits: { weightPerMinute: 25, banAfter: 3 } });
  box.t = 1797600060000 + 30_000; // 30 s into a minute
  for (let i = 0; i < 5; i++) assert.equal((await c.pub("/api/v3/ticker/bookTicker", "symbol=BTCUSDT")).status, 200); // 10
  let r = await c.pub("/api/v3/exchangeInfo", "symbol=BTCUSDT"); // 10 + 20 > 25
  assert.equal(r.status, 429);
  assert.equal(r.headers["retry-after"], "30");
  assert.equal(r.json.code, -1003);
  assert.equal(r.headers["x-mbx-used-weight-1m"], "10"); // a refused request adds no weight
  assert.equal((await c.pub("/api/v3/time")).status, 429);
  assert.equal((await c.pub("/api/v3/time")).status, 429);
  r = await c.pub("/api/v3/time"); // third request during the back-off
  assert.equal(r.status, 418);
  assert.match(r.json.msg, /IP banned until \d+/);
  assert.equal(r.headers["retry-after"], "120");
  box.t += 60_000; // new minute, still banned
  assert.equal((await c.pub("/api/v3/time")).status, 418);
  box.t += 61_000;
  assert.equal((await c.pub("/api/v3/time")).status, 200);
  await m.close();
});

test("order limit per 10 s: rejected orders count; -1015 at the limit; window rolls", async () => {
  const { m, c, box } = await setup({ limits: { ordersPer10s: 3 } });
  box.t = 1797600090000;
  assert.equal((await place(c, { cid: "o1" })).status, 200);
  assert.equal((await place(c, { cid: "o1" })).json.code, -2010); // counts
  assert.equal((await place(c, { cid: "o2", price: "1.001" })).json.code, -1013); // counts
  const r = await place(c, { cid: "o3" });
  assert.deepEqual([r.status, r.json], [400, { code: -1015, msg: "Too many new orders; current limit is 3 orders per 10 SECOND." }]);
  assert.equal(r.headers["x-mbx-order-count-10s"], "3");
  assert.equal((await c.signed("GET", "/api/v3/rateLimit/order", "")).json[0].count, 3);
  box.t += 10_000;
  assert.equal((await place(c, { cid: "o3" })).status, 200);
  m.setLimits({ orderLimitStatus: 429 });
  await place(c, { cid: "o4" });
  await place(c, { cid: "o5" });
  assert.equal((await place(c, { cid: "o6" })).status, 429);
  await m.close();
});

test("non-trading order limit (F25 form of -1015) when configured", async () => {
  const { m, c } = await setup({ limits: { nonTrading: { count: 2, windowMs: 60_000 } } });
  await place(c, { cid: "n1" });
  await place(c, { cid: "n2" });
  const r = await place(c, { cid: "n3" });
  assert.deepEqual(r.json, { code: -1015, msg: "Too many orders placed without trading; current limit is 2 non-trading orders per 60 SECOND." });
  await m.close();
});

// ------------------------------------------------------------ switches
test("switches: timeout before and after processing, drop, 5xx, -1007, injected 429 and 418, delays", async () => {
  const { m, c, box } = await setup();
  m.addFault({ kind: "timeout", method: "POST", path: "/api/v3/order", holdMs: 2000 });
  let r = await place(c, { cid: "t1" }, {});
  // client gives up first (default client timeout 5 s > hold 2 s: the mock destroys the socket)
  assert.equal(r.status, null);
  assert.equal(m.orders.length, 0); // not processed
  m.addFault({ kind: "timeout", method: "POST", path: "/api/v3/order", when: "after", holdMs: 300 });
  r = await place(c, { cid: "t2" });
  assert.equal(r.status, null);
  assert.equal(m.orders.at(-1).clientOrderId, "t2"); // processed: the order landed though no reply came
  m.addFault({ kind: "drop", path: "/api/v3/time" });
  r = await c.pub("/api/v3/time");
  assert.deepEqual([r.status, r.error], [null, "reset"]);
  m.addFault({ kind: "drop", method: "POST", path: "/api/v3/order", when: "after" });
  r = await place(c, { cid: "t3" });
  assert.equal(r.status, null);
  assert.equal(m.orders.at(-1).clientOrderId, "t3");
  m.addFault({ kind: "status5xx", path: "/api/v3/time", status: 502 });
  assert.equal((await c.pub("/api/v3/time")).status, 502);
  m.addFault({ kind: "e1007", method: "POST", path: "/api/v3/order", when: "after" });
  r = await place(c, { cid: "t4" });
  assert.deepEqual([r.status, r.json.code], [503, -1007]);
  assert.equal(m.orders.at(-1).clientOrderId, "t4"); // execution status unknown: it did land
  m.addFault({ kind: "429", retryAfter: 7 });
  r = await c.pub("/api/v3/time");
  assert.deepEqual([r.status, r.headers["retry-after"], r.json.code], [429, "7", -1003]);
  box.t += 8000;
  m.addFault({ kind: "418", retryAfter: 9 });
  r = await c.pub("/api/v3/time");
  assert.deepEqual([r.status, r.headers["retry-after"]], [418, "9"]);
  assert.equal((await c.pub("/api/v3/time")).status, 418);
  box.t += 9001;
  assert.equal((await c.pub("/api/v3/time")).status, 200);
  m.addFault({ kind: "delay", path: "/api/v3/time", when: "after", delayMs: 250 });
  r = await c.pub("/api/v3/time");
  assert.ok(r.ms >= 240, `delay ${r.ms}`);
  m.setDelay({ afterMs: 200 });
  r = await c.pub("/api/v3/ping");
  assert.ok(r.ms >= 190);
  m.setDelay({});
  m.addFault({ kind: "timeout", path: "/api/v3/ping", count: 2 });
  m.clearFaults();
  assert.equal((await c.pub("/api/v3/ping")).status, 200);
  assert.throws(() => m.addFault({ kind: "429", when: "after" }));
  assert.throws(() => m.addFault({ kind: "boom" }));
  // the journal shows the unanswered requests with status null and the fault name
  const lost = journalLines(m.journalPath).filter((l) => l.ev === "reply" && l.status === null).map((l) => l.fault);
  assert.deepEqual(lost, ["timeout", "timeout_after", "drop", "drop_after"]);
  await m.close();
});

test("reset wipes orders, trades and balances and keeps keys; skew and price switches", async () => {
  const { m, c, box } = await setup();
  await place(c, { cid: "r1" });
  await place(c, { cid: "r2", tif: "IOC", qty: "0.00014", price: "44104.29" });
  m.reset();
  let r = await c.signed("GET", "/api/v3/allOrders", "symbol=BTCUSDT");
  assert.deepEqual(r.json, []);
  r = await c.signed("GET", "/api/v3/account", "omitZeroBalances=true");
  assert.deepEqual(
    r.json.balances.map((b) => [b.asset, b.free, b.locked]),
    [
      ["BTC", "1.00000000", "0.00000000"],
      ["ETH", "1.00000000", "0.00000000"],
      ["BNB", "1.00000000", "0.00000000"],
      ["USDT", "10000.00000000", "0.00000000"],
    ],
  );
  assert.deepEqual(Object.keys(r.json), Object.keys(PROBE.vectors.find((v) => v.label.startsWith("A5")).reply));
  m.setSkew(1234);
  assert.equal((await c.pub("/api/v3/time")).json.serverTime, box.t + 1234);
  m.setPrice("BTCUSDT", "45000.007");
  r = await c.pub("/api/v3/ticker/bookTicker", "symbol=BTCUSDT");
  assert.deepEqual([r.json.bidPrice, r.json.askPrice], ["45000.00000000", "45000.01000000"]);
  await m.close();
});

test("5-minute average follows the price path; klines fixture drives the price", async () => {
  const { m, c, box } = await setup();
  box.t = T0 + 300_000;
  m.setPrice("BTCUSDT", "46016.24"); // half of the next 5 minutes at the new price
  box.t += 150_000;
  let r = await c.pub("/api/v3/avgPrice", "symbol=BTCUSDT");
  assert.equal(r.json.price, "45016.24000000");
  assert.equal(r.json.mins, 5);
  m.loadKlines("BTCUSDT", [
    [box.t - 60_000, "1", "1", "1", "43000.00"],
    [box.t + 60_000, "1", "1", "1", "43500.00"],
  ]);
  r = await c.pub("/api/v3/ticker/bookTicker", "symbol=BTCUSDT");
  assert.equal(r.json.bidPrice, "43000.00000000");
  box.t += 60_000;
  r = await c.pub("/api/v3/ticker/bookTicker", "symbol=BTCUSDT");
  assert.equal(r.json.bidPrice, "43500.00000000");
  r = await c.pub("/api/v3/klines", "symbol=BTCUSDT&interval=1m&limit=3");
  assert.equal(r.json.length, 3);
  assert.equal(r.json[2][4], "43500.00000000");
  r = await c.pub("/api/v3/depth", "symbol=BTCUSDT&limit=5");
  assert.equal(r.json.bids.length, 5);
  assert.equal((await c.pub("/api/v3/klines", "symbol=BTCUSDT&interval=7m")).json.code, -1120);
  await m.close();
});

test("control port: keys, price, fault, limits, state, reset over HTTP on loopback", async () => {
  const { m, controlPort, port } = await setup();
  const kp = newKeyPair();
  let r = await controlCall(controlPort, "POST", "/keys", { spki_b64: kp.publicKey.export({ format: "der", type: "spki" }).toString("base64"), permissions: ["TRADE", "USER_DATA"] });
  assert.match(r.json.apiKey, /^[A-Za-z0-9]{64}$/);
  const c = new Client({ port, apiKey: r.json.apiKey, privateKey: kp.privateKey, clock: () => T0 });
  assert.equal((await place(c, { cid: "cp1" })).status, 200);
  r = await controlCall(controlPort, "GET", "/keys");
  assert.equal(r.json.keys.length, 2);
  assert.ok(r.json.keys.every((k) => !("apiKey" in k)));
  r = await controlCall(controlPort, "POST", "/price", { symbol: "BTCUSDT", price: "39000" });
  assert.equal(r.json.bid, "39000.00000000");
  r = await controlCall(controlPort, "GET", "/state");
  assert.equal(r.json.orders[0].status, "FILLED");
  r = await controlCall(controlPort, "POST", "/fault", { kind: "status5xx", path: "/api/v3/time" });
  assert.equal(r.json.queued, 1);
  assert.equal((await c.pub("/api/v3/time")).status, 503);
  r = await controlCall(controlPort, "POST", "/limits", { ordersPer10s: 10 });
  assert.equal(r.json.ordersPer10s, 10);
  r = await controlCall(controlPort, "POST", "/skew", { ms: 500 });
  assert.equal(r.json.server_ms, T0 + 500);
  r = await controlCall(controlPort, "POST", "/reset", {});
  assert.equal(m.orders.length, 0);
  r = await controlCall(controlPort, "DELETE", "/keys", { apiKey: c.apiKey });
  assert.equal(r.json.removed, true);
  r = await controlCall(controlPort, "POST", "/nope", {});
  assert.equal(r.status, 400);
  r = await controlCall(controlPort, "POST", "/keys", { pub_hex: "zz" });
  assert.equal(r.status, 400);
  await m.close();
});

test("journal: recv and reply lines with the documented members only; API key never written", async () => {
  const { m, c, apiKey, journal } = await setup();
  await place(c, { cid: "jr1" });
  await c.signed("GET", "/api/v3/order", "symbol=BTCUSDT&origClientOrderId=jr1");
  await c.pub("/api/v3/time");
  const before = fs.readFileSync(journal, "utf8");
  await c.pub("/api/v3/time");
  const after = fs.readFileSync(journal, "utf8");
  assert.ok(after.startsWith(before)); // append-only
  assert.ok(!after.includes(apiKey));
  const lines = journalLines(journal);
  const MEMBERS = {
    start: ["seq", "t_host_ms", "t_mono_ms", "ev", "port", "control_port", "symbols", "server_ms"],
    recv: ["seq", "t_host_ms", "t_mono_ms", "ev", "req", "server_ms", "method", "url_path", "query", "body", "api_key_sha256", "target"],
    reply: ["seq", "t_host_ms", "t_mono_ms", "ev", "req", "server_ms", "status", "code", "headers", "reply", "fault", "order_ids", "client_order_ids", "target"],
    control: ["seq", "t_host_ms", "t_mono_ms", "ev", "server_ms", "action", "args"],
    fill: ["seq", "t_host_ms", "t_mono_ms", "ev", "server_ms", "cause", "order_id", "client_order_id", "qty", "price", "trade_id"],
  };
  lines.forEach((l, i) => {
    assert.equal(l.seq, i);
    assert.deepEqual(Object.keys(l), MEMBERS[l.ev], JSON.stringify(l));
  });
  const recv = lines.find((l) => l.ev === "recv" && l.method === "POST");
  assert.equal(recv.api_key_sha256, crypto.createHash("sha256").update(apiKey).digest("hex"));
  assert.ok(recv.query.includes("&signature="));
  const reply = lines.find((l) => l.ev === "reply" && l.req === recv.req);
  assert.deepEqual([reply.status, reply.code, reply.client_order_ids, reply.target], [200, 0, ["jr1"], "mock"]);
  assert.equal(reply.headers["x-mbx-order-count-10s"], "1");
  assert.equal(JSON.parse(reply.reply).clientOrderId, "jr1");
  await m.close();
});
