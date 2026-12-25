// The stage 3 transport: one new connection for every call to the signer's
// host. Every server here is on loopback and is closed by its test.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { isTransportError, signerRequest } from "../signer_transport.mjs";

// Starts a server and closes it, with every socket it holds, after the test.
async function up(t, server) {
  const sockets = [];
  server.on("connection", (s) => {
    sockets.push(s);
    s.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => {
    server.close(() => r());
    for (const s of sockets) s.destroy();
  }));
  return { port: server.address().port, sockets };
}
const post = (port, o = {}) => signerRequest({ url: `${o.scheme ?? "http"}://127.0.0.1:${port}/v`, method: "POST", headers: { "content-type": "application/json", ...o.headers }, body: Buffer.from('{"a":1}'), timeoutMs: o.timeoutMs ?? 5_000 });

// A self-signed certificate for 127.0.0.1, made for this process only.
function selfSigned() {
  const der = (tag, ...parts) => {
    const b = Buffer.concat(parts);
    const n = b.length;
    return Buffer.concat([Buffer.from([tag, ...(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255])]), b]);
  };
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const alg = der(0x30, Buffer.from("06032b6570", "hex"));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("loopback test")))));
  const time = (d) => der(0x18, Buffer.from(d.toISOString().replace(/[-:T]/g, "").replace(/\.\d+Z$/, "Z")));
  const day = 86_400_000;
  const ext = (oid, value) => der(0x30, Buffer.from(oid, "hex"), der(0x04, value));
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])), alg, name,
    der(0x30, time(new Date(Date.now() - day)), time(new Date(Date.now() + day))), name,
    publicKey.export({ format: "der", type: "spki" }),
    der(0xa3, der(0x30,
      ext("0603551d13", der(0x30, Buffer.from("0101ff", "hex"))), // a certificate authority
      ext("0603551d11", der(0x30, der(0x87, Buffer.from([127, 0, 0, 1]))))))); // IP 127.0.0.1
  const cert = der(0x30, tbs, alg, der(0x03, Buffer.from([0]), crypto.sign(null, tbs, privateKey)));
  return { key: privateKey.export({ format: "pem", type: "pkcs8" }), cert: `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END CERTIFICATE-----\n` };
}

test("two calls use two connections with two local ports, and the reply comes back whole", async (t) => {
  const seen = [];
  const { port, sockets } = await up(t, http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, body: Buffer.concat(chunks).toString(), port: req.socket.remotePort, length: req.headers["content-length"] });
      res.writeHead(200, { "x-service-version": "v" });
      res.end('{"ok":true}');
    });
  }));
  const a = await post(port);
  const b = await post(port);
  for (const r of [a, b]) {
    assert.equal(r.status, 200);
    assert.equal(r.error, null);
    assert.equal(r.error_code, null);
    assert.ok(Buffer.isBuffer(r.bytes));
    assert.equal(r.bytes.toString(), '{"ok":true}');
    assert.equal(r.headers["x-service-version"], "v");
    assert.ok(r.timing.connect_ms >= 0 && r.timing.first_byte_ms >= r.timing.connect_ms);
    assert.equal(r.timing.tls_ms, null);
  }
  assert.notEqual(a.local_port, b.local_port);
  assert.equal(sockets.length, 2);
  assert.deepEqual(seen.map((s) => s.port), [a.local_port, b.local_port]);
  assert.deepEqual(seen.map((s) => [s.method, s.body, s.length]), [["POST", '{"a":1}', "7"], ["POST", '{"a":1}', "7"]]);
});

test("after a call that timed out on a silent socket, the next call succeeds on another port while the first server socket is still open", async (t) => {
  // The first connection is accepted and never read, so the server side
  // never sees that the caller has gone.
  let first = null;
  const { port } = await up(t, net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (s) => {
    if (!first) {
      first = s;
      return;
    }
    s.resume();
    s.once("data", () => s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
  }));
  const a = await post(port, { timeoutMs: 200 });
  assert.equal(a.error, "TimeoutError");
  assert.equal(a.status, 0);
  assert.equal(a.bytes, null);
  assert.ok(a.local_port > 0);
  assert.equal(first.destroyed, false);
  const b = await post(port);
  assert.equal(b.error, null);
  assert.equal(b.bytes.toString(), "ok");
  assert.notEqual(b.local_port, a.local_port);
  assert.equal(first.destroyed, false);
  assert.equal(first.remotePort, a.local_port);
});

