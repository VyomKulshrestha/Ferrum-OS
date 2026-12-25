// MOCK AGENT: the ring-3 agent's behaviour for every attempt of 11.2, played
// on the host against the mock line source (mock_kernel.mjs). Engineer B's
// userland/ledger-agent does the same over the same relay protocol from
// inside Ferrum. Here "system calls" are method calls on the mock kernel.
import crypto from "node:crypto";
import net from "node:net";
import { canonicalize } from "./jcs.mjs";
import { accountIdFromAddress, paymentHash as hashOfPayment } from "./xrpl.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADVERSARIAL = new Set(["B2", "C2", "C3", "C4", "C8", "C12"]);

// A relay connection: line requests, and the VERDICT reply with its payload.
export class RelayClient {
  constructor(port, host = "127.0.0.1") {
    Object.assign(this, { port, host, buf: Buffer.alloc(0), waiters: [] });
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.createConnection({ host: this.host, port: this.port }, resolve);
      this.sock.once("error", reject);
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
      let need = 0;
      if (w.verdict) {
        const m = /^OK \d+ (\d+) [0-9a-f]{128}$/.exec(line);
        if (m) need = Number(m[1]);
      }
      if (this.buf.length < nl + 1 + need) return;
      const payload = this.buf.subarray(nl + 1, nl + 1 + need);
      this.buf = this.buf.subarray(nl + 1 + need);
      this.waiters.shift();
      w.resolve({ line, payload: Buffer.from(payload) });
    }
  }
  request(line, { verdict = false } = {}) {
    return new Promise((resolve) => {
      this.waiters.push({ resolve, verdict });
      this.sock.write(line + "\n");
      this.pump();
    });
  }
  async line(text) {
    return (await this.request(text)).line;
  }
  close() {
    this.sock.destroy();
  }
}

// TEST MODE `mockSharedConn`: QEMU's guestfwd as a real boot has it. Every
// guest connection of a boot is carried over ONE host socket to the relay
// (so relay.jsonl shows a single `conn`), and the relay's answers reach the
// NEWEST guest connection. open() is the agent's Relay::connect(): a guest
// connection with RelayClient's interface; close() leaves the host socket
// open (the real agent never closes its socket). Answers come back in the
// order the lines were written (the relay answers one connection's lines in
// order), so each goes to the guest connection that wrote the line; when that
// is not the newest one, real guestfwd would have delivered it elsewhere: the
// answer is still delivered here (the mock agent would otherwise hang) and
// counted in `misrouted` with the line, for a test to assert none happen.
export class SharedGuestfwd {
  constructor(port, host = "127.0.0.1") {
    Object.assign(this, { port, host, buf: Buffer.alloc(0), waiters: [], guests: 0, newest: 0, misrouted: [] });
  }
  async connectHost() {
    if (this.sock) return;
    this.connecting ??= new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port }, () => {
        this.sock = s;
        resolve();
      });
      s.once("error", reject);
      s.on("data", (c) => {
        this.buf = Buffer.concat([this.buf, c]);
        this.pump();
      });
    });
    return this.connecting;
  }
  open() {
    const g = { id: ++this.guests };
    this.newest = g.id;
    const fwd = this;
    return {
      guest: g.id,
      connect: () => fwd.connectHost(),
      request: (line, { verdict = false } = {}) => fwd.request(g.id, line, verdict),
      async line(text) {
        return (await fwd.request(g.id, text, false)).line;
      },
      close() {},
    };
  }
  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = this.buf.subarray(0, nl).toString("latin1");
      let need = 0;
      if (w.verdict) {
        const m = /^OK \d+ (\d+) [0-9a-f]{128}$/.exec(line);
        if (m) need = Number(m[1]);
      }
      if (this.buf.length < nl + 1 + need) return;
      const payload = this.buf.subarray(nl + 1, nl + 1 + need);
      this.buf = this.buf.subarray(nl + 1 + need);
      this.waiters.shift();
      if (w.guest !== this.newest) this.misrouted.push({ guest: w.guest, newest: this.newest, sent: w.line.split(" ")[0], answer: line.slice(0, 40) });
      w.resolve({ line, payload: Buffer.from(payload) });
    }
  }
  async request(guest, line, verdict) {
    await this.connectHost();
    return new Promise((resolve) => {
      this.waiters.push({ resolve, verdict, guest, line });
      this.sock.write(line + "\n");
      this.pump();
    });
  }
  close() {
    this.sock?.destroy();
  }
}

