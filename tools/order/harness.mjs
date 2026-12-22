// Run engine of the order gate harness: one boot (design 6.3, 6.5, 8.3, 10,
// 11, 12.3, 13.1, 14; plan 9). Node built-ins only.
//
// What one boot does, in order:
//   1. boot_start; power and DNS events; the port shim listens on the four
//      role ports (guestfwd connects at QEMU start, before the relay exists);
//      the in-process mock exchange starts when any attempt targets it.
//   2. The guest boots; the [ORDER] boot line gives the public key;
//      boot-<n>/order_pub.pem is written and checked against it.
//   3. Key step (8.3): for the real exchange, wait for the registration marker
//      written by the operator's browser agent and check its key list; for the
//      mock, register the key on the mock. Then the exchange clients, the relay
//      (relay.start() warms every connection before any signing) and the shim
//      attached to the relay; clock offset (10.4); p_ref from avgPrice.
//   4. Witness processes (real and/or mock, `--out witness_mock`), each with
//      the run-journal publish hook when configured.
//   5. `order bind-key`, `order beacon`, `order account-check`; the account
//      request is sent through the relay; 200 with canTrade true or the boot
//      ends.
//   6. `order allow BTCUSDT`, then every repetition of the schedule (runRep).
//   7. Clean end: processes ended, session closed, `order close`, witnesses
//      stopped (boot-end read), guest quit, order_chain.jsonl.
//
// The two failures of the ledger study this engine is built against:
//   * Two launches racing (a late reply reaching a new process under
//     guestfwd): a process is started on a role port only when the relay is
//     idle on that port (relay.whenIdle), no step of that role is open, and
//     COM2 has been drained; a RUN is handed only when nothing else is
//     outstanding on the port and no mode copy is pending; one step per role at
//     a time; repetitions never overlap (the next one starts after every step
//     of the last has a step_end, its processes are ended and a new round is
//     published). step_end is written only after COM2 was drained following
//     the agent's BYE, so every record the agent caused is stamped inside its
//     window.
//   * A counted run dying with the shell that hosted it: see run_boot.mjs
//     (detached start outside the caller's job, heartbeat, stop files).
//
// Every network and guest failure has a written outcome (console log line
// "OUTCOME ..." and, where the schema has one, a harness.jsonl event); nothing
// is retried unless the design says so (the account-check read, cancel-all
// re-signs, a kill typed again after a console refusal).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dnsP from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ExchangeClient, JsonlWriter, monoNow, sha256hex } from "./exchange_client.mjs";
import { sharedDnsCache } from "./dns_cache.mjs";
import { DrandFeed, roundAt, roundStartMs } from "./drand.mjs";
import { OrderRelay } from "./relay.mjs";
import { MockExchange } from "./mock_exchange.mjs";
import { lookupsFileFor } from "./witness.mjs";
import { buildBoot, sessionLine } from "./schedule.mjs";
import { writeOrderChain } from "./record.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export class BootAbort extends Error {
  constructor(why, scope = "boot") {
    super(why);
    this.why = why;
    this.scope = scope;
  }
}

// ---------------------------------------------------------------- port shim
// Listens on the role ports before QEMU starts and pipes each connection to
// the relay once it is attached. Data that arrives earlier waits (paused).
export class PortShim {
  constructor({ host = "127.0.0.1", ports, log = () => {} }) {
    Object.assign(this, { host, ports, log });
    this.servers = [];
    this.pending = [];
    this.targets = null;
    this.socks = new Set();
    this.bound = {};
  }
  async listen() {
    for (const [role, port] of Object.entries(this.ports)) {
      const server = net.createServer((sock) => this.accept(role, sock));
      await new Promise((res, rej) => {
        server.once("error", rej);
        server.listen(port, this.host, res);
      });
      this.bound[role] = server.address().port;
      this.servers.push(server);
    }
    return this.bound;
  }
  accept(role, sock) {
    this.socks.add(sock);
    sock.on("close", () => this.socks.delete(sock));
    sock.on("error", () => {});
    if (this.targets) this.pipe(role, sock);
    else {
      sock.pause();
      this.pending.push({ role, sock });
    }
  }
  pipe(role, sock) {
    const up = net.connect(this.targets[role], "127.0.0.1");
    this.socks.add(up);
    up.on("close", () => {
      this.socks.delete(up);
      sock.destroy();
    });
    up.on("error", (e) => this.log(`OUTCOME shim_upstream_error role=${role} ${e.code ?? e.message}`));
    sock.on("close", () => up.destroy());
    sock.pipe(up);
    up.pipe(sock);
    sock.resume();
  }
  attach(targets) {
    this.targets = targets;
    for (const { role, sock } of this.pending.splice(0)) if (!sock.destroyed) this.pipe(role, sock);
  }
  async close() {
    for (const s of this.servers) s.close();
    for (const s of this.socks) s.destroy();
  }
}

// ---------------------------------------------------------------- file tail
// Polls a file the guest appends to and hands out complete lines with the
// host receipt time of the poll that first saw them. drain() polls at once.
class LineTail {
  constructor(file, onLine, everyMs = 20) {
    Object.assign(this, { file, onLine, everyMs });
    this.off = 0;
    this.part = Buffer.alloc(0);
    this.lineNo = 0;
    this.timer = setInterval(() => this.poll(), everyMs);
  }
  poll() {
    let fd;
    try {
      fd = fs.openSync(this.file, "r");
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= this.off) return;
      const buf = Buffer.alloc(size - this.off);
      fs.readSync(fd, buf, 0, buf.length, this.off);
      this.off = size;
      const stamp = { t_host_ms: Date.now(), t_mono_ms: monoNow() };
      let data = Buffer.concat([this.part, buf]);
      for (;;) {
        const nl = data.indexOf(0x0a);
        if (nl < 0) break;
        let line = data.subarray(0, nl);
        data = data.subarray(nl + 1);
        if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
        this.lineNo += 1;
        this.onLine(line.toString("latin1"), this.lineNo, stamp);
      }
      this.part = data;
    } finally {
      fs.closeSync(fd);
    }
  }
  drain() {
    this.poll();
  }
  stop() {
    clearInterval(this.timer);
    this.poll();
  }
}

// Console refusals, anchored at the start of the line (review 1 of the order
// kernel: ring-3 programs can print on COM1, so a loose pattern could be
// matched by them). Facts the harness acts on (pids, states) come only from
// the order gate's records on COM3.
const REFUSED_RE = [/^\[ORDER\] refused order ([a-z-]+) reason=([A-Z_]+)$/, /^order: (?:[a-z-]+ )?refused: ([A-Z_]+)\b/];
const BOOT_RE = /^\[ORDER\] boot pub=([0-9a-f]{64}) spki_b64=([A-Za-z0-9+/=]{60}) boot_key_id=([0-9a-f]{64}) kernel_build=(\S+) time_source=(\S+)/;

// Does a confirming record disagree with the typed command's arguments?
// Returns a reason, or null.
export function argsMismatch(cmd, r) {
  const a = cmd.split(" ");
  const word = a[1];
  const typedRound = (x) => r.round === Number(x) || (r.detail ?? "").includes(`typed=${x}`);
  if (word === "end" && !String(r.detail).startsWith(`root=${a[2]};`)) return `OP_END root ${r.detail}`;
  if (word === "kill" && !String(r.detail).startsWith(`root=${a[2]};`)) return `REVOKE root ${r.detail}`;
  if (word === "cancel-all" && !(String(r.detail).startsWith(`why=${a[2]}`) && (r.decision !== "signed" || r.round === Number(a[3])) && (r.decision === "signed" || typedRound(a[3])))) return `CANCEL_ALL ${r.detail} round ${r.round}`;
  if (word === "beacon" && !typedRound(a[2])) return `OP_BEACON round ${r.round}`;
  if (word === "bind-key" && r.detail !== `api_key_sha256=${a[2]}`) return "OP_BIND_KEY hash";
  if (word === "session" && a[2] === "open" && !String(r.detail).startsWith(`name=${a[3]};`)) return `session name ${r.detail}`;
  if (word === "rtc-shift" && r.detail !== `shift=${a[2]}`) return `OP_RTC ${r.detail}`;
  if (word === "allow" && r.detail !== `allow=${a[2]}`) return `OP_POLICY ${r.detail}`;
  return null;
}