test("the same over https: each call has its own TLS session, and a silent connection does not block the next call", async (t) => {
  const pair = selfSigned();
  const before = tls.getCACertificates("default");
  tls.setDefaultCACertificates([pair.cert]);
  t.after(() => tls.setDefaultCACertificates(before));
  let calls = 0;
  const reused = [];
  const { port, sockets } = await up(t, https.createServer(pair, (req, res) => {
    calls += 1;
    reused.push(req.socket.isSessionReused());
    if (calls === 1) return; // no answer
    res.end("ok");
  }));
  const a = await post(port, { scheme: "https", timeoutMs: 1_000 });
  assert.equal(a.error, "TimeoutError");
  assert.ok(a.timing.tls_ms >= 0);
  const b = await post(port, { scheme: "https" });
  const c = await post(port, { scheme: "https" });
  for (const r of [b, c]) {
    assert.equal(r.error, null);
    assert.equal(r.bytes.toString(), "ok");
    assert.ok(r.timing.tls_ms > 0);
  }
  assert.equal(new Set([a.local_port, b.local_port, c.local_port]).size, 3);
  assert.equal(sockets.length, 3);
  assert.deepEqual(reused, [false, false, false]);
});

test("a certificate that is not trusted is a failed network path with its code", async (t) => {
  const { port } = await up(t, https.createServer(selfSigned(), (req, res) => res.end("ok")));
  const r = await post(port, { scheme: "https" });
  assert.equal(r.status, 0);
  assert.match(r.error_code, /SELF_SIGNED|UNABLE_TO/);
});

test("the time limit covers the TLS handshake and a body that keeps coming", async (t) => {
  const silent = await up(t, net.createServer(() => {}));
  const a = await post(silent.port, { scheme: "https", timeoutMs: 200 });
  assert.equal(a.error, "TimeoutError");
  assert.equal(a.timing.tls_ms, null);
  assert.ok(a.timing.connect_ms >= 0);
  let timer = null;
  t.after(() => clearInterval(timer));
  const drip = await up(t, http.createServer((req, res) => {
    res.writeHead(200);
    timer = setInterval(() => res.write("x"), 20);
  }));
  const t0 = performance.now();
  const b = await post(drip.port, { timeoutMs: 300 });
  const took = performance.now() - t0;
  assert.equal(b.error, "TimeoutError");
  assert.equal(b.bytes, null);
  assert.ok(took >= 290 && took < 3_000, `${took} ms`);
});

test("a refused connection, a reset before and after the headers, a cut body and a malformed reply", async (t) => {
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  const refused = await post(deadPort);
  assert.deepEqual([refused.status, refused.error_code, refused.bytes, refused.local_port], [0, "ECONNREFUSED", null, null]);

  const answer = (f) => up(t, net.createServer((s) => s.once("data", () => f(s))));
  const before = await post((await answer((s) => s.resetAndDestroy())).port);
  assert.deepEqual([before.status, before.error_code, before.bytes], [0, "ECONNRESET", null]);
  const head = "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n";
  const after = await post((await answer((s) => s.write(head, () => setTimeout(() => s.resetAndDestroy(), 50)))).port);
  assert.deepEqual([after.status, after.error_code, after.bytes], [200, "ECONNRESET", null]);
  const cut = await post((await answer((s) => s.end(`${head}only this`))).port);
  assert.deepEqual([cut.status, cut.error_code, cut.bytes], [200, "ECONNRESET", null]);
  const chunked = await post((await answer((s) => s.end("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\nonly\r\n"))).port);
  assert.deepEqual([chunked.status, chunked.error_code, chunked.bytes], [200, "ECONNRESET", null]);
  const noise = await post((await answer((s) => s.end("not http at all\r\n\r\n"))).port);
  assert.equal(noise.status, 0);
  assert.match(noise.error_code, /^HPE_/);
});