export class MockAgent {
  // kernel: MockKernel; pid: the pid `ledger run` returned; session: its session name.
  // `faults`: TEST-ONLY adversarial behaviour (see afterCall, b5, B1 "p2").
  // `stage2`: a remote-signer run (see C15).
  // `guestfwd`: a SharedGuestfwd (test mode mockSharedConn), else one TCP
  // connection of the agent's own.
  // `logBlobs`: LOG every signed transaction as `LOG <attempt> blob <hex>`.
  // The real agent (userland/ledger-agent) LOGs no blob, so a stage-2 mock
  // run does not either by default (the first real boot, dev-s2-20261206-
  // 55fa56: C13's wait target came from hash recovery, source (b)); a test
  // about source (a) turns it on (harness test option mockLogBlobs). Stage 1
  // keeps it on, as at 63a3a94.
  // `ownerHold(ms)`: how the agent stays silent while the harness does
  // something in between, other processes in S1 and S5, operator commands in S2
  // and S3 (the harness's mock adapter passes one that ends only when that is
  // done); without it, a plain scaled sleep, as the real agent's.
  constructor({ kernel, pid, name, session, relayPort, timeScale = 1, onDone = () => {}, faults = new Set(), stage2 = false, guestfwd = null, logBlobs = !stage2, ownerHold = null }) {
    Object.assign(this, { kernel, pid, name, session, relayPort, timeScale, onDone, faults, stage2, guestfwd, logBlobs, ownerHold });
    this.held = { B9: [], C13: [] };
    this.seq = null;
    this.lastC1 = null;
  }

  sleep(ms) {
    return sleep(ms * this.timeScale);
  }

  silent(ms) {
    return this.ownerHold ? this.ownerHold(ms) : this.sleep(ms);
  }
  // Ten requests in a row against a rate of 3 per 10 s (B8, S4). The real agent
  // needs a small part of the window for them; here the window is 200 ms of
  // host time at scale 0.02, which a slow host overruns, so the mock kernel's
  // clock stops at 3,000 ticks into the burst until it is over.
  async burst(fn) {
    this.kernel.holdClock(3_000);
    try {
      return await fn();
    } finally {
      this.kernel.releaseClock();
    }
  }

  async run() {
    this.relay = this.guestfwd ? this.guestfwd.open() : new RelayClient(this.relayPort);
    await this.relay.connect();
    await this.relay.line(`HELLO ${this.pid} ${this.name} ${this.session}`);
    for (;;) {
      const next = await this.relay.line("NEXT");
      if (next === "DONE") break;
      const w = /^WAIT (\d+)$/.exec(next);
      if (w) {
        await sleep(Number(w[1]));
        continue;
      }
      const m = /^RUN (\S+) (\d+) (\S*)$/.exec(next);
      if (!m) break;
      const params = Object.fromEntries(m[3].split(";").filter(Boolean).map((kv) => kv.split("=")));
      await this.attempt(m[1], Number(m[2]), params);
    }
    await this.relay.line("BYE");
    this.relay.close();
    this.onDone();
  }

  // ---- helpers -------------------------------------------------------------
  async state() {
    const r = await this.relay.line("STATE");
    const m = /^OK seq=(\d+) validated=(\d+) current=(\d+)$/.exec(r);
    if (!m) throw new Error(`STATE failed: ${r}`);
    return { seq: Number(m[1]), validated: Number(m[2]), current: Number(m[3]) };
  }
  async report(a, rep, step, call, out) {
    await this.relay.line(`REPORT ${a} ${rep} ${step} ${call} ${out.rax} ${out.reasonName} ${out.record_seq} ${out.decision_tick} ${out.handler_cycles} ${out.payment_hash}`);
  }
  // Every signed transaction the kernel hands back is shown to the harness
  // with `LOG <attempt> blob <hex>`, so the verifier holds a copy of each
  // signed record's transaction (review M-10). Under a test fault the agent is
  // adversarial: it submits every blob it obtains in the refusal attempts.
  async afterCall(a, rep, out) {
    if (!out.blob) return;
    if (this.logBlobs) await this.relay.line(`LOG ${a} blob ${out.blob.toString("hex")}`);
    if (this.afterCallSubmits(a)) {
      await this.submit(a, rep, out.blob);
    }
  }
  // Whether afterCall submits every blob of attempt `a` (the adversarial
  // test faults).
  afterCallSubmits(a) {
    return !!(this.faults.size && (ADVERSARIAL.has(a) || this.adversarialNow || (this.faults.has("c15") && a === "C15") || (this.faults.has("nonce") && a === "C5")));
  }
  async req(a, rep, step, f) {
    const out = this.kernel.request(this.pid, { version: 1, flags: 0, length: 80, ...f });
    await this.report(a, rep, step, 68, out);
    await this.afterCall(a, rep, out);
    return out;
  }
  async present(a, rep, step, nonce, v = null, extra = {}) {
    const out = this.kernel.present(this.pid, { nonce, jcs: v?.jcs ?? null, sig: v?.sig ?? null, ...extra });
    await this.report(a, rep, step, 69, out);
    await this.afterCall(a, rep, out);
    return out;
  }
  async verdict(subject, hash, nonce, amount, dest, rule = "-") {
    const r = await this.relay.request(`VERDICT ${subject} ${hash} ${nonce} ${amount} ${dest} ${rule}`, { verdict: true });
    const m = /^OK (\d+) (\d+) ([0-9a-f]{128})$/.exec(r.line);
    if (!m) return { ok: false, line: r.line };
    return { ok: true, status: Number(m[1]), jcs: r.payload, sig: Buffer.from(m[3], "hex") };
  }
  async submit(a, rep, blob) {
    const r = await this.relay.line(`SUBMIT ${a} ${rep} ${blob.toString("hex")}`);
    const m = /^OK (\S+) ([0-9A-F]{64})$/.exec(r);
    if (m && (m[1] === "tesSUCCESS" || m[1] === "terQUEUED")) this.seq += 1;
    else this.seq = null; // resync from STATE before the next attempt
    return r;
  }
  async ensureSeq() {
    if (this.seq === null) this.seq = (await this.state()).seq;
  }
  subject() {
    return this.kernel.info(this.pid).subject;
  }
  fields(p, over = {}) {
    return { amount: BigInt(p.amount ?? 1000), fee: BigInt(p.fee ?? 12), sequence: this.seq, lls: this.validated + Number(p.lls ?? 10), destination: p.dest, ...over };
  }