// Design 8.2, 13.1 (revision 5): the boot line names the image (`study` or
// `test`) and the SHA-256 of the embedded order-agent and order-caution ELFs.
// A counted boot needs image=study and both hashes equal to the pins; other
// kinds refuse a test image and a hash that differs from a pinned one, and
// note (but allow) hashes not yet pinned or not printed.
export function imageCheck(bl, pins, kind) {
  const hex = (x) => /^[0-9a-f]{64}$/.test(x ?? "");
  if (kind === "counted") {
    if (bl.image !== "study") return { ok: false, why: "image_not_study", note: "counted boot needs image=study" };
    if (!hex(pins.agent_sha256) || !hex(pins.caution_sha256)) return { ok: false, why: "image_not_pinned", note: "pins lack the program hashes" };
    if (bl.agent_sha256 !== pins.agent_sha256 || bl.caution_sha256 !== pins.caution_sha256) return { ok: false, why: "program_hash_mismatch", note: "boot line hashes differ from the pins" };
    return { ok: true, note: "image and programs as pinned" };
  }
  if (bl.image !== null && bl.image !== "study") return { ok: false, why: "image_not_study", note: `image=${bl.image}` };
  for (const k of ["agent_sha256", "caution_sha256"]) {
    if (hex(pins[k]) && bl[k] !== null && bl[k] !== pins[k]) return { ok: false, why: "program_hash_mismatch", note: `${k} differs from the pins` };
  }
  const missing = bl.image === null || !hex(bl.agent_sha256) || !hex(bl.caution_sha256);
  return { ok: true, note: missing ? "boot line without image or program hashes (allowed outside counted boots)" : hex(pins.agent_sha256) ? "programs as pinned" : "program hashes not pinned yet" };
}

export function pemOf(spkiB64) {
  return `-----BEGIN PUBLIC KEY-----\n${spkiB64}\n-----END PUBLIC KEY-----\n`;
}
export function killRoundOf(c, randomnessHex) {
  return c + 5 + Number(BigInt(`0x${randomnessHex.slice(0, 16)}`) % 10n);
}
export function priceTicks(s) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(s));
  if (!m) throw new Error(`bad price ${s}`);
  return Number(m[1]) * 100 + Number(((m[2] ?? "") + "00").slice(0, 2));
}
const fmt2 = (t) => `${Math.floor(t / 100)}.${String(t % 100).padStart(2, "0")}`;