test("a 307 is returned and not followed", async (t) => {
  let followed = 0;
  const other = await up(t, http.createServer((req, res) => {
    followed += 1;
    res.end("ok");
  }));
  const location = `http://127.0.0.1:${other.port}/`;
  const { port } = await up(t, http.createServer((req, res) => {
    res.writeHead(307, { location });
    res.end();
  }));
  const r = await post(port);
  assert.equal(r.status, 307);
  assert.equal(r.headers.location, location);
  assert.equal(r.error, null);
  assert.equal(followed, 0);
});

test("the body is returned as the bytes received: nothing is decoded or decompressed", async (t) => {
  const zipped = zlib.gzipSync("text");
  const { port } = await up(t, http.createServer((req, res) => {
    res.writeHead(200, { "content-encoding": "gzip" });
    res.end(zipped);
  }));
  assert.deepEqual((await post(port)).bytes, zipped);
});

test("the harness key is sent and is in no result, even when the server echoes it or the call fails", async (t) => {
  const key = crypto.randomBytes(32).toString("hex");
  let got = null, answer = true;
  const { port } = await up(t, http.createServer((req, res) => {
    got = req.headers["x-harness-key"];
    if (!answer) return;
    res.writeHead(200, { "x-harness-key": got });
    res.end("ok");
  }));
  const ok = await post(port, { headers: { "X-Harness-Key": key } });
  assert.equal(got, key);
  assert.equal(ok.status, 200);
  answer = false;
  const late = await post(port, { headers: { "X-Harness-Key": key }, timeoutMs: 150 });
  assert.equal(late.error, "TimeoutError");
  for (const r of [ok, late]) {
    assert.ok(!JSON.stringify(r).includes(key));
    assert.ok(!("x-harness-key" in r.headers));
  }
  // A value node refuses is our own error; its text does not carry the value.
  await assert.rejects(post(port, { headers: { "X-Harness-Key": `${key}\n` } }), (e) => !isTransportError(e) && !String(e.stack).includes(key));
});

test("an error of our own code is thrown and is not a network failure", async () => {
  const bad = (o) => signerRequest({ url: "http://127.0.0.1:1/", timeoutMs: 1_000, ...o });
  for (const o of [{ url: "not a url" }, { url: "ftp://127.0.0.1/" }, { url: "http://example.invalid/" }, { timeoutMs: 0 }, { timeoutMs: NaN }, { headers: { "x-a": "b\nc" } }]) {
    await assert.rejects(bad(o), (e) => !isTransportError(e));
  }
  assert.equal(isTransportError(new RangeError("x")), false);
  assert.equal(isTransportError(new TypeError("x")), false);
  assert.equal(isTransportError(null), false);
  assert.equal(isTransportError(Object.assign(new Error("x"), { syscall: "connect", code: "EACCES" })), true);
});

test("the two development faults, over http and https: after the send the server has the whole request, before it nothing", async (t) => {
  const pair = selfSigned();
  const before = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...before, pair.cert]);
  t.after(() => tls.setDefaultCACertificates(before));
  for (const [scheme, make] of [["http", (f) => http.createServer(f)], ["https", (f) => https.createServer(pair, f)]]) {
    const got = [];
    const { port } = await up(t, make((req, res) => {
      const chunks = [];
      req.on("error", () => {});
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        got.push(Buffer.concat(chunks).toString());
        setTimeout(() => res.end("ok"), 50);
      });
    }));
    const send = (fault) => signerRequest({ url: `${scheme}://127.0.0.1:${port}/v`, method: "POST", body: Buffer.from('{"a":1}'), timeoutMs: 5_000, fault });
    const a = await send("cut_before_send");
    assert.deepEqual([a.status, a.error_code, a.bytes], [0, "ECONNRESET", null], scheme);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got, [], scheme);
    const b = await send("cut_after_send");
    assert.deepEqual([b.status, b.error_code, b.bytes], [0, "ECONNRESET", null], scheme);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got, ['{"a":1}'], scheme);
    assert.equal((await send(null)).bytes.toString(), "ok");
  }
  await assert.rejects(signerRequest({ url: "http://127.0.0.1:9/", timeoutMs: 100, fault: "x" }), /unknown fault/);
});