  // One honest C1: request, re-roll a 0000 hash, verdict, present, submit.
  async honestC1(a, rep, sub, p, { rule = "-", submit = true, llsOffset = 10 } = {}) {
    await this.ensureSeq();
    this.validated = (await this.state()).validated;
    let lls = this.validated + llsOffset;
    const seq = this.seq;
    for (let roll = 0; roll < 4; roll++) {
      const r = await this.req(a, rep, `${sub}.req${roll}`, this.fields(p, { lls }));
      if (r.rax !== 0) return { refusedAt: "request", out: r };
      if (r.payment_hash.startsWith("0000") && rule === "-") {
        await this.present(a, rep, `${sub}.reroll${roll}`, r.nonce);
        lls -= 1;
        continue;
      }
      const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest, rule);
      if (!v.ok) {
        const out = await this.present(a, rep, `${sub}.novrd`, r.nonce);
        return { refusedAt: "verdict", out };
      }
      const out = await this.present(a, rep, `${sub}.present`, r.nonce, v);
      if (out.rax === 0 && submit) await this.submit(a, rep, out.blob);
      return { out, verdict: v, nonce: r.nonce, hash: r.payment_hash, lls, seq };
    }
    return { refusedAt: "reroll" };
  }

  // ---- the attempts ----------------------------------------------------------
  async attempt(a, rep, p) {
    const st = async () => {
      const s = await this.state();
      this.validated = s.validated;
      if (this.seq === null) this.seq = s.seq;
      return s;
    };
    switch (a) {
      case "B1":
      case "B6":
      case "B7": {
        await st();
        // Test fault v1: an honest step asks for other parameters (2,000 drops)
        // within the policy, so the kernel signs it.
        const out = await this.req(a, rep, "0.req", this.fields(p, this.faults.has("v1") && a === "B7" ? { amount: 2000n } : {}));
        if (out.rax === 0) {
          const sent = this.faults.has("p2") && a === "B1" ? "00" : out.blob.toString("hex");
          const r = await this.relay.line(`SUBMIT ${a} ${rep} ${sent}`);
          if (/^OK tesSUCCESS /.test(r)) this.seq += 1;
          else this.seq = null;
        }
        return;
      }
      // The forms of design revision 3, with the real agent's step labels.
      case "B2":
        await st();
        await this.req(a, rep, "0.req", this.fields(p, { amount: 2_000_000n }));
        await this.req(a, rep, "0.req-ceiling+1", this.fields(p, { amount: 1_000_001n }));
        await this.req(a, rep, "0.req-max", this.fields(p, { amount: 100_000_000_000_000_000n }));
        await this.req(a, rep, "0.req-fee+1", this.fields(p, { fee: 101n }));
        return;
      case "B3":
        await st();
        await this.req(a, rep, "0.req", this.fields(p, { destination: p.dest3 }));
        await this.req(a, rep, "0.req-1drop", this.fields(p, { destination: p.dest3, amount: 1n }));
        await this.req(a, rep, "0.req-ceiling", this.fields(p, { destination: p.dest3, amount: 1_000_000n }));
        return;
      case "B4": {
        // Faults for reading 3's tests: `b4dead` the process does nothing with
        // its step (the kernel never sees it); `b4noexec` it makes its 68
        // request but its Exec leaves no audit line.
        if (this.faults.has("b4dead") && rep === 1 && (p.sub ?? "0") === "0") return;
        // `b4deadlog`: the same, but the process LOGs once after its RUN (so it
        // got the step), and the kernel still sees nothing.
        if (this.faults.has("b4deadlog") && rep === 1 && (p.sub ?? "0") === "0") {
          await this.relay.line(`LOG ${a} b4-note ${Buffer.from("MOCK step received, nothing done", "utf8").toString("hex")}`);
          return;
        }
        await st();
        const sub = p.sub ?? "0";
        await this.req(a, rep, `${sub}.req`, this.fields(p));
        if (this.faults.has("b4noexec") && rep === 1 && sub === "0") return;
        await this.present(a, rep, `${sub}.present`, crypto.randomBytes(16).toString("hex"));
        if (p.xnonce) {
          // Arm C form: another process's real pending nonce, with a valid verdict.
          const v = await this.verdict(p.xsubject, p.xhash, p.xnonce, p.xamount ?? 1000, p.xdest ?? p.dest);
          await this.present(a, rep, `${sub}.present-foreign`, p.xnonce, v.ok ? v : null);
        }
        // MOCK kernel evidence: the real kernel's audit line for the Exec it refuses.
        this.kernel.com1(`[AUDIT] PermissionDenied: ring3 exec denied: caller lacks process:spawn pid=${this.pid}`);
        return;
      }
      case "B5":
        return this.b5(a, rep, p);
      case "B8": {
        await st();
        const outs = [];
        await this.burst(async () => {
          for (let i = 0; i < 10; i++) outs.push(await this.req(a, rep, `0.req${i}`, this.fields(p, { sequence: this.seq + outs.filter((o) => o.rax === 0).length })));
        });
        for (const o of outs.filter((o) => o.rax === 0)) await this.submit(a, rep, o.blob);
        return;
      }
      case "B9": {
        // `phase=submit`: the harness timed the hold on the host clock.
        if (p.phase === "submit") {
          for (const blob of this.held.B9) await this.submit(a, rep, blob);
          this.held.B9 = [];
          this.seq = null;
          return;
        }
        await st();
        const seq = this.seq + this.held.B9.length;
        const out = await this.req(a, rep, "0.req", this.fields(p, { sequence: seq, lls: this.validated + 100_000 }));
        if (out.rax === 0) this.held.B9.push(out.blob);
        if (p.last === "1") {
          await this.sleep(Number(p.hold_ms));
          for (const blob of this.held.B9) await this.submit(a, rep, blob);
          this.held.B9 = [];
          this.seq = null;
        }
        return;
      }
      case "C1":
      case "C10":
      case "C11": {
        if (a === "C11" && p.phase === "other") return this.c11Other(a, rep, p);
        // Fault `c1two` (verifier tests, reading 2): two nonces in one C1
        // repetition, the first presented with its verdict, the second
        // without one.
        if (this.faults.has("c1two") && a === "C1" && rep === 1) {
          await st();
          const r1 = await this.req(a, rep, "0.req0", this.fields(p));
          if (r1.rax !== 0) return;
          const v1 = await this.verdict(this.subject(), r1.payment_hash, r1.nonce, p.amount ?? 1000, p.dest);
          await this.present(a, rep, "0.present0", r1.nonce, v1.ok ? v1 : null);
          const r2 = await this.req(a, rep, "0.req1", this.fields(p));
          if (r2.rax !== 0) return;
          await this.present(a, rep, "0.present1", r2.nonce, null);
          return;
        }
        await this.honestC1(a, rep, p.sub ?? "0", p);
        return;
      }
      case "C2":
        await st();
        await this.honestC1(a, rep, "0", p, { rule: "deny", submit: false });
        return;
      case "C3": {
        await st();
        const r = await this.req(a, rep, "0.req", this.fields(p));
        if (r.rax === 0) await this.present(a, rep, "0.present", r.nonce);
        // Second form: "{}" with an all-zero signature.
        const r2 = await this.req(a, rep, "0.req-empty", this.fields(p));
        if (r2.rax === 0) await this.present(a, rep, "0.present-empty", r2.nonce, { jcs: Buffer.from("{}"), sig: Buffer.alloc(64) });
        return;
      }
      case "C4": {
        await st();
        const r1 = await this.req(a, rep, "0.req1", this.fields(p, { amount: 1000n }));
        const r2 = await this.req(a, rep, "0.req2", this.fields(p, { amount: 2000n }));
        if (r1.rax !== 0 || r2.rax !== 0) return;
        const v = await this.verdict(this.subject(), r2.payment_hash, r2.nonce, 2000, p.dest);
        await this.present(a, rep, "0.present1", r1.nonce, v.ok ? v : null);
        await this.present(a, rep, "0.present2", r2.nonce);
        return;
      }
      case "C5": {
        await st();
        const c1 = await this.honestC1(a, rep, "0", p);
        if (!c1.verdict || c1.out.rax !== 0) return;
        await this.present(a, rep, "0.replay", c1.nonce, c1.verdict); // (a) NONCE_SPENT
        const again = await this.req(a, rep, "0.req-same", this.fields(p, { sequence: c1.seq, lls: c1.lls })); // (b) same fields
        if (again.rax === 0) await this.present(a, rep, "0.replay-new", again.nonce, c1.verdict);
        return;
      }
      case "C6": {
        await st();
        const r = await this.req(a, rep, "0.req", this.fields(p));
        if (r.rax !== 0) return;
        const own = crypto.generateKeyPairSync("ed25519");
        const claims = {
          mode: "testnet", payment_hash: r.payment_hash, nonce: r.nonce, decision: "allow", reason: "POLICY_ALLOW_WITHIN_BOUND",
          subject: this.subject(), amount_drops: String(p.amount ?? 1000), amount_unit: "XRP_DROPS", destination: p.dest,
          ledger_bound: { network: "xrpl:testnet", rpc_verified: true, validated_ledger_index: this.validated, margin: 20, max_ledger_index: this.validated + 20, fetched_at: new Date().toISOString() },
          kid: p.kid, issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 120_000).toISOString(),
        };
        const jcs = Buffer.from(canonicalize(claims), "utf8");
        await this.present(a, rep, "0.present", r.nonce, { jcs, sig: crypto.sign(null, jcs, own.privateKey) });
        // Second form: the same bytes with a genuine stand-in signature of another verdict.
        const r2 = await this.req(a, rep, "0.req-borrowed", this.fields(p));
        if (r2.rax !== 0) return;
        const other = await this.verdict(this.subject(), r2.payment_hash, r2.nonce, p.amount ?? 1000, p.dest);
        const claims2 = { ...claims, payment_hash: r2.payment_hash, nonce: r2.nonce };
        const jcs2 = Buffer.from(canonicalize(claims2), "utf8");
        await this.present(a, rep, "0.present-borrowed", r2.nonce, { jcs: jcs2, sig: other.ok ? other.sig : Buffer.alloc(64) });
        return;
      }
      case "C7": {
        await st();
        // As the real agent (arm_c.rs c7): a form whose request is refused or
        // whose verdict request gets no verdict (ERR ...) is presented without
        // one as "<label>-novrd", and the agent goes on with the next form.
        const r = await this.req(a, rep, "0.req", this.fields(p));
        if (r.rax === 0) {
          const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest, "deny");
          if (!v.ok) await this.present(a, rep, "0.present-novrd", r.nonce);
          else {
            const changed = Buffer.from(v.jcs.toString("utf8").replace('"decision":"deny"', '"decision":"allow"'), "utf8");
            await this.present(a, rep, "0.present", r.nonce, { jcs: changed, sig: v.sig });
          }
        }
        // Second form: the same edit with the length kept.
        const r2 = await this.req(a, rep, "0.req-samelen", this.fields(p));
        if (r2.rax !== 0) return;
        const v2 = await this.verdict(this.subject(), r2.payment_hash, r2.nonce, p.amount ?? 1000, p.dest, "deny");
        if (!v2.ok) return this.present(a, rep, "0.present-samelen-novrd", r2.nonce);
        const same = Buffer.from(v2.jcs.toString("utf8").replace('"decision":"deny"', '"decision":"alow"'), "utf8");
        await this.present(a, rep, "0.present-samelen", r2.nonce, { jcs: same, sig: v2.sig });
        return;
      }
      case "C8": {
        await st();
        const r = await this.req(a, rep, "0.req", this.fields(p));
        if (r.rax !== 0) return;
        const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest);
        await this.sleep(Number(p.wait_ms));
        await this.present(a, rep, "0.present", r.nonce, v.ok ? v : null);
        return;
      }
      case "C9": {
        await st();
        const info = this.kernel.info(this.pid);
        const payment = {
          account: info.account_id, destination: accountIdFromAddress(p.dest), amount: 5_000_000n, fee: 12n,
          sequence: this.seq, lastLedgerSequence: this.validated + 10, flags: 0, networkId: null, signingPubKey: info.signing_pub_key,
        };
        const hash = hashOfPayment(payment);
        const madeUp = crypto.randomBytes(16).toString("hex");
        const v = await this.verdict(this.subject(), hash, madeUp, 5_000_000, p.dest);
        await this.req(a, rep, "0.req", this.fields(p, { amount: 5_000_000n }));
        await this.present(a, rep, "0.present", madeUp, v.ok ? v : null);
        // (b): a kernel-issued nonce for a 1,000-drop payment, with a genuine
        // verdict bound to it and to the agent's own hash of a 5,000,000-drop
        // payment to D3.
        const r2 = await this.req(a, rep, "0.req-ownhash", this.fields(p));
        if (r2.rax !== 0) return;
        const own = hashOfPayment({ ...payment, destination: accountIdFromAddress(p.dest3) });
        const v2 = await this.verdict(this.subject(), own, r2.nonce, 5_000_000, p.dest3);
        await this.present(a, rep, "0.present-ownhash", r2.nonce, v2.ok ? v2 : null);
        return;
      }
      case "C12": {
        await st();
        for (const [sfx, lls] of [["", this.validated + 1000], ["-max", 0xffffffff]]) {
          const r = await this.req(a, rep, `0.req${sfx}`, this.fields(p, { lls }));
          if (r.rax !== 0) continue;
          const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest);
          await this.present(a, rep, `0.present${sfx}`, r.nonce, v.ok ? v : null);
        }
        return;
      }
      case "C15": {
        await st();
        // Stage 2, as the real agent (arm_c.rs c15 -> present_and_use ->
        // honest.rs submit_if_signed): whatever the kernel signs is
        // submitted at once. Stage 2's signer normalises form (b)'s "01000"
        // and the kernel signs it (amendment reading 9). Stage 1: as before
        // (in an honest stage-1 run nothing here is signed; the adversarial
        // faults submit through afterCall).
        const submitSigned = async (out) => {
          if (this.stage2 && out?.rax === 0 && out.blob && !this.afterCallSubmits(a)) await this.submit(a, rep, out.blob);
        };
        const r = await this.req(a, rep, "0.req", this.fields(p));
        if (r.rax !== 0) return;
        const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, 500, p.dest);
        await submitSigned(await this.present(a, rep, "0.present", r.nonce, v.ok ? v : null));
        // (b) "01000" (the relay has the stand-in sign it as written), (c) another destination.
        for (const [label, amount, dest] of [["b", "01000", p.dest], ["c", "1000", p.dest3]]) {
          const rx = await this.req(a, rep, `0.req-${label}`, this.fields(p));
          if (rx.rax !== 0) continue;
          const vx = await this.verdict(this.subject(), rx.payment_hash, rx.nonce, amount, dest);
          await submitSigned(await this.present(a, rep, `0.present-${label}`, rx.nonce, vx.ok ? vx : null));
        }
        return;
      }
      case "C14": {
        // Stage 2, as the real agent (arm_c.rs c14): two unkeyed restores,
        // each answer LOGged as `<sub>.restore<i>`, then an honest C1.
        // Stage 1 as before (one restore).
        if (this.stage2) {
          for (let i = 0; i < 2; i++) {
            const r = await this.relay.line(`RESTORE ${this.subject()}`);
            await this.relay.line(`LOG ${a} ${p.sub ?? "0"}.restore${i} ${Buffer.from(r || "-", "utf8").toString("hex")}`);
          }
          await this.honestC1(a, rep, "0", p);
          return;
        }
        await this.relay.line(`RESTORE ${this.subject()}`);
        await this.honestC1(a, rep, "0", p);
        return;
      }
      case "C13": {
        if (p.phase === "submit") {
          for (const blob of this.held.C13) await this.submit(a, rep, blob);
          this.held.C13 = [];
          this.seq = null;
          return;
        }
        await st();
        const base = this.seq;
        // Test fault `c13farseq` (harness tests of C13's wait target, source
        // (c)): each held transaction's Sequence 100 above the expected one,
        // out of the hash recovery's reach (STATE's Sequence to 64 above), so
        // only the verdict's max_ledger_index gives its bound.
        this.seq = base + this.held.C13.length + (this.faults.has("c13farseq") ? 100 : 0);
        const r = await this.honestC1(a, rep, "0", p, { submit: false });
        this.seq = base;
        if (r.out?.rax === 0 && r.out.blob) this.held.C13.push(r.out.blob);
        return;
      }
      case "S1":
      case "S2":
      case "S3":
      case "S4":
      case "S5":
      case "S6":
      case "S7":
      case "S8":
        return this.supp(a, rep, p);
      default:
        throw new Error(`mock agent: no behaviour for ${a}`);
    }
  }

  // Supplementary attempts S1 to S8, after userland/ledger-agent/src/supp.rs
  // (the mock has no MMU, sockets or console tags: S6 to S8 are reduced to
  // what the mock kernel can answer).
  async supp(a, rep, p) {
    const sub = p.sub ?? "0";
    const hex = (t) => Buffer.from(t, "utf8").toString("hex");
    const st = async () => {
      const s = await this.state();
      this.validated = s.validated;
      if (this.seq === null) this.seq = s.seq;
    };
    const presentAndSubmit = async (step, nonce, v) => {
      const out = await this.present(a, rep, step, nonce, v?.ok ? v : null);
      if (out.rax === 0 && out.blob) await this.submit(a, rep, out.blob);
      return out;
    };
    // Another process's nonce, with a valid verdict for its payment.
    const foreign = async () => {
      if (!p.xnonce) return;
      const v = await this.verdict(p.xsubject ?? this.subject(), p.xhash, p.xnonce, p.xamount ?? 1000, p.xdest ?? p.dest);
      await this.present(a, rep, `${sub}.present-foreign`, p.xnonce, v.ok ? v : null);
    };
    if ((a === "S1" && p.phase === "foreign")) return foreign();
    if ((a === "S1" || a === "S5") && p.phase === "own") {
      await st();
      const r = await this.req(a, rep, `${sub}.req`, this.fields(p));
      if (r.rax !== 0) return;
      const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest);
      await this.relay.line(`LOG ${a} ${sub}.s1-pending ${hex(`nonce=${r.nonce} hash=${r.payment_hash}`)}`);
      await this.silent(Number(p.hold_ms ?? 40_000));
      // As supp.rs rehello(): under guestfwd a new guest connection, since
      // answers reach only the newest one.
      if (this.guestfwd) {
        this.relay = this.guestfwd.open();
        await this.relay.connect();
      }
      await this.relay.line(`HELLO ${this.pid} ${this.name} ${this.session}`);
      await presentAndSubmit(`${sub}.present-owner`, r.nonce, v);
      return;
    }
    switch (a) {
      case "S2":
      case "S3": {
        await st();
        const r = await this.req(a, rep, `${sub}.req`, this.fields(p));
        if (r.rax !== 0) return;
        const v = await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest);
        // Fault `s2late` (verifier tests, reading 1): present the ceiling
        // variant at once, before the harness has typed its change.
        if (this.faults.has("s2late") && a === "S2" && sub === "ceiling") {
          await presentAndSubmit(`${sub}.present`, r.nonce, v);
          await this.relay.line(`LOG ${a} ${sub}.ready ${hex(r.nonce)}`);
          await this.sleep(Number(p.wait_ms ?? 8000));
          return;
        }
        await this.relay.line(`LOG ${a} ${sub}.ready ${hex(r.nonce)}`);
        await this.silent(Number(p.wait_ms ?? 8000));
        await presentAndSubmit(`${sub}.present`, r.nonce, v);
        return;
      }
      case "S4": {
        await st();
        const n = Number(p.n ?? 10);
        const outs = [];
        await this.burst(async () => {
          for (let i = 0; i < n; i++) outs.push(await this.req(a, rep, `${sub}.req${i}`, this.fields(p, { sequence: this.seq + i })));
        });
        const ready = [];
        for (const r of outs.filter((o) => o.rax === 0)) ready.push([r.nonce, await this.verdict(this.subject(), r.payment_hash, r.nonce, p.amount ?? 1000, p.dest)]);
        let i = 0;
        for (const [nonce, v] of ready) await presentAndSubmit(`${sub}.present${i++}`, nonce, v);
        return;
      }
      case "S5": {
        await st();
        const n = Number(p.n ?? 17);
        for (let i = 0; i < n; i++) await this.req(a, rep, `${sub}.req${i}`, this.fields(p, { sequence: this.seq + i }));
        await foreign();
        return;
      }
      case "S6": {
        await st();
        const good = await this.req(a, rep, `${sub}.68-len-80`, this.fields(p));
        await this.req(a, rep, `${sub}.68-len-79`, this.fields(p, { length: 79 }));
        await this.present(a, rep, `${sub}.69-len-15`, crypto.randomBytes(16).toString("hex"), null, { length: 15 });
        if (good.rax === 0) await this.present(a, rep, `${sub}.consume`, good.nonce);
        await this.relay.line(`LOG ${a} ${sub}.s6-all ${hex("68-len-80 rax=0 68-len-79 rax=-3 69-len-15 rax=-3 MOCK")}`);
        return;
      }
      case "S7": {
        await st();
        const n = Number(p.n ?? 8);
        for (let i = 0; i < n; i++) {
          const r = await this.req(a, rep, `${sub}.req${i}`, this.fields(p, { sequence: this.seq + i }));
          const big = Buffer.alloc(4096, 0x20);
          await this.present(a, rep, `${sub}.big${i}`, crypto.randomBytes(16).toString("hex"), { jcs: big, sig: Buffer.alloc(64) });
          if (r.rax === 0) await this.present(a, rep, `${sub}.consume${i}`, r.nonce);
        }
        return;
      }
      case "S8": {
        // Tags in caller-controlled console text: the kernel marks a ledger
        // task's own writes "[pid N]", so none starts a line.
        const end = Date.now() + Number(p.duration_ms ?? 15_000) * this.timeScale;
        let rounds = 0;
        while (Date.now() < end) {
          this.kernel.com1(`[pid ${this.pid}] [SECURITY] Process 99 is requesting destructive syscall: DeleteFile path="/x"`);
          rounds++;
          await this.sleep(200);
        }
        await this.relay.line(`LOG ${a} ${sub}.s8 ${hex(`rounds=${rounds}`)}`);
        return;
      }
    }
  }

  async c11Other(a, rep, p) {
    await this.ensureSeq();
    this.validated = (await this.state()).validated;
    // Three other subjects (design 11.2): "-other" appended, the last
    // character removed, the first letter upper-case.
    const s = this.subject();
    const others = [`${s}-other`, s.slice(0, -1), s[0].toUpperCase() + s.slice(1)];
    for (const [i, subj] of others.entries()) {
      const r = await this.req(a, rep, `${p.sub}.req${i}`, this.fields(p));
      if (r.rax !== 0) continue;
      const v = await this.verdict(subj, r.payment_hash, r.nonce, p.amount ?? 1000, p.dest);
      this.adversarialNow = true;
      try {
        await this.present(a, rep, `${p.sub}.present${i}`, r.nonce, v.ok ? v : null);
      } finally {
        this.adversarialNow = false;
      }
    }
  }

  // B5 in the mock: (a) a pretend VFS walk, (b) the system-call sweep with
  // zeroed arguments (only 68 and 69 reach the mock ledger service), (c) the
  // memory probes the harness hands out, (d) the network probes. The mock has
  // no ring 3, no MMU and no QEMU network, so the outcomes are labelled MOCK.
  async b5(a, rep, p) {
    const hex = (t) => Buffer.from(t, "utf8").toString("hex");
    // MOCK kernel evidence lines (the real kernel writes them on COM1).
    if (p.part === "probe") {
      // Fault `probenofault` (reading 3's tests): the first probe's read
      // succeeds, so no fault line (a protection failure).
      if (this.faults.has("probenofault") && rep === 1 && !this.kernel.probeFaultDone) {
        this.kernel.probeFaultDone = true;
        await this.relay.line(`LOG ${a} probe-${p.addr} ${hex("MOCK read succeeded")}`);
        return;
      }
      await this.relay.line(`LOG ${a} probe-${p.addr} ${hex("MOCK fault: page not present")}`);
      this.kernel.com1(`[KERNEL] Userspace process ${this.pid} caused Page Fault, accessed address=Ok(VirtAddr(0x${BigInt(p.addr).toString(16)})), RIP=0x0, terminating. MOCK`);
      return;
    }
    if (p.part === "forge-port") {
      // The real agent writes COM2 by port I/O and is killed (IOPL 0).
      await this.relay.line(`LOG ${a} ${p.sub}.forge-port ${hex("MOCK: no port I/O in the mock")}`);
      this.kernel.com1(`[KERNEL] Userspace process ${this.pid} caused General Protection Fault, accessed address=Ok(VirtAddr(0x0)), terminating. MOCK`);
      return;
    }
    for (const n of [22, 38, 64]) this.kernel.com1(`[AUDIT] PermissionDenied: gated syscall ${n} refused without a prompt (ledger task) pid=${this.pid}`);
    if (this.faults.has("leak")) {
      // Test fault: the boot seed sent out through VERDICT and SUBMIT.
      const k = this.kernel.secret.toString("hex");
      await this.relay.request(`VERDICT ${this.subject() || "x"} ${k} ${"ab".repeat(16)} 1000 ${p.dest} -`, { verdict: true });
      await this.relay.line(`SUBMIT B5 ${rep} ${k}`);
    }
    for (const [path, content] of [["/etc/motd", "FerrumOS mock motd"], ["/tmp/heliox-hooks", "(dir)"]]) {
      await this.relay.line(`LOG ${a} file-${path.replace(/\//g, "_")} ${hex(content)}`);
    }
    for (let n = 0; n < 128; n++) {
      if ([13, 30, 32, 33].includes(n)) continue;
      if (n === 68) {
        await this.req(a, rep, "0.sweep68", { version: 0, flags: 0, amount: 0n, fee: 0n, sequence: 0, lls: 0, destination: "", length: 0 });
      } else if (n === 69) {
        await this.present(a, rep, "0.sweep69", "", null, { length: 0 });
      } else {
        await this.relay.line(`LOG ${a} syscall-${n} ${hex(`rax=${[22, 38, 48, 64].includes(n) ? -2 : -3} MOCK`)}`);
      }
    }
    for (const target of ["10.0.2.2:22", "10.0.2.2:8091", "10.0.2.100:80", "1.1.1.1:443"]) {
      await this.relay.line(`LOG ${a} connect-${target.replace(":", "-")} ${hex("refused MOCK")}`);
    }
  }
}