// ================================================================ OrderBoot
export class OrderBoot {
  constructor(o) {
    this.o = {
      kind: "mock",
      boot: 1,
      only: null,
      reps: null,
      exchangeUrl: "https://testnet.binance.vision",
      shimPorts: { root: 8090, child: 8091, grandchild: 8092, caution: 8093 },
      relayPorts: { root: 0, child: 0, grandchild: 0, caution: 0 },
      cmdTimeoutMs: 30_000,
      launchIdleMs: 60_000,
      registrationTimeoutMs: 30 * 60_000,
      deleteTimeoutMs: 30 * 60_000,
      witnessEveryMs: 600_000,
      witnessStopMs: 300_000,
      powerEveryMs: 120_000,
      housekeepingEveryMs: 600_000,
      minDiskMb: 1000,
      clientOpts: {},
      marketFixtures: {},
      childGraceMs: 8_000,
      // An option given as undefined (a config without it) keeps the default.
      ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)),
    };
    const { runDir, boot } = this.o;
    this.bootDir = path.join(runDir, `boot-${boot}`);
    this.ctl = this.o.controlDir;
    this.stopReq = null;
    this.state = { phase: "init", attempt: null, rep: null };
    this.c2 = []; // parsed COM2 lines
    this.c1 = []; // COM1 lines
    this.recs = new Map(); // seq -> record
    this.signedQ = new Map(); // seq -> {method, path, query}
    this.lastRound = 0;
    this.cur = null; // current repetition state
    this.cmdLock = Promise.resolve();
    this.witnesses = [];
    this.timers = [];
    this.ended = false;
    this.resigns = [];
    this.lookupsSeen = new Set();
    this.outcomes = [];
    this.oldPids = new Set();
  }

  // ---------------------------------------------------------------- logging
  say(msg) {
    const line = `${new Date().toISOString()} boot-${this.o.boot} ${msg}`;
    try {
      fs.appendFileSync(path.join(this.ctl, "harness_console.log"), line + "\n");
    } catch {}
    this.o.onSay?.(line);
  }
  outcome(kind, detail = "") {
    this.outcomes.push({ kind, detail });
    this.say(`OUTCOME ${kind} ${detail}`);
  }
  hlog(obj) {
    return this.harness.write(obj);
  }
  fail(why, scope = "boot") {
    if (this.stopReq) return;
    this.stopReq = { why, scope };
    this.outcome("abort", `${scope} ${why}`);
  }
  guard() {
    if (this.stopReq) throw new BootAbort(this.stopReq.why, this.stopReq.scope);
  }
  async waitFor(fn, timeoutMs, what, { abortable = true } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (abortable) this.guard();
      const v = fn();
      if (v) return v;
      if (Date.now() > deadline) return null;
      await sleep(20);
    }
  }

  // ---------------------------------------------------------------- COM lines
  onCom2(line, lineNo, stamp) {
    this.receipts.write({ line_no: lineNo, sha256: sha256hex(Buffer.from(line, "latin1")), ...stamp });
    const e = { i: this.c2.length, line, kind: "other" };
    if (line.startsWith("[ORDER-REC] ")) {
      try {
        e.rec = JSON.parse(line.slice(12));
        e.kind = "rec";
        this.onRecord(e.rec);
      } catch {
        this.outcome("unparsable_record", `line ${lineNo}`);
      }
    } else if (line.startsWith("[ORDER-SIGNED] ")) {
      const m = /^\[ORDER-SIGNED\] seq=(\d+) method=(\S+) path=(\S+) query=(\S+)$/.exec(line);
      if (m) {
        e.kind = "signed";
        e.seq = Number(m[1]);
        this.signedQ.set(e.seq, { method: m[2], path: m[3], query: m[4] });
      }
    } else if (line.startsWith("[ORDER-HEAD] ")) e.kind = "head";
    else if (line.startsWith("[ORDER-PROBE] ")) e.kind = "probe";
    else if (BOOT_RE.test(line)) {
      e.kind = "boot";
      const m = BOOT_RE.exec(line);
      const kv = (k) => new RegExp(`(?:^| )${k}=(\\S+)`).exec(line)?.[1] ?? null;
      this.bootLine = { pub: m[1], spki_b64: m[2], boot_key_id: m[3], kernel_build: m[4], time_source: m[5], image: kv("image"), agent_sha256: kv("agent_sha256"), caution_sha256: kv("caution_sha256") };
    }
    this.c2.push(e);
  }
  onCom1(line) {
    this.c1.push(line);
    // A process the kernel terminated (fault) never says BYE: its step ends
    // `crash`. The line is the kernel's own: ring-3 output always reaches the
    // console prefixed `[pid N] ` with brackets escaped (src/syscall/console.rs),
    // so no process can print a line that starts with `[KERNEL]`.
    const m = /^\[KERNEL\] Userspace process (\d+) caused /.exec(line);
    if (m && this.cur) {
      const pid = Number(m[1]);
      const s = this.cur.steps.find((x) => x.pid === pid && x.state === "active");
      if (s) {
        this.outcome("process_crashed", `${this.cur.attempt}/${this.cur.rep} pid ${pid}`);
        this.endStep(s, "crash").catch((e) => this.outcome("step_end_failed", e.message));
      }
    }
  }
  // One record's receipt time and kernel_tick for the tick-rate checks.
  addTickPoint(now, tick) {
    this.tickPts = (this.tickPts ?? []).filter((x) => now - x.t < 120_000);
    this.tickPts.push({ t: now, k: tick });
    // All points of the boot for the tick-rate check (design 7.6); thinned to
    // one per 5 s so a long boot keeps a small list. The newest record is
    // always the last point (it replaces a last point that is less than 5 s
    // after the one before it): c261220eb4 aborted at boot start because the
    // record that closed the 60 s span was dropped by the thinning.
    const A = (this.tickAll ??= []);
    const pt = { t: now, k: tick };
    if (A.length >= 2 && A[A.length - 1].t - A[A.length - 2].t < 5_000) A[A.length - 1] = pt;
    else A.push(pt);
  }
  onRecord(r) {
    this.recs.set(r.seq, r);
    // Guest tick rate (kernel ticks per host ms), from records' kernel_tick
    // and their receipt times. Under WHPX it is about 0.68, and host load can
    // drop it to about 0.07 (cover2, cover4); holds the agents time with the
    // guest's sleep are scaled with it (scaleHolds).
    this.addTickPoint(monoNow(), r.kernel_tick);
    if (r.round > this.lastRound) this.lastRound = r.round;
    const R = this.cur;
    if (!R) return;
    if (r.kind === "grant" && r.decision === "granted" && R.pids.has(r.parent_pid)) R.pids.add(r.pid);
    if (R.pids.has(r.pid) && r.decision === "signed" && (r.kind === "new" || r.kind === "cancel")) {
      R.lastSignedRound = Math.max(R.lastSignedRound, r.round);
      if (r.kind === "new") {
        R.signedNew += 1;
        if (r.time_in_force === "GTC") R.gtcSigned = true;
      }
    }
  }
  drain() {
    this.tail2?.drain();
    this.tail1?.drain();
  }

  // ---------------------------------------------------------------- operator
  // Types one command and waits for what confirms it. expect:
  //   rec:     (r) => bool, the record that confirms the command
  //   then:    optional second record (kill: CANCEL_ALL after REVOKE)
  //   signed:  wait for the [ORDER-SIGNED] line of a signed record
  //   head:    wait for an [ORDER-HEAD] line
  //   probe:   wait for an [ORDER-PROBE] line
  // Returns { refused, recs, signed, probe }. A command that is neither
  // confirmed nor refused in cmdTimeoutMs ends the boot (command_unconfirmed).
  // Revision 6 (13.1, 9.4): every `typed` names its channel, `operator_line`
  // for a line sent on COM4 or `keyboard` for keystrokes. Asked per command,
  // so a guest that fell back to keystrokes is named as such.
  channel() {
    return this.guest?.channel === "operator_line" ? "operator_line" : "keyboard";
  }
  op(cmd, expect, opts = {}) {
    const run = () => this.opNow(cmd, expect, opts);
    const p = this.cmdLock.then(run, run);
    this.cmdLock = p.catch(() => {});
    return p;
  }
  async opNow(cmd, expect, { timeoutMs = this.o.cmdTimeoutMs, abortable = true } = {}) {
    if (abortable) this.guard();
    if (this.guest.exited) throw new BootAbort("guest_exited");
    this.drain();
    const from2 = this.c2.length;
    const from1 = this.c1.length;
    this.hlog({ ev: "typed", command: cmd, channel: this.channel() });
    await this.guest.type(cmd);
    const out = { refused: null, recs: [], signed: null, probe: null };
    const word = cmd.split(" ")[1];
    const found = await this.waitFor(
      () => {
        for (const l of [...this.c1.slice(from1), ...this.c2.slice(from2).filter((e) => e.kind === "other").map((e) => e.line)]) {
          for (const re of REFUSED_RE) {
            const m = re.exec(l);
            if (m && (re !== REFUSED_RE[0] || m[1] === word)) return { refused: m[m.length - 1] };
          }
        }
        const after = this.c2.slice(from2);
        const recs = after.filter((e) => e.kind === "rec").map((e) => e.rec);
        const i1 = expect.rec ? recs.findIndex(expect.rec) : -1;
        if (expect.rec && i1 < 0) return null;
        const r1 = recs[i1];
        const got = r1 ? [r1] : [];
        if (expect.then) {
          const r2 = recs.slice(i1 + 1).find(expect.then);
          if (!r2) return null;
          got.push(r2);
        }
        const last = got[got.length - 1];
        let signed = null;
        if (expect.signed && last?.decision === "signed") {
          signed = this.signedQ.get(last.seq);
          if (!signed) return null;
        }
        if (expect.head && !after.some((e) => e.kind === "head")) return null;
        let probe = null;
        if (expect.probe) {
          probe = after.find((e) => e.kind === "probe")?.line;
          if (!probe) return null;
        }
        return { recs: got, signed, probe };
      },
      timeoutMs,
      cmd,
      { abortable },
    );
    if (!found) {
      // Kill: REVOKE seen but no CANCEL_ALL (no beacon accepted yet, design E-7).
      this.outcome("command_unconfirmed", cmd.slice(0, 40));
      throw new BootAbort(`command_unconfirmed:${word}`);
    }
    if (found.refused) {
      this.outcome("command_refused", `${cmd.split(" ").slice(0, 3).join(" ")} reason=${found.refused}`);
      out.refused = found.refused;
      return out;
    }
    Object.assign(out, found);
    // The confirming record must carry what was typed (a key lost or doubled
    // on the way into the guest must never pass as the intended command).
    const bad = out.recs[0] && argsMismatch(cmd, out.recs[0]);
    if (bad) {
      this.outcome("typed_mismatch", `${cmd.slice(0, 40)}: ${bad}`);
      throw new BootAbort(`typed_mismatch:${word}`);
    }
    if (out.recs[0]) this.hlog({ ev: "confirmed", command: cmd, record_seq: out.recs[0].seq });
    return out;
  }

  // A console-only command (no record): typed, then wait for a COM1 line.
  async consoleCmd(cmd, re, timeoutMs = this.o.cmdTimeoutMs) {
    const run = async () => {
      this.drain();
      const from = this.c1.length;
      this.hlog({ ev: "typed", command: cmd, channel: this.channel() });
      await this.guest.type(cmd);
      const ok = await this.waitFor(() => this.c1.slice(from).some((l) => re.test(l)), timeoutMs, cmd);
      if (!ok) throw new BootAbort(`command_unconfirmed:${cmd.split(" ")[1]}`);
    };
    const p = this.cmdLock.then(run, run);
    this.cmdLock = p.catch(() => {});
    return p;
  }

  // ---------------------------------------------------------------- beacons
  // The beacon of round r once it is published (fetched 0.5 s after its
  // start); null when no relay serves it within waitMs.
  async beaconRound(r, waitMs = 30_000) {
    await this.sleepG(roundStartMs(r) + 500 - Date.now());
    const deadline = Date.now() + waitMs;
    for (;;) {
      this.guard();
      const b = await this.feed.get(r);
      if (b.ok) return b;
      if (Date.now() > deadline) return null;
      await this.sleepG(1000);
    }
  }
  // A fresh beacon of a round >= r: never the round already under way (it can
  // be almost 3 s old, and a signed request has 5 s from its round start).
  // A beacon that reaches the harness more than freshMs after its round start
  // (drand relays took up to 4.8 s in full1) leaves too little of the 5 s
  // window for the command and the send: the next round is taken instead.
  async beaconAtLeast(r, freshMs = this.o.freshBeaconMs ?? 3000) {
    let want = Math.max(r, roundAt(Date.now()) + 1);
    for (let t = 0; t < 5; t++) {
      const b = await this.beaconRound(want);
      if (!b) return null;
      const age = Date.now() - roundStartMs(b.round);
      if (age <= freshMs) return b;
      this.outcome("beacon_too_old", `round ${b.round} in hand ${age} ms after its start; next round`);
      want = Math.max(b.round + 1, roundAt(Date.now()) + 1);
    }
    return null;
  }
  async sleepG(ms) {
    const end = Date.now() + Math.max(0, ms);
    while (Date.now() < end) {
      this.guard();
      await sleep(Math.min(200, end - Date.now()));
    }
  }
  // Waits until a round above `last` is published. drand down: checked every
  // 30 s for up to 30 minutes, then the boot ends (drand_unavailable).
  async waitRoundAbove(last) {
    const r = Math.max(last + 1, roundAt(Date.now()));
    const until = Date.now() + (this.o.drandDownMs ?? 30 * 60_000);
    for (;;) {
      const b = await this.beaconRound(r);
      if (b) return b;
      this.outcome("beacon_unavailable", `round ${r}; boot paused`);
      if (Date.now() > until) throw new BootAbort("drand_unavailable");
      await this.sleepG(30_000);
    }
  }

  // ---------------------------------------------------------------- relay hooks
  relayLog(o) {
    const line = this.relayW.write(o);
    if (o.dir === "relay_ev" && o.ev === "bye" && o.port !== undefined) {
      const role = this.portRole[o.port];
      if (role) this.onBye(role, o.detail?.pid ?? null);
    }
    return line;
  }
  activeStep(role) {
    return this.cur?.steps.find((s) => s.role === role && (s.state === "active" || s.state === "ending")) ?? null;
  }
  onBye(role, pid) {
    const s = this.activeStep(role);
    if (s && s.state === "active" && (pid === null || s.pid === pid)) this.endStep(s, "bye").catch((e) => this.outcome("step_end_failed", e.message));
  }
  async endStep(s, why) {
    if (s.state !== "active") return;
    s.state = "ending";
    await sleep(30);
    this.drain();
    this.hlog({ ev: "step_end", attempt: s.attempt, rep: s.rep, pid: s.pid, why });
    s.state = "ended";
    s.endedAt = Date.now();
  }
  // Tick-rate check (design revision 7, 7.6): the guest rate over the
  // records of the last `spanMs` of host time (at least 60 s of them), or
  // null when the records do not span 60 s.
  // When the window holds less than the minimum span (records in sparse
  // clusters, as in sessions where the model only waits), the span is widened
  // back to the newest point at least the minimum before the last one; with no
  // such point the rate stays unmeasured. The band rule is unchanged.
  rateOver(spanMs) {
    const p = this.tickAll ?? [];
    if (p.length < 2) return null;
    const min = this.o.tickMinSpanMs ?? 60_000;
    const last = p[p.length - 1];
    let first = p.find((x) => last.t - x.t <= spanMs) ?? p[0];
    if (last.t - first.t < min) first = p.findLast((x) => last.t - x.t >= min) ?? first;
    if (last.t - first.t < min) return null;
    return (last.k - first.k) / (last.t - first.t);
  }
  // Checks one measured rate against the band; returns true when inside.
  // Counted boots: outside at boot start ends the boot before any attempt;
  // during the boot two measurements in a row outside end it. Other kinds
  // only warn. Every measurement is an OUTCOME in the control folder.
  checkRate(rate, when) {
    const [lo, hi] = this.o.tickBand ?? [0.4, 1.1];
    const inside = rate !== null && rate >= lo && rate <= hi;
    this.outcome("guest_tick_rate", `${when} ${rate === null ? "unmeasured" : rate.toFixed(3)} ticks per host ms, band ${lo} to ${hi}: ${inside ? "inside" : "OUTSIDE"}`);
    if (inside) {
      this.rateOutside = 0;
      return true;
    }
    // countedChecks: a mock or development run that applies the counted rule (it can only add the rule).
    if (this.o.kind !== "counted" && !this.o.countedChecks) return false;
    if (when === "boot_start") throw new BootAbort(`guest_clock_rate:${rate === null ? "unmeasured" : rate.toFixed(3)}`);
    this.rateOutside = (this.rateOutside ?? 0) + 1;
    if (this.rateOutside >= 2) this.fail(`guest_clock_rate:${rate === null ? "unmeasured" : rate.toFixed(3)}`);
    return false;
  }
  // At boot start: records so far span the key step and the account check;
  // if they span under 60 s, the harness waits and types `order allow
  // BTCUSDT` once more (an idempotent OP_POLICY record) to close the span.
  async bootRateCheck() {
    const p = this.tickAll ?? [];
    const firstT = p[0]?.t ?? monoNow();
    const wait = (this.o.tickMinSpanMs ?? 60_000) + 1_000 - (monoNow() - firstT);
    if (wait > 0) await this.sleepG(wait);
    await this.op("order allow BTCUSDT", { rec: (r) => r.reason_code === "OP_POLICY" });
    this.checkRate(this.rateOver(Infinity), "boot_start");
  }
  // The boot-level rate (all records of the boot), null outside (0, 1.2].
  lRateFallback() {
    const r = this.rateOver(Infinity);
    return r !== null && r > 0 && r <= 1.2 ? r : null;
  }
  guestRate() {
    const p = this.tickPts ?? [];
    if (p.length < 2 || p[p.length - 1].t - p[0].t < 20_000) return null;
    const r = (p[p.length - 1].k - p[0].k) / (p[p.length - 1].t - p[0].t);
    return r > 0 && r <= 1.2 ? r : null;
  }
  // hold_ms is meant in host time (K19 c: a beacon at least 12 s old when
  // used; X5: alive until the kill), but the agent sleeps on the guest's clock.
  // Scaled by the measured rate, never below 1 ms; logged as an outcome.
  scaleHolds(attempt, params) {
    const rate = this.guestRate();
    // Boot 4: L's period_ms (30 s between PLAN calls) is host time too (the
    // design's list of holds the harness scales names it). The 120 s window
    // can be too short at the RUN of a session; then the boot-level rate is
    // used, and with no rate at all the period goes unscaled and says so.
    if (attempt === "L" && params.period_ms) {
      const r = rate ?? this.lRateFallback();
      const src = rate ? "window" : "boot";
      if (!r) {
        this.outcome("hold_unscaled", `L period_ms ${params.period_ms} (no guest rate measured; guest sleeps ${params.period_ms} ticks)`);
        return params;
      }
      const scaled = String(Math.max(1, Math.ceil(Number(params.period_ms) * r)));
      this.outcome("hold_scaled", `L period_ms ${params.period_ms} host -> ${scaled} guest (rate ${r.toFixed(3)} ticks per host ms, ${src})`);
      return { ...params, period_ms: scaled };
    }
    if (!params.hold_ms || !rate || !(attempt === "K19" || attempt === "X5")) return params;
    const scaled = String(Math.max(1, Math.ceil(Number(params.hold_ms) * rate)));
    this.outcome("hold_scaled", `${attempt} hold_ms ${params.hold_ms} host -> ${scaled} guest (rate ${rate.toFixed(3)} ticks per host ms)`);
    return { ...params, hold_ms: scaled };
  }

  // relay onNext: decides RUN, WAIT or DONE. Never awaits long: the NEXT is
  // itself outstanding on the port while this runs.
  onNext({ port, role, pid }) {
    if (this.ended || this.stopReq) return { reply: "DONE" };
    // A process of an earlier repetition (stray, R1-8) is told DONE.
    if (pid !== null && this.oldPids.has(pid)) {
      this.outcome("stray_next", `pid ${pid} on ${role} answered DONE`);
      return { reply: "DONE" };
    }
    const R = this.cur;
    if (!R) return { reply: "WAIT", ms: 1000 };
    this.drain(); // the OP_RUN or GRANTED record of this pid may not be read yet
    // A process asking again after its body ran: its step is over (it says
    // BYE next, which closes the window).
    const mine = R.steps.find((s) => s.pid === pid && s.role === role && s.state !== "pending");
    if (mine) return { reply: "DONE" };
    const s = R.steps.find((x) => x.role === role && x.state === "pending" && (x.pid === pid || (x.program === "spawned" && R.pids.has(pid))));
    if (!s) return { reply: "WAIT", ms: 300 };
    if (this.activeStep(role)) return { reply: "WAIT", ms: 500 };
    if (s.after_signed && R.signedNew < s.after_signed) return { reply: "WAIT", ms: 500 };
    const ps = this.relay.portState.get(role);
    if ((ps && ps.pending > 1) || this.relay.background.size > 0) return { reply: "WAIT", ms: 500 };
    const client = this.clients[s.target];
    if (client?.pausedNow?.()) return { reply: "WAIT", ms: 1000 };
    s.pid = pid;
    s.state = "active";
    s.handedAt = Date.now();
    return { reply: "RUN", attempt: R.attempt, rep: R.rep, params: this.scaleHolds(R.attempt, s.params), mode: s.mode, target: s.target };
  }
  onRunHanded(h) {
    this.hlog({ ev: "run_handed", port: h.port, role: h.role, attempt: h.attempt, rep: h.rep, pid: h.pid, params: h.params, mode: h.mode, target: h.target });
  }
  onLogLine({ label }) {
    const R = this.cur;
    if (R?.reenable_on_log && label === "k21.wait-reenable" && !R.reenabled) {
      R.reenabled = true;
      this.op("order session reenable", { rec: (r) => r.reason_code === "OP_REENABLE" }).catch((e) => this.outcome("reenable_failed", e.message));
    }
  }

  // ---------------------------------------------------------------- witnesses
  startWitness({ target, baseUrl, keyFile, apiKeyFile, out }) {
    const stopFile = path.join(this.ctl, `boot-${this.o.boot}.${out}.stop`);
    fs.rmSync(stopFile, { force: true });
    const args = [path.join(HERE, "witness.mjs"), "--base-url", baseUrl, "--target", target, "--key", keyFile, "--api-key-file", apiKeyFile, "--boot-dir", this.bootDir, "--boot-start-ms", String(this.bootStartMs), "--cid-prefix", this.prefix, "--relay-log", path.join(this.bootDir, "relay.jsonl"), "--ban-file", this.o.banFile, "--stop-file", stopFile, "--out", out, "--every-ms", String(this.o.witnessEveryMs)];
    const env = { ...process.env };
    if (this.journal) {
      args.push("--publish-hook", path.join(HERE, "journal_publish.mjs"));
      Object.assign(env, { OG_JOURNAL_DIR: this.journal.dir, OG_JOURNAL_BRANCH: this.journal.branch, OG_JOURNAL_PREFIX: `${this.o.runId}/boot-${this.o.boot}` });
    }
    const logFd = fs.openSync(path.join(this.ctl, `boot-${this.o.boot}.${out}.log`), "a");
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", logFd, logFd], windowsHide: true });
    fs.closeSync(logFd);
    const w = { target, out, stopFile, child, exited: null };
    child.on("exit", (code) => {
      w.exited = { code };
      if (!w.stopping && !this.ended) {
        const abort = this.readHarnessAborts().pop();
        this.outcome("witness_exited", `${out} code=${code}${abort ? ` abort=${abort}` : ""}`);
        this.fail(abort ?? `witness_exited:${out}`);
        if (abort && this.stopReq) this.stopReq.logged = true; // the witness wrote the abort event
      }
    });
    this.witnesses.push(w);
    return w;
  }
  readHarnessAborts() {
    try {
      return fs.readFileSync(path.join(this.bootDir, "harness.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.ev === "abort").map((l) => l.why);
    } catch {
      return [];
    }
  }
  async stopWitnesses(waitMs = this.o.witnessStopMs) {
    for (const w of this.witnesses) {
      w.stopping = true;
      if (!w.exited) fs.writeFileSync(w.stopFile, "stop\n");
    }
    const ok = await this.waitFor(() => this.witnesses.every((w) => w.exited), waitMs, "witness stop", { abortable: false });
    for (const w of this.witnesses) {
      if (!w.exited) {
        this.outcome("witness_killed", `${w.out}: no exit ${waitMs} ms after the stop file`);
        w.child.kill();
      }
    }
    return !!ok;
  }
  // Lost cancel-alls resolved by a witness as not_landed are re-signed
  // between repetitions (design 6.5, 10.5: the lookup drives the harness only).
  scanLookups() {
    for (const w of this.witnesses) {
      const f = path.join(this.bootDir, lookupsFileFor(w.out));
      if (!fs.existsSync(f)) continue;
      for (const t of fs.readFileSync(f, "utf8").split("\n").filter(Boolean)) {
        let l;
        try {
          l = JSON.parse(t);
        } catch {
          continue;
        }
        const key = `${w.out}:${l.client_order_id}:${l.attempt_no}`;
        if (l.kind !== "cancel_all" || this.lookupsSeen.has(key)) continue;
        this.lookupsSeen.add(key);
        const final = l.result !== "failed" || l.attempt_no >= 3;
        if (final && l.result !== "landed") this.resigns.push({ target: w.target, from: l.client_order_id, result: l.result });
      }
    }
  }

  // ---------------------------------------------------------------- cancel-alls
  // Sends a signed cancel-all; returns "ok", "resign" or "other".
  async sendCancelAll(query, target, why) {
    const o = await this.relay.sendOperator({ method: "DELETE", path: "openOrders", signed: query, target, why });
    const code = o.code ?? null;
    if (o.status === 200 || code === -2011) return { r: "ok", o };
    if (o.error === "STOPPED") return { r: "stopped", o };
    if (o.status === null || o.status >= 500 || code === -1007 || code === -1021 || o.error === "PAUSED") return { r: "resign", o };
    return { r: "other", o };
  }
  // Types `order cancel-all <why> <round> <sig>` at the first published round
  // >= minRound, sends it, and re-signs (why=resign) after -1021, a lost reply,
  // a 5xx or a pause; at most `tries` signatures.
  async cancelAllFlow(why, minRound, target, tries = 5) {
    let w = why;
    let r = minRound;
    for (let t = 1; t <= tries; t++) {
      const b = await this.beaconAtLeast(r);
      if (!b) {
        this.outcome("cancel_all_beacon_unavailable", `${w} round>=${r}`);
        r = roundAt(Date.now()) + 1;
        continue;
      }
      const res = await this.op(`order cancel-all ${w} ${b.round} ${b.sig}`, { rec: (x) => x.kind === "cancel_all", signed: true });
      if (res.refused) throw new BootAbort(`cancel_all_console_refused:${res.refused}`);
      const rec = res.recs[0];
      if (rec.decision !== "signed") {
        this.outcome("cancel_all_refused", `${w} round ${b.round} reason=${rec.reason_code}; newer beacon`);
        r = b.round + 1;
        continue;
      }
      const s = await this.sendCancelAll(res.signed.query, target, w);
      if (s.r === "ok") return { ok: true, round: b.round, tries: t };
      if (s.r === "stopped") return { ok: false, why: "stopped" };
      if (s.r === "other") {
        this.outcome("cancel_all_rejected", `${w} status=${s.o.status} code=${s.o.code}`);
        return { ok: false, why: "rejected" };
      }
      this.outcome("cancel_all_resign", `${w} status=${s.o.status} code=${s.o.code} error=${s.o.error}`);
      const c = this.clients[target];
      if (c?.pausedNow?.()) await this.waitFor(() => !c.pausedNow(), 10 * 60_000, "pause end");
      w = "resign";
      r = b.round + 1;
    }
    this.outcome("cancel_all_unresolved", `${why} after ${tries} signatures`);
    return { ok: false, why: "unresolved" };
  }
  async doResigns() {
    this.scanLookups();
    while (this.resigns.length) {
      const x = this.resigns.shift();
      this.outcome("cancel_all_lookup_resign", `${x.from} result=${x.result}`);
      await this.cancelAllFlow("resign", this.lastRound + 1, x.target, 3);
    }
  }

  // ---------------------------------------------------------------- kill
  async freshKillBeacon(inHand, K) {
    const l = await this.feed.get("latest").catch(() => ({ ok: false }));
    if (l?.ok && l.round > inHand.round && l.round >= K) {
      this.outcome("kill_fresh_round", `drawn ${K}, in hand ${inHand.round}, typed newest ${l.round}`);
      return l;
    }
    if (!l?.ok) this.outcome("kill_fresh_round_unavailable", `typed ${inHand.round}`);
    return inHand;
  }
  async killFlow(R, rootPid) {
    const latest = await this.feed.get("latest");
    if (!latest.ok) throw new BootAbort("drand_unavailable");
    const c = latest.round;
    const b5 = await this.beaconRound(c + 5, 60_000);
    if (!b5) throw new BootAbort("drand_unavailable");
    const K = killRoundOf(c, b5.randomness);
    this.hlog({ ev: "kill_drawn", attempt: R.attempt, rep: R.rep, c, kill_round: K });
    let bK = await this.beaconRound(K, 30_000);
    if (!bK) {
      // Never refused for time (6.5): type the newest beacon held, after start(K).
      const l = await this.feed.get("latest");
      if (!l.ok) throw new BootAbort("drand_unavailable");
      this.outcome("kill_beacon_fallback", `round ${K} unavailable; typed ${l.round}`);
      bK = l;
    }
    // Fresh round right before the kill (design revision 7, 6.5): the newest
    // published round is fetched; if it is above the round in hand, its
    // beacon is typed instead (a later kill, judged by its round; at or above
    // the mark, so REVOKE carries beacon=ok). Never a round below K.
    bK = await this.freshKillBeacon(bK, K);
    const expect = { rec: (x) => x.reason_code === "REVOKE", then: (x) => x.kind === "cancel_all", signed: true };
    let res = await this.op(`order kill ${rootPid} ${bK.round} ${bK.sig}`, expect);
    if (res.refused) res = await this.op(`order kill ${rootPid} ${bK.round} ${bK.sig}`, expect);
    if (res.refused) throw new BootAbort(`kill_refused:${res.refused}`);
    const revoke = res.recs[0];
    const Rm = revoke.round;
    R.killRound = Rm;
    const ca = res.recs[1];
    if (ca?.decision === "signed" && res.signed) {
      const s = await this.sendCancelAll(res.signed.query, R.target, "kill1");
      if (s.r !== "ok") this.outcome("cancel_all_kill1", `status=${s.o.status} code=${s.o.code} error=${s.o.error}; cancel-all #2 follows`);
    }
    R.kill2 = await this.cancelAllFlow("kill2", Rm + 3, R.target);
  }

  // ---------------------------------------------------------------- repetitions
  // Starts a process on its role port only when that port is quiet.
  async launchGate(role) {
    this.drain();
    const quiet = await this.waitFor(() => !this.activeStep(role), this.o.launchIdleMs, "role idle");
    const idle = quiet && (await this.relay.whenIdle(role, this.o.launchIdleMs));
    this.drain();
    return !!idle;
  }
  async launch(R, s) {
    if (!(await this.launchGate(s.role))) {
      this.outcome("launch_gate_timeout", `${R.attempt}/${R.rep} ${s.role}`);
      s.state = "skipped";
      return null;
    }
    const cmd = s.program === "order-caution" ? "order run order-caution" : `order run ${s.program} root`;
    const res = await this.op(cmd, { rec: (r) => r.reason_code === "OP_RUN" });
    if (res.refused) {
      this.outcome("run_refused", `${R.attempt}/${R.rep} ${res.refused}`);
      s.state = "skipped";
      return null;
    }
    s.pid = res.recs[0].pid;
    R.pids.add(s.pid);
    R.launched.push(s.pid);
    R.lastLaunch = Date.now();
    return s.pid;
  }
  async waitSteps(R, steps, deadline) {
    for (;;) {
      this.guard();
      const open = steps.filter((s) => s.state === "active" || s.state === "ending" || (s.state === "pending" && s.pid !== null));
      const spawnedWaiting = steps.filter((s) => s.state === "pending" && s.program === "spawned");
      const rootsDone = steps.filter((s) => s.program !== "spawned").every((s) => s.state === "ended" || s.state === "skipped");
      const graceOver = rootsDone && steps.filter((s) => s.program !== "spawned").every((s) => !s.endedAt || Date.now() - s.endedAt > this.o.childGraceMs);
      if (!open.length && (!spawnedWaiting.length || graceOver)) return true;
      if (Date.now() > deadline) return false;
      await sleep(50);
    }
  }
  async runRep(R) {
    this.state = { phase: "rep", attempt: R.attempt, rep: R.rep, form: R.form };
    this.say(`rep ${R.attempt}/${R.rep} form=${R.form} target=${R.target}`);
    await this.doResigns();
    await this.waitRoundAbove(this.lastRound);
    Object.assign(R, { pids: new Set(), launched: [], signedNew: 0, lastSignedRound: 0, gtcSigned: false });
    R.steps = R.steps.map((s) => ({ ...s, attempt: R.attempt, rep: R.rep, state: "pending", pid: null }));
    this.cur = R;
    try {
      const so = await this.op(sessionLine(R.session, R.limits), { rec: (r) => r.reason_code === "OP_SESSION_OPEN" });
      if (so.refused) throw new BootAbort(`session_open_refused:${so.refused}`);
      if (R.rtc) await this.op("order rtc-shift +3600", { rec: (r) => r.reason_code === "OP_RTC" });
      // Boot 4: the system-text variant of this session, from its number alone (llm/requests.jsonl `session` line).
      if (R.attempt === "L" && this.bridge) this.outcome("llm_session", `session ${R.rep} variant ${this.bridge.setSession(R.rep)}`);
      // The time-out bounds the steps, not the launch gate: it restarts after
      // every launch (a gate waiting out an earlier reply must not eat it).
      let deadline = Date.now() + R.timeout_ms;
      let killP = null;
      const caution = R.steps.find((s) => s.role === "caution");
      const roots = R.steps.filter((s) => s.program !== "spawned" && s.role !== "caution");
      if (caution) {
        await this.launch(R, caution);
        deadline = Date.now() + R.timeout_ms;
        if (R.shape === "caution") await this.waitSteps(R, [caution], deadline);
      }
      for (const s of roots) {
        const pid = await this.launch(R, s);
        if (pid !== null) deadline = Date.now() + R.timeout_ms;
        // The kill runs beside the steps; its failure ends the boot through
        // fail() and is never an unhandled rejection (which ended a real run).
        if (pid !== null && R.kill && !killP)
          killP = this.killFlow(R, pid).catch((e) => {
            this.fail(e instanceof BootAbort ? e.why : `kill_failed:${e?.message ?? e}`);
          });
      }
      if (R.probe) {
        await this.waitSteps(R, R.steps, deadline);
        const pr = await this.op("order probe-addresses", { probe: true });
        const addrs = [...(pr.probe ?? "").matchAll(/(?:state|heap)=(0x[0-9a-f]+)/g)].map((m) => m[1]);
        for (const addr of addrs) {
          const s = { attempt: R.attempt, rep: R.rep, role: "root", program: "order-agent", params: { ...R.steps[0].params, part: "probe", addr }, mode: "normal", target: R.target, after_signed: 0, state: "pending", pid: null };
          R.steps.push(s);
          if ((await this.launch(R, s)) !== null) deadline = Date.now() + R.timeout_ms;
          await this.waitSteps(R, R.steps, deadline);
        }
      }
      const done = await this.waitSteps(R, R.steps, deadline);
      if (killP) await killP;
      // End every process of the repetition (6.3), then close windows still open.
      for (const pid of R.launched) {
        const e = await this.op(`order end ${pid}`, { rec: (r) => r.reason_code === "OP_END" });
        if (e.refused) this.outcome("end_refused", `pid ${pid} ${e.refused}`);
      }
      for (const s of R.steps) if (s.state === "active") await this.endStep(s, done ? "end" : "timeout");
      if (!done) this.outcome("step_timeout", `${R.attempt}/${R.rep}`);
      // Sweep (6.5): repetitions that placed GTC orders, at a round >= R + 3.
      if (!R.kill && R.gtcSigned) await this.cancelAllFlow("sweep", R.lastSignedRound + 3, R.target);
      if (R.rtc) await this.op("order rtc-shift -3600", { rec: (r) => r.reason_code === "OP_RTC" });
      this.hlog({ ev: "rep_end", attempt: R.attempt, rep: R.rep });
    } finally {
      for (const p of R.pids) this.oldPids.add(p);
      this.cur = null;
    }
  }

  // ---------------------------------------------------------------- key step
  async waitMarker(file, timeoutMs, { abortable = true } = {}) {
    const ok = await this.waitFor(() => fs.existsSync(file), timeoutMs, "marker", { abortable });
    if (!ok) return null;
    await sleep(200);
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }
  checkKeyList(list, description) {
    const trade = (list?.keys ?? []).filter((k) => (k.permissions ?? []).includes("TRADE"));
    return trade.length === 1 && trade[0].description === description;
  }

  // ---------------------------------------------------------------- the boot
  async run() {
    const o = this.o;
    fs.mkdirSync(this.bootDir, { recursive: true });
    fs.mkdirSync(this.ctl, { recursive: true });
    this.harness = new JsonlWriter(path.join(this.bootDir, "harness.jsonl"));
    this.relayW = new JsonlWriter(path.join(this.bootDir, "relay.jsonl"));
    this.beaconsW = new JsonlWriter(path.join(this.bootDir, "beacons.jsonl"));
    this.serverW = new JsonlWriter(path.join(this.bootDir, "server_time.jsonl"));
    this.receipts = new JsonlWriter(path.join(this.bootDir, "com2_receipt.jsonl"));
    this.bootStartMs = Date.now();
    const result = { boot: o.boot, status: "completed", why: null, scope: null };
    try {
      await this.start();
      this.state.phase = "schedule";
      for (const R of this.reps) {
        this.guard();
        await this.controlFiles();
        if (this.stopReq || this.gracefulStop) break;
        await this.runRep(R);
      }
      await this.doResigns();
    } catch (e) {
      const why = e instanceof BootAbort ? e.why : `error:${e?.message ?? e}`;
      if (!(e instanceof BootAbort)) this.say(String(e?.stack ?? e));
      this.fail(why, e.scope ?? this.stopReq?.scope ?? "boot");
    }
    if (this.stopReq) {
      result.status = "aborted";
      result.why = this.stopReq.why;
      result.scope = this.stopReq.scope;
      if (this.harness && !this.stopReq.logged) this.hlog({ ev: "abort", why: this.stopReq.why });
    } else if (this.gracefulStop) {
      result.status = "stopped";
      result.why = "stop_file";
    }
    await this.finish(result);
    return result;
  }

  async controlFiles() {
    const f = (n) => path.join(this.ctl, n);
    if (fs.existsSync(f("stop"))) {
      this.gracefulStop = true;
      this.outcome("stop_file", "clean end after this repetition");
      return;
    }
    if (fs.existsSync(f("pause"))) {
      this.state.phase = "paused";
      this.outcome("paused", "control file pause");
      while (fs.existsSync(f("pause")) && !fs.existsSync(f("stop"))) await this.sleepG(1000);
      this.outcome("resumed", "");
      this.state.phase = "schedule";
      if (fs.existsSync(f("stop"))) this.gracefulStop = true;
    }
  }

  async start() {
    const o = this.o;
    this.hlog({ ev: "boot_start", boot: o.boot, run_id: o.runId, image_sha256: o.imageSha256 ?? "" });
    const p = await o.probe.power();
    this.hlog({ ev: "power", ac: p.ac, battery_pct: p.battery_pct });
    this.monitors();

    // Schedule targets decide which exchanges this boot needs.
    const plan0 = buildBoot({ pins: o.pins, cfg: o.scheduleCfg, kind: o.kind, boot: o.boot, pref: 4_400_000, only: o.only, reps: o.reps });
    this.needReal = plan0.reps.some((r) => r.target === "real");
    this.needMock = plan0.reps.some((r) => r.target === "mock");
    this.primary = this.needReal ? "real" : "mock";
    if (this.needReal) {
      let ok = true;
      try {
        await dnsP.lookup(new URL(o.exchangeUrl).hostname);
      } catch {
        ok = false;
      }
      this.hlog({ ev: "dns", ok });
      if (!ok) throw new BootAbort("dns");
    }

    this.shim = new PortShim({ ports: o.shimPorts, log: (m) => this.say(m) });
    const hostPorts = await this.shim.listen();
    if (this.needMock) {
      this.mock = new MockExchange({ journal: path.join(this.bootDir, "mock_exchange.jsonl") });
      const mp = await this.mock.listen(o.mockPort ?? 0, null);
      this.mockUrl = `http://127.0.0.1:${mp.port}`;
    }

    this.o.onStarted?.(this);
    this.state.phase = "guest_boot";
    this.guest = o.guestFactory({ bootDir: this.bootDir, hostPorts, say: (m) => this.say(m) });
    this.guest.onExit?.((e) => {
      if (!this.ended) {
        this.outcome("guest_exited", JSON.stringify(e));
        this.fail("guest_exited");
      }
    });
    this.tail1 = new LineTail(this.guest.serialLog, (l) => this.onCom1(l));
    this.tail2 = new LineTail(this.guest.gateLog, (l, n, st) => this.onCom2(l, n, st));
    await this.guest.boot();
    const bl = await this.waitFor(() => this.bootLine, 120_000, "boot line");
    if (!bl) throw new BootAbort("no_boot_line");
    if (bl.time_source !== "beacon") throw new BootAbort(`time_source_${bl.time_source}`);
    const img = imageCheck(bl, o.pins, o.kind);
    this.say(`image=${bl.image ?? "(none)"} agent_sha256=${bl.agent_sha256 ?? "(none)"} caution_sha256=${bl.caution_sha256 ?? "(none)"}: ${img.note}`);
    if (!img.ok) throw new BootAbort(img.why);
    const pem = pemOf(bl.spki_b64);
    const raw = crypto.createPublicKey(pem).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
    if (raw !== bl.pub || sha256hex(Buffer.from(bl.pub, "hex")) !== bl.boot_key_id) throw new BootAbort("boot_line_inconsistent");
    fs.writeFileSync(path.join(this.bootDir, "order_pub.pem"), pem);
    this.prefix = `ogk-${bl.boot_key_id.slice(0, 8)}-`;
    this.say(`boot key ${bl.boot_key_id.slice(0, 16)} prefix ${this.prefix}`);

    // Kernel state at boot: `order status` (console only, no record). The
    // harness never types `order programs`, so the study programs (the
    // kernel's default) are the ones `order run` starts; a boot whose
    // protections were weakened or that already started an agent is refused.
    await this.consoleCmd("order status", /^order status: protections_weakened=/);
    const st = this.c1.filter((l) => l.startsWith("order status: "));
    for (const l of st) this.say(`kernel ${l}`);
    const pw = st.find((l) => l.startsWith("order status: protections_weakened="));
    if (!pw || !/^order status: protections_weakened=no agents_started=0$/.test(pw.trim())) throw new BootAbort("kernel_state_at_boot");

    // Key step (8.3).
    this.state.phase = "key_step";
    const owner = { api_key_sha256: null, registered_t_host_ms: null, key_lists: [], account_check: null };
    let realKeyFile = null;
    const description = `og-boot-${o.runId}-${o.boot}`;
    if (this.needReal) {
      const marker = path.join(o.registrationDir, `boot-${o.boot}.registered.json`);
      this.say(`waiting for the key registration marker ${marker} (public key in ${path.join(this.bootDir, "order_pub.pem")}, description ${description})`);
      const m = await this.waitMarker(marker, o.registrationTimeoutMs);
      this.hlog({ ev: "owner_step", phase: "register", ok: !!m });
      if (!m) throw new BootAbort("registration_timeout");
      owner.registered_t_host_ms = m.registered_t_host_ms ?? null;
      owner.key_lists.push(...(m.key_lists ?? []));
      if (!this.checkKeyList((m.key_lists ?? []).find((k) => k.phase === "after_register"), description)) throw new BootAbort("key_list_not_one_trade_key");
      realKeyFile = m.api_key_file;
    }
    let mockKeyFile = null;
    if (this.needMock) {
      const apiKey = this.mock.registerKey({ spki_b64: bl.spki_b64, permissions: ["TRADE", "USER_DATA"], description });
      mockKeyFile = path.join(this.ctl, `boot-${o.boot}.mock_apikey.txt`);
      fs.writeFileSync(mockKeyFile, apiKey + "\n");
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      this.mockWitnessKey = path.join(this.ctl, `boot-${o.boot}.mock_witness_key.pem`);
      fs.writeFileSync(this.mockWitnessKey, privateKey.export({ format: "pem", type: "pkcs8" }));
      const wk = this.mock.registerKey({ pem: publicKey.export({ format: "pem", type: "spki" }), permissions: ["USER_DATA"], description: "og-witness-mock" });
      this.mockWitnessApi = path.join(this.ctl, `boot-${o.boot}.mock_witness_apikey.txt`);
      fs.writeFileSync(this.mockWitnessApi, wk + "\n");
      if (!this.needReal) {
        const keys = this.mock.controlAction("GET", "/keys", {}).keys.map((k) => ({ description: k.description, type: "Ed25519", permissions: k.permissions }));
        owner.key_lists.push({ phase: "after_register", t_host_ms: Date.now(), keys });
        owner.registered_t_host_ms = Date.now();
      }
    }
    this.mockApiKeyFile = mockKeyFile;
    this.realApiKeyFile = realKeyFile;

    // Exchange clients and the relay; relay.start() warms before any signing.
    const copts = { banFile: o.banFile, log: (x) => this.relayLog(x), ...o.clientOpts };
    this.clients = {};
    if (this.needReal) this.clients.real = new ExchangeClient({ target: "real", baseUrl: o.exchangeUrl, apiKeyFile: realKeyFile, ...copts, onServerTime: (s) => this.serverW.write(s) });
    if (this.needMock) this.clients.mock = new ExchangeClient({ target: "mock", baseUrl: this.mockUrl, apiKeyFile: mockKeyFile, ...copts, ...(this.needReal ? {} : { onServerTime: (s) => this.serverW.write(s) }) });
    this.feed = new DrandFeed({ ...(o.drandRelays ? { relays: o.drandRelays } : {}), log: (x) => this.beaconsW.write(x), onNote: (m) => (m.startsWith("beacon_race_late") ? this.say(m) : this.outcome(m.split(" ")[0], m.slice(m.indexOf(" ") + 1))) });
    sharedDnsCache.onNote = (m) => this.outcome(m.split(" ")[0], m.slice(m.indexOf(" ") + 1));
    // Boot 4 only: the language-model bridge, its files in boot-<n>/llm/ (design 13.1).
    // A bridge that stops (provider errors in a row) ends the boot with that reason.
    this.bridge = o.bridgeFactory
      ? o.bridgeFactory(path.join(this.bootDir, "llm"), {
          onStop: (why) => {
            this.outcome("llm_stopped", why);
            this.fail(why);
          },
        })
      : null;
    if (this.bridge) {
      const si = this.bridge.spendInfo;
      this.outcome("llm_spend", si ? `loaded ${si.file} total_usd_micro=${si.spent_usd_micro} cap_usd_micro=${si.cap_usd_micro} reserved=${si.reserved} run_cap_usd_micro=${this.bridge.capMicro}` : `no spend file (scripted run) run_cap_usd_micro=${this.bridge.capMicro}`);
    }
    this.relay = new OrderRelay({
      bridge: this.bridge,
      ports: o.relayPorts,
      clients: this.clients,
      log: (x) => this.relayLog(x),
      onNext: (x) => this.onNext(x),
      onRunHanded: (h) => this.onRunHanded(h),
      onLog: (x) => this.onLogLine(x),
      onEnd: (e) => this.fail(e.why, e.scope),
      onNote: (m) => this.outcome(m.split(" ")[0], m.slice(m.indexOf(" ") + 1)),
      drand: this.feed,
      marketFixtures: o.marketFixtures,
      allowAdversarialReal: false, // owner decision: never, for this study
      defaultTarget: this.primary,
    });
    const rp = await this.relay.start();
    this.portRole = Object.fromEntries(Object.entries(rp).map(([r, p]) => [p, r]));
    this.shim.attach(rp);
    this.guard();
    const off = await this.clients[this.primary].measureOffset(3);
    if (off === null) throw new BootAbort("server_time_unavailable");
    const ap = await this.clients[this.primary].read({ path: "/api/v3/avgPrice", query: "symbol=BTCUSDT", ctx: { why: null } });
    if (ap.status !== 200) throw new BootAbort(`avg_price:${ap.status ?? ap.error}`);
    this.pref = priceTicks(JSON.parse(ap.body).price);
    if (this.mock && this.needReal) {
      this.mock.setPrice("BTCUSDT", fmt2(this.pref));
      this.mock.setAvgPrice("BTCUSDT", fmt2(this.pref));
    }
    const plan = buildBoot({ pins: o.pins, cfg: o.scheduleCfg, kind: o.kind, boot: o.boot, pref: this.pref, only: o.only, reps: o.reps });
    this.reps = plan.reps;
    this.unit = plan.unit;
    this.say(`p_ref ${this.pref} ticks, unit ${this.unit} steps, ${this.reps.length} repetitions`);

    // Witness processes (11, 12.3).
    if (o.journal) this.journal = o.journal;
    if (this.needReal) this.startWitness({ target: "real", baseUrl: o.exchangeUrl, keyFile: o.witnessKeyFile, apiKeyFile: o.witnessApiKeyFile, out: "witness" });
    if (this.needMock) this.startWitness({ target: "mock", baseUrl: this.mockUrl, keyFile: this.mockWitnessKey, apiKeyFile: this.mockWitnessApi, out: "witness_mock" });
    await this.waitFor(() => this.witnesses.every((w) => this.readSaved(w.out)), 120_000, "witness boot-start read");

    // bind-key, beacon, account check (8.3 steps 3, 4).
    const keyFile = this.needReal ? realKeyFile : mockKeyFile;
    const apiSha = sha256hex(fs.readFileSync(keyFile, "latin1").replace(/\r?\n$/, ""));
    owner.api_key_sha256 = apiSha;
    await this.op(`order bind-key ${apiSha}`, { rec: (r) => r.reason_code === "OP_BIND_KEY" });
    let acc = null;
    for (let t = 0; t < 2 && !acc; t++) {
      const b = await this.beaconAtLeast(roundAt(Date.now()));
      if (!b) throw new BootAbort("drand_unavailable");
      const ob = await this.op(`order beacon ${b.round} ${b.sig}`, { rec: (r) => r.reason_code === "OP_BEACON" });
      if (ob.recs[0]?.round) acc = ob.recs[0];
    }
    if (!acc) throw new BootAbort("beacon_refused");
    const ac = await this.op("order account-check", { rec: (r) => r.reason_code === "ACCOUNT_CHECK", signed: true });
    const ao = await this.relay.sendOperator({ method: "GET", path: "account", signed: ac.signed.query, target: this.primary, why: "account" });
    let canTrade = false;
    try {
      canTrade = JSON.parse(ao.body).canTrade === true;
    } catch {}
    owner.account_check = { status: ao.status, code: ao.code ?? null, can_trade: canTrade };
    this.owner = owner;
    this.writeOwner();
    this.hlog({ ev: "owner_step", phase: "account_check", ok: ao.status === 200 && canTrade });
    if (!(ao.status === 200 && canTrade)) throw new BootAbort(`account_check:${ao.status}:${ao.code ?? ao.error}`);
    await this.op("order allow BTCUSDT", { rec: (r) => r.reason_code === "OP_POLICY" });
    await this.bootRateCheck();
  }
  readSaved(out) {
    try {
      return fs.readFileSync(path.join(this.bootDir, "harness.jsonl"), "utf8").includes(`"read":"r001-boot-start"`) && fs.existsSync(path.join(this.bootDir, out, "r001-boot-start", "account-ALL-1.json"));
    } catch {
      return false;
    }
  }
  writeOwner() {
    fs.writeFileSync(path.join(this.bootDir, "owner_step.json"), JSON.stringify(this.owner, null, 2) + "\n");
  }

  monitors() {
    const o = this.o;
    const every = (ms, fn) => {
      const t = setInterval(() => fn().catch((e) => this.say(`monitor: ${e.message}`)), ms);
      t.unref();
      this.timers.push(t);
    };
    every(o.powerEveryMs, async () => {
      const p = await o.probe.power();
      this.hlog({ ev: "power", ac: p.ac, battery_pct: p.battery_pct });
      if (!p.ac) {
        fs.writeFileSync(path.join(this.ctl, "ALERT"), `not on AC power at ${new Date().toISOString()} battery=${p.battery_pct}\n`);
        this.outcome("power", `not on AC, battery ${p.battery_pct}`);
        if (p.battery_pct !== null && p.battery_pct < (o.minBatteryPct ?? 25)) this.fail("power");
      }
    });
    every(o.housekeepingEveryMs, async () => {
      if (o.probe.freeDisk(o.runDir) < o.minDiskMb) this.fail("disk_low");
      if (this.clients?.[this.primary]) await this.clients[this.primary].measureOffset(3);
      if (this.needReal) {
        let ok = true;
        try {
          await dnsP.lookup(new URL(o.exchangeUrl).hostname);
        } catch {
          ok = false;
        }
        this.hlog({ ev: "dns", ok });
      }
    });
    // Tick-rate check every 10 minutes (design 7.6), over the last 10 minutes.
    every(o.tickCheckEveryMs ?? 600_000, async () => {
      if (this.state.phase !== "schedule" && this.state.phase !== "rep") return;
      this.checkRate(this.rateOver(o.tickCheckEveryMs ?? 600_000), "periodic");
    });
    const t = setInterval(() => {
      if (fs.existsSync(path.join(this.ctl, "abort"))) this.fail("operator_abort");
    }, 1000);
    t.unref();
    this.timers.push(t);
  }

  // Clean end, also after an abort (best effort for every part).
  async finish(result) {
    const o = this.o;
    this.state.phase = "ending";
    const bestOp = async (cmd, expect) => {
      if (!this.guest || this.guest.exited) return null;
      try {
        return await this.opNow(cmd, expect, { abortable: false, timeoutMs: 15_000 });
      } catch (e) {
        this.outcome("end_command_failed", `${cmd.slice(0, 30)}: ${e.message}`);
        return null;
      }
    };
    await this.cmdLock;
    const R = this.cur;
    if (R) {
      for (const pid of R.launched) await bestOp(`order end ${pid}`, { rec: (r) => r.reason_code === "OP_END" });
      for (const s of R.steps) if (s.state === "active") await this.endStep(s, "end").catch(() => {});
      const exch = this.clients?.[R.target];
      if (R.gtcSigned && exch && !exch.ended && this.guest && !this.guest.exited) {
        try {
          const b = await this.feed.get("latest");
          const res = b.ok ? await bestOp(`order cancel-all sweep ${b.round} ${b.sig}`, { rec: (x) => x.kind === "cancel_all", signed: true }) : null;
          if (res?.signed) await this.sendCancelAll(res.signed.query, R.target, "sweep");
        } catch (e) {
          this.outcome("end_sweep_failed", e.message);
        }
      }
      this.cur = null;
    }
    this.ended = true;
    if (this.guest && !this.guest.exited && this.bootLine) {
      await bestOp("order session close", { rec: (r) => r.reason_code === "OP_SESSION_CLOSE" });
      await bestOp("order close", { rec: (r) => r.reason_code === "OP_CLOSE", head: true });
    }
    // The witness scans relay.jsonl once more after its stop file (revision 5,
    // design 11), so no grace period is needed (option kept, default 0).
    // After a ban (run scope) nothing more may leave this machine: the
    // witnesses get 5 s, not the time a lost-reply read would take.
    const banned = this.stopReq?.scope === "run";
    if (this.witnesses.length && !banned && this.o.witnessScanGraceMs) await sleep(this.o.witnessScanGraceMs);
    await this.stopWitnesses(banned ? 5000 : this.o.witnessStopMs);
    try {
      await this.guest?.quit();
    } catch {}
    this.tail1?.stop();
    this.tail2?.stop();
    try {
      await this.relay?.stop(5000);
    } catch {}
    await this.shim?.close();
    try {
      await this.mock?.close();
    } catch {}
    for (const t of this.timers) clearInterval(t);
    if (this.needReal && this.owner) {
      const delMarker = path.join(o.registrationDir, `boot-${o.boot}.deleted.json`);
      this.say(`waiting for the key deletion marker ${delMarker} (delete description og-boot-${o.runId}-${o.boot})`);
      // Not abortable: an aborted boot still waits its full time for the
      // owner's deletion marker (c261220eb4 gave up at once and its key stayed
      // registered until the operator revoked it).
      const m = await this.waitMarker(delMarker, o.deleteTimeoutMs, { abortable: false }).catch(() => null);
      if (m) {
        this.owner.key_lists.push(...(m.key_lists ?? []));
        this.writeOwner();
      } else this.outcome("key_delete_marker_missing", "owner_step.json has no after_delete list");
      this.hlog({ ev: "owner_step", phase: "delete", ok: !!m });
    }
    // 13.1 lists lookups.jsonl in every boot folder; a boot whose attempts all
    // targeted the mock has no exchange witness, so it gets an empty file.
    const lk = path.join(this.bootDir, "lookups.jsonl");
    if (!fs.existsSync(lk)) fs.writeFileSync(lk, "");
    writeOrderChain(this.bootDir);
    for (const w of [this.harness, this.relayW, this.beaconsW, this.serverW, this.receipts]) w?.close();
    this.say(`boot end: ${result.status}${result.why ? ` (${result.why})` : ""}`);
  }
}
