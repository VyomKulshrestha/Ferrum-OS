// Test stand-ins for the parts of the order gate that are not built yet:
// FakeKernel signs requests in the kernel's exact form (design 2.5, 3.2, 4.2)
// with a host key; FakeGuest speaks the guest side of the relay protocol
// (design 10.1) over TCP; FakeDrand serves quicknet-shaped beacons (not real
// BLS signatures; the relay never verifies them) on both path forms.
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { QUICKNET_CHAIN, roundAt, roundStartMs } from "../drand.mjs";

const pct = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
export const fmtFixed = (v, d) => {
  const s = BigInt(v).toString().padStart(d + 1, "0");
  return `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
};

export class FakeKernel {
  constructor() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    this.privateKey = privateKey;
    this.pub_hex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
    this.bootKeyId = crypto.createHash("sha256").update(Buffer.from(this.pub_hex, "hex")).digest("hex");
    this.prefix = `ogk-${this.bootKeyId.slice(0, 8)}-`;
    this.seq = 0;
  }
  cid(seq) {
    return `${this.prefix}${String(seq).padStart(6, "0")}`;
  }
  sign(payload) {
    const sig = crypto.sign(null, Buffer.from(payload, "ascii"), this.privateKey).toString("base64");
    return `${payload}&signature=${pct(sig)}`;
  }
  newOrder({ side = "BUY", tif = "GTC", qty, price, round }) {
    const seq = ++this.seq;
    const T = roundStartMs(round);
    const payload = `symbol=BTCUSDT&side=${side}&type=LIMIT&timeInForce=${tif}&quantity=${fmtFixed(qty, 5)}&price=${fmtFixed(price, 2)}&newClientOrderId=${this.cid(seq)}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=${T}`;
    return { signed: this.sign(payload), cid: this.cid(seq), seq, T };
  }
  cancel(seq, round) {
    const T = roundStartMs(round);
    return { signed: this.sign(`symbol=BTCUSDT&origClientOrderId=${this.cid(seq)}&recvWindow=5000&timestamp=${T}`), cid: this.cid(seq), T };
  }
  cancelAll(round) {
    const T = roundStartMs(round);
    return { signed: this.sign(`symbol=BTCUSDT&recvWindow=5000&timestamp=${T}`), T };
  }
  account(round) {
    return { signed: this.sign(`omitZeroBalances=true&recvWindow=5000&timestamp=${roundStartMs(round)}`) };
  }
}

export class FakeGuest {
  constructor(port) {
    this.port = port;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, "127.0.0.1", resolve);
      this.sock.on("error", reject);
      this.sock.on("data", (c) => {
        this.buf = Buffer.concat([this.buf, c]);
        this.pump();
      });
    });
  }
  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString("latin1");
      let len = 0;
      if (w.payload === "send") len = Number(/^OK \d+ -?\d+ (\d+) -?\d+$/.exec(line)?.[1] ?? 0);
      if (w.payload === "len") len = Number(/^OK (\d+)$/.exec(line)?.[1] ?? 0);
      if (this.buf.length < nl + 1 + len) return;
      const payload = this.buf.subarray(nl + 1, nl + 1 + len);
      this.buf = this.buf.subarray(nl + 1 + len);
      this.waiters.shift().resolve({ line, payload: payload.toString("utf8") });
    }
  }
  cmd(line, { payload = null, data = null } = {}) {
    return new Promise((resolve) => {
      this.waiters.push({ resolve, payload });
      this.sock.write(Buffer.concat([Buffer.from(line + "\n", "latin1"), data ? Buffer.from(data) : Buffer.alloc(0)]));
      this.pump();
    });
  }
  hello(pid, role = "root", session = "s1") {
    return this.cmd(`HELLO ${pid} order-agent ${session} ${role}`);
  }
  send(attempt, rep, step, recSeq, method, p, signed) {
    return this.cmd(`SEND ${attempt} ${rep} ${step} ${recSeq} ${method} ${p} ${signed}`, { payload: "send" });
  }
  report(attempt, rep, step, recSeq) {
    return this.cmd(`REPORT ${attempt} ${rep} ${step} 71 0 SIGNED ${recSeq} 100 2000 ${"0".repeat(64)}`);
  }
  async beacon(which = "next") {
    const r = await this.cmd(`BEACON ${which}`);
    const m = /^OK (\d+) ([0-9a-f]{96}) ([0-9a-f]{64}) (\S+)$/.exec(r.line);
    return m ? { round: Number(m[1]), sig: m[2], host: m[4] } : null;
  }
  close() {
    this.sock?.destroy();
  }
}

export class FakeDrand {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.down = false;
    this.hits = 0;
  }
  sig(n) {
    const h = crypto.createHash("sha256").update(`round-${n}`).digest();
    return Buffer.concat([h, h.subarray(0, 16)]).toString("hex");
  }
  async listen() {
    this.server = http.createServer((req, res) => {
      this.hits += 1;
      // delayMs: answer late (revision 7 race tests).
      if (this.delayMs && !req.delayed) {
        req.delayed = true;
        return setTimeout(() => this.server.emit("request", req, res), this.delayMs);
      }
      if (this.down) {
        res.writeHead(503);
        return res.end("down");
      }
      const m2 = /^\/v2\/beacons\/quicknet\/rounds\/(latest|\d+)$/.exec(req.url);
      const m1 = new RegExp(`^/${QUICKNET_CHAIN}/public/(latest|\\d+)$`).exec(req.url);
      const m = m2 ?? m1;
      if (!m || (this.v1Only && m2)) {
        res.writeHead(404);
        return res.end("404 page not found\n");
      }
      const cur = roundAt(this.clock());
      const n = m[1] === "latest" ? cur : Number(m[1]);
      if (n > cur) {
        res.writeHead(m2 ? 425 : 404);
        return res.end("Requested future beacon");
      }
      const sig = this.sig(n);
      const body = m2 ? { round: n, signature: sig } : { round: n, randomness: crypto.createHash("sha256").update(Buffer.from(sig, "hex")).digest("hex"), signature: sig };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = this.server.address().port;
    return this.port;
  }
  close() {
    this.server.closeAllConnections?.();
    return new Promise((r) => this.server.close(() => r()));
  }
}
