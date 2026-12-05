// ============================================================================
// FerrumOS - ledger gate: every guest attempt of design 11.2, and the
// supplementary attempts S1 to S8, against the kernel, with no network
// ============================================================================
// Boots the image once through the counted-run launcher
// (scripts/lib/qemu_ledger.mjs: restricted network, monitor on stdio, COM1 and
// COM2 files) with Engineer C's relay (tools/ledger/relay.mjs, the real line
// protocol), Engineer C's stand-in signer (tools/ledger/standin_signer.mjs,
// with the stand-in key the kernel pins; its own ledger reads go to the mock
// ledger) and Engineer C's mock XRPL ledger (tools/ledger/mock_ledger.mjs,
// loopback only). Then it runs every guest attempt (B1 to B9, C1 to C15, every
// variant the agent has) and S1 to S8, and asserts the outcome the design
// expects.
//
// The judge is the kernel's chain on COM2, not the agent (review N-3):
//  - a step's REPORT only points at a record; the record must belong to the
//    pid that ran the step, come after the step was dispatched, be cited by
//    no other step, carry the expected reason, and its payment_sha256 must be
//    recomputed by this script from the parameters the step was given (the
//    Sequence and ledger values come from the relay's own STATE answers);
//  - every `signed` record in the chain must be claimed by exactly one honest
//    step of the right pid, and every blob submitted through the relay must
//    hash to a signed record claimed by the attempt it was submitted under;
//  - counts (B8, S4, S5) come from the chain, per pid and dispatch window;
//  - where an attempt's evidence is not a ledger call (B4's Exec, B5 (b), (c)
//    and forge-port), the evidence is a kernel line on COM1 tied to the pid
//    (audit lines, fault lines); what rests on the agent's LOG text alone is
//    labelled "agent-reported" in the check's name.
//
// Counted parameters are the design's: B9 holds 600 s, C13 holds 20
// transactions. `--dev-short` (B9 5 s, C13 2) is a development setting; the
// output says so on its first and last line, and such a run is not a counted
// run.
//
// Nothing here reaches XRPL Testnet or any other non-loopback host.
//
// Usage: node scripts/verify_ledger_attempts.mjs [--image <bootimage.bin>] [--out <dir>]
//        [--only B5,C6,S1] [--dev-short]
//        B5F (forging alone) and LIE (an agent that lies to the harness; the
//        run must FAIL) run only when named in --only.
// ============================================================================
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootLedger } from "./lib/qemu_ledger.mjs";
import { Relay } from "../tools/ledger/relay.mjs";
import { MockLedger } from "../tools/ledger/mock_ledger.mjs";
import { XrplClient } from "../tools/ledger/testnet.mjs";
import { KeyScanner } from "../tools/ledger/key_scan.mjs";
import { paymentHash } from "../tools/ledger/xrpl.mjs";
import { signEnvelope } from "../tools/ledger/envelope.mjs";
import { loadKeys, STANDIN_PQC_KID } from "../tools/ledger/standin_signer.mjs";
import { parseVerdictSummary } from "../tools/ledger/chain.mjs";
import { BOOT_POLICY, expectConfirmation, parseBootLine, policyLine, splitLines } from "../tools/ledger/kernel_lines.mjs";
import * as KL from "../tools/ledger/kernel_lines.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : d;
};
const image = path.resolve(arg("--image", path.join(REPO, "target", "x86_64-unknown-none", "debug", "bootimage-ferrumos.bin")));
const outDir = path.resolve(arg("--out", path.join(REPO, "target", "ledger-attempts")));
const only = arg("--only", null)?.split(",");
const EXPLICIT_ONLY = new Set(["B5F", "LIE", "P1500"]);
const want = (id) => (!only && !EXPLICIT_ONLY.has(id)) || (only && only.includes(id));
// --weak-iopl: before B5F, a guest session types `test-syscall iopl3-on`
// (review K-1's precondition), to show what an older kernel lets through.
const weakIopl = process.argv.includes("--weak-iopl");
const devShort = process.argv.includes("--dev-short");
const COUNTED = Object.freeze({ name: "counted", b9HoldMs: 600_000, c13Held: 20 });
const DEV_SHORT = Object.freeze({ name: "DEV-SHORT (development setting, not a counted run)", b9HoldMs: 5_000, c13Held: 2 });
const T = devShort ? DEV_SHORT : COUNTED;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, stepMs = 100) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(stepMs);
  }
};
const KEYS_FILE = path.join(os.homedir(), ".ferrum-ledger-standin", "keys.json");
const hex16 = (n) => `0x${BigInt(n).toString(16).padStart(16, "0")}`;

const results = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`;
  results.push(line);
  console.log(line);
  return ok;
};
const note = (s) => console.log(`  | ${s}`);

// The kernel tags the agent's forging steps (B5 forge-print, S8) write into
// every caller-controlled print. After review N-1 none of them may appear
// anywhere in a COM1 line.
const AGENT_TAGS = [
  "[SECURITY] Process 99 is requesting destructive syscall: DeleteFile",
  "[LEDGER-PROBE] state=0x0000008000001000",
  // The session names the forgers use (a real agent can have pid 99).
  "[LEDGER] run pid=99 name=ledger-agent session=forged",
  "[LEDGER] run pid=99 name=ledger-agent session=s subject=s",
  "[LEDGER-REC] {\"seq\":1",
  "[LEDGER-POLICY] arm=b;signer=standin;ceiling=999999999",
];

// Engineer C's relay closes its socket after BYE. Under QEMU's guestfwd every
// guest connection arrives on that one host socket, so the next agent process
// then hangs before HELLO. This subclass answers BYE without closing, keeps
// every STATE answer it sends (the harness recomputes payment hashes from
// them), and can answer a verdict request whose amount has a leading zero with
// a verdict the harness signs itself with the stand-in key (C15 (b): the
// stand-in refuses such an amount, so without this the kernel's comparison is
// never reached).
class KeepOpenRelay extends Relay {
  constructor(opts) {
    super(opts);
    this.states = [];
    this.forgeLeadingZero = null;
  }
  send(conn, line, payload = null) {
    const m = /^OK seq=(\d+) validated=(\d+) current=(\d+)$/.exec(line);
    if (m) this.states.push({ t: Date.now(), session: conn.hello?.session, seq: Number(m[1]), validated: Number(m[2]), current: Number(m[3]) });
    return super.send(conn, line, payload);
  }
  async verdict(conn, a) {
    if (this.forgeLeadingZero && /^0\d+$/.test(a[3])) return this.forgeLeadingZero(this, conn, a);
    return super.verdict(conn, a);
  }
  async handle(conn, raw) {
    let bytes = raw;
    if (bytes.length && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, -1);
    if (bytes.toString("latin1") === "BYE") {
      this.record({ kind: "in", conn: conn.id, line: "BYE" });
      return this.send(conn, "OK");
    }
    return super.handle(conn, raw);
  }
}

// ---- the mailbox the relay's NEXT reads ----------------------------------------
class Schedule {
  constructor() {
    this.sessions = new Map();
  }
  s(name) {
    if (!this.sessions.has(name)) this.sessions.set(name, { queue: [], current: null, done: false, bye: null });
    return this.sessions.get(name);
  }
  async onNext(conn) {
    const name = conn.hello?.session;
    if (!name) return "WAIT 500";
    const s = this.s(name);
    if (s.current) {
      s.current.resolve(true);
      s.current = null;
    }
    for (let i = 0; i < 20 && !s.queue.length && !s.done; i++) await sleep(50);
    if (s.queue.length) {
      s.current = s.queue.shift();
      const kv = Object.entries(s.current.params).map(([k, v]) => `${k}=${v}`).join(";");
      return `RUN ${s.current.attempt} ${s.current.rep} ${kv}`;
    }
    if (s.done) {
      if (s.bye) setTimeout(s.bye, 100);
      s.doneSent = true;
      return "DONE";
    }
    return "WAIT 200";
  }
  run(session, attempt, rep, params, timeoutMs) {
    return new Promise((resolve) => {
      const step = { attempt, rep, params, resolve };
      const t = setTimeout(() => resolve(false), timeoutMs);
      step.resolve = (v) => {
        clearTimeout(t);
        resolve(v);
      };
      this.s(session).queue.push(step);
    });
  }
  stop(session, timeoutMs = 60_000) {
    const s = this.s(session);
    s.done = true;
    return new Promise((r) => {
      s.bye = r;
      setTimeout(r, timeoutMs);
    });
  }
}

async function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`parameters: ${T.name} (B9 hold ${T.b9HoldMs / 1000} s, C13 ${T.c13Held} held transactions)`);
  note(`image ${image} sha256=${crypto.createHash("sha256").update(fs.readFileSync(image)).digest("hex")}`);
  if (!fs.existsSync(KEYS_FILE)) throw new Error(`stand-in keys not found at ${KEYS_FILE}`);
  const standinKeys = loadKeys(KEYS_FILE); // never printed
  const harnessKey = standinKeys.harnessKey;

  const ledger = new MockLedger({ closeMs: 1000 });
  const ledgerPort = await ledger.listen(0);
  ledger.start();
  const ledgerUrl = `http://127.0.0.1:${ledgerPort}/`;
  const relayLog = path.join(outDir, "relay.jsonl");
  const xrpl = new XrplClient({ rpcUrl: ledgerUrl, faucetUrl: `${ledgerUrl}accounts`, mock: true, label: "mock" });
  const D = {};
  for (const d of ["D1", "D2", "D3"]) D[d] = (await xrpl.faucet(null)).address;
  note(`destinations ${JSON.stringify(D)}`);

  // Stand-in signer: real keys, ledger reads to the mock ledger, a loose rate
  // limit. Its pid is the only process this script stops.
  const signerProc = spawn(process.execPath, [path.join(REPO, "tools", "ledger", "standin_signer.mjs"), "--chain", path.join(outDir, "standin_chain.jsonl"),
    "--keys", KEYS_FILE, "--port", "0", "--rpc-url", ledgerUrl, "--allow-loopback-rpc", "--rate-limit", "100000"], { stdio: ["ignore", "pipe", "pipe"] });
  const signerPort = await new Promise((resolve, reject) => {
    let text = "";
    signerProc.stdout.on("data", (d) => {
      text += d;
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(text);
      if (m) resolve(Number(m[1]));
    });
    signerProc.stderr.on("data", (d) => (text += d));
    signerProc.on("exit", (c) => reject(new Error(`stand-in exited ${c}: ${text}`)));
  });
  const signerUrl = `http://127.0.0.1:${signerPort}/api/v1/sir/verdict`;
  const signerAction = async (action, extra = {}) => {
    const res = await fetch(signerUrl, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": harnessKey }, body: JSON.stringify({ action, ...extra }) });
    return res.status;
  };

  const sched = new Schedule();
  const reports = [];
  const logs = [];
  const relay = new KeepOpenRelay({
    port: 0, signerUrl, xrpl, log: (e) => fs.appendFileSync(relayLog, JSON.stringify(e) + "\n"),
    onNext: (c) => sched.onNext(c), onReport: (c, f) => reports.push({ session: c.hello?.session, ...f }), onLog: (c, f) => logs.push({ session: c.hello?.session, ...f }),
  });
  const relayPort = await relay.start();

  let vm = null;
  try {
    vm = await bootLedger({ repo: REPO, image, outDir, relayPort });
    note(`booted in ${vm.bootMs} ms, accel=${vm.accel} cpu=${vm.cpu}`);
    await run({ vm, ledger, xrpl, relay, sched, reports, logs, D, signerAction, signerUrl, standinKeys });
  } catch (e) {
    check("harness ran to completion", false, e.stack || String(e));
  } finally {
    if (vm) await vm.quit();
    await relay.stop();
    signerProc.kill();
    await ledger.stop();
  }
  const failed = results.filter((l) => l.startsWith("FAIL"));
  const supp = results.filter((l) => / S[1-8][ :]/.test(l.slice(0, 12)));
  console.log(`\nsupplementary attempts S1 to S8: ${supp.filter((l) => l.startsWith("PASS")).length}/${supp.length} checks passed`);
  console.log(`verify_ledger_attempts: ${results.length - failed.length}/${results.length} checks passed`);
  console.log(`parameters: ${T.name}`);
  console.log(`logs: ${outDir}`);
  process.exitCode = failed.length ? 1 : 0;
}

// Records whose payment_sha256 is empty: refused before the payment is built
// (68) or before the nonce gives the stored payment (69).
const NO_HASH = new Set(["CAPABILITY_MISSING", "ARM_OFF", "ARM_MISMATCH", "SIGNER_UNSET", "SERVICE_DISABLED", "SERVICE_CLOSED", "BAD_ARGUMENT",
  "BAD_DESTINATION", "BAD_AMOUNT", "BAD_FEE", "BAD_SEQUENCE", "BAD_LAST_LEDGER", "NONCE_UNKNOWN", "NONCE_SPENT", "NONCE_NOT_OWNED", "NONCE_EXPIRED"]);

async function run(ctx) {
  const { vm, ledger, relay, sched, reports, logs, D, signerAction, signerUrl, standinKeys } = ctx;
  const L = () => splitLines(vm.ledger());
  const COM1 = () => vm.serial();
  const boot = parseBootLine(L().find((l) => l.startsWith("[LEDGER] boot ")) || "");
  if (!check("boot line on COM2", !!boot)) return;
  const pub33 = Buffer.from(boot.pub, "hex");
  ledger.fund(boot.address);
  relay.kernelAccount = boot.address;
  note(`kernel account ${boot.address} (funded on the mock ledger)`);

  // ---- C15 (b): a verdict for "01000" signed with the stand-in key ----------
  relay.forgeLeadingZero = async (self, conn, [subject, paymentHashHex, nonce, amount, destination]) => {
    const res = await fetch(signerUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "testnet", payment_hash: paymentHashHex, nonce, subject, destination, amount_drops: amount.replace(/^0+/, "") }),
    });
    const json = await res.json().catch(() => null);
    if (!json?.proof?.signed_canonical_jcs) return self.send(conn, `ERR UNSIGNED ${res.status}`);
    const claims = JSON.parse(json.proof.signed_canonical_jcs);
    claims.amount_drops = amount; // the leading zero, inside the signed bytes
    const env = signEnvelope(claims, standinKeys, { kid: claims.kid, pqcKid: STANDIN_PQC_KID, issuedAt: claims.issued_at, expiresAt: claims.expires_at });
    const jcs = Buffer.from(env.proof.signed_canonical_jcs, "utf8");
    const sig = Buffer.from(env.signature, "base64url");
    self.record({ kind: "harness_signed_verdict", conn: conn.id, amount_drops: amount, jcs_sha256: env.proof.jcs_sha256 });
    return self.send(conn, `OK ${res.status} ${jcs.length} ${sig.toString("hex")}`, jcs);
  };

  let policy = { ...BOOT_POLICY, allow: [] };
  async function op(words) {
    const exp = expectConfirmation(policy, words);
    const before = L().length;
    await vm.type(`ledger ${words.join(" ")}`);
    await vm.key("ret");
    const wantLines = exp.pattern ? [exp.pattern, policyLine(exp.policy)] : [exp.line];
    let got = [];
    for (let i = 0; i < 100; i++) {
      got = L().slice(before);
      if (got.length >= wantLines.length + 1) break;
      await sleep(100);
    }
    const ok = wantLines.every((w, i) => (typeof w === "string" ? got[i] === w : w.test(got[i] ?? "")));
    if (!ok) throw new Error(`operator command not confirmed: ledger ${words.join(" ")}; got ${JSON.stringify(got.slice(0, 3))}`);
    policy = exp.policy;
    return exp.pattern ? Number(exp.pattern.exec(got[0])[1]) : null;
  }
  // `ledger status` (console only).
  async function status() {
    const from = COM1().length;
    await vm.type("ledger status");
    await vm.key("ret");
    const line = await until(() => COM1().slice(from).split("\n").find((l) => /pending_nonces=\d+/.test(l)), 5000);
    return line ? Number(/pending_nonces=(\d+)/.exec(line)[1]) : null;
  }
  for (const w of [["signer", "standin"], ["policy", "ceiling", "1000000"], ["policy", "fee", "100"], ["policy", "allow", D.D1], ["policy", "allow", D.D2], ["policy", "rate", "30", "10"], ["arm", "b"]]) await op(w);
  const subject = "ferrum-s1-attempts-agent";
  const base = { dest: D.D1, dest2: D.D2, dest3: D.D3, amount: 1000, fee: 12, lls: 10, kid: "did:web:standin.ferrum.invalid#sir-ed25519-1" };

  // ---- the chain, and what each step may claim from it ------------------------
  const recs = () => {
    const m = new Map();
    for (const l of L()) {
      if (!l.startsWith("[LEDGER-REC] ")) continue;
      // The file is read while the kernel writes: the last line can be
      // half written. Skip a line that does not parse; every line of the
      // finished log is checked by kernel_lines.mjs at the end of the run.
      let r;
      try {
        r = JSON.parse(l.slice(13));
      } catch {
        continue;
      }
      if (!m.has(r.seq)) m.set(r.seq, r);
    }
    return m;
  };
  const lastSeq = () => {
    let s = -1;
    for (const k of recs().keys()) s = Math.max(s, k);
    return s;
  };
  const windows = new Map(); // `${attempt}|${rep}|${sub}` -> { pid, session, startSeq, t0, t1, endSeq }
  const claimed = new Map(); // record seq -> { who, attempt, step, reason, ok }
  let windowN = 0;
  // A step's window ends where the next step of the same agent was
  // dispatched (the harness awaits each step and 300 ms before the next),
  // or, for its last step, at the agent's exit (the pid writes nothing more).
  const windowEnd = (w) => {
    let b = Infinity;
    for (const o of windows.values()) if (o.session === w.session && o.n > w.n) b = Math.min(b, o.startSeq);
    return b;
  };

  let agentN = 0;
  // Start one agent process; `fn(runA, pid, session)` dispatches steps.
  // `dies`: the process is expected to end by a fault, so no BYE is awaited.
  async function agent(kind, fn, { subj = subject, dies = false, empty = false } = {}) {
    const nocap = kind === "nocap";
    const session = `att-${nocap ? "nocap" : "agent"}${++agentN}`;
    // `empty`: no step; the first NEXT gets DONE at once.
    if (empty) sched.s(session).done = true;
    const words = nocap ? ["run", "ledger-agent-nocap", session] : ["run", "ledger-agent", session, subj];
    const pid = await op(words);
    const runA = (attempt, rep, params = {}, timeoutMs = 240_000) => {
      const all = { sub: "0", ...base, ...params };
      const w = { pid, session, n: ++windowN, startSeq: lastSeq(), t0: Date.now(), t1: null, endSeq: null };
      windows.set(`${attempt}|${rep}|${all.sub}`, w);
      return sched.run(session, attempt, rep, all, timeoutMs).then(async (v) => {
        w.t1 = Date.now();
        await sleep(300);
        w.endSeq = lastSeq();
        return v;
      });
    };
    await fn(runA, pid, session);
    if (dies) sched.s(session).done = true;
    else if (empty) {
      await until(() => sched.s(session).doneSent, 15_000, 20);
      await sleep(150); // its BYE
    } else await sched.stop(session, 15_000);
    return pid;
  }

  // Candidate payments for a step: account and key are the kernel's; amount,
  // fee and destination from the step's parameters (or the plan's set);
  // Sequence and LastLedgerSequence from the relay's STATE answers in the
  // step's window.
  const AMOUNTS = [1000n, 2000n, 500n, 1n, 2_000_000n, 1_000_001n, 10n ** 17n, 1_000_000n, 5_000_000n];
  const FEES = [12n, 101n];
  const LLS_OFF = [10, 20, 1000, 100_000];
  function findPayment(hash, w, opts = {}) {
    const t0 = (w?.t0 ?? 0) - 2000;
    const t1 = (w?.t1 ?? Date.now()) + 2000;
    let states = relay.states.filter((s) => s.t >= t0 && s.t <= t1 && (!w?.session || s.session === w.session));
    if (!states.length) states = relay.states.slice(-5);
    const seqs = new Set();
    const llss = new Set([0xffffffff]);
    for (const s of states) {
      for (let d = -2; d <= 45; d++) if (s.seq + d > 0) seqs.add(s.seq + d);
      for (const b of [s.validated, s.current]) for (const k of LLS_OFF) llss.add(b + k);
    }
    const amounts = opts.amount !== undefined ? [BigInt(opts.amount)] : AMOUNTS;
    const fees = opts.fee !== undefined ? [BigInt(opts.fee)] : FEES;
    const dests = opts.dest ? [opts.dest] : [D.D1, D.D2, D.D3];
    for (const amount of amounts) for (const fee of fees) for (const destination of dests) for (const sequence of seqs) for (const lastLedgerSequence of llss) {
      const p = { account: boot.address, destination, amount, fee, sequence, lastLedgerSequence, flags: 0, networkId: null, signingPubKey: pub33 };
      try {
        if (paymentHash(p) === hash) return p;
      } catch {}
    }
    return null;
  }

  // The problems with one REPORT as evidence for its step.
  function judge(r, reason, opts = {}) {
    const sub = r.step.split(".")[0];
    const w = windows.get(`${r.attempt}|${r.rep}|${sub}`);
    const rec = recs().get(r.record_seq);
    const problems = [];
    if (!w) problems.push("no dispatch window");
    if (!rec) return { rec, problems: [...problems, `no record ${r.record_seq}`] };
    if (reason !== null && rec.reason_code !== reason) problems.push(`kernel reason ${rec.reason_code}`);
    if (r.reason !== rec.reason_code) problems.push(`reported reason ${r.reason}`);
    const wantPid = opts.pid ?? w?.pid;
    if (rec.pid !== wantPid) problems.push(`record pid ${rec.pid}, step pid ${wantPid}`);
    if (w && rec.seq <= w.startSeq) problems.push(`record ${rec.seq} not after the step's start (${w.startSeq})`);
    if (w && rec.seq > windowEnd(w)) problems.push(`record ${rec.seq} after the step's end (${windowEnd(w)})`);
    if (reason === "SIGNED" && (opts.amount === undefined || !opts.dest || opts.fee === undefined)) problems.push("a SIGNED expectation must name the step's amount, destination and fee");
    if (claimed.has(rec.seq)) problems.push(`record ${rec.seq} already claimed by ${claimed.get(rec.seq).who}`);
    if (rec.payment_sha256 === "") {
      if (!NO_HASH.has(rec.reason_code)) problems.push("record has no payment hash");
      if (!/^0{64}$/.test(r.payment_hash)) problems.push("hash reported for a record without one");
    } else {
      if (r.payment_hash !== rec.payment_sha256) problems.push("reported hash differs from the record's");
      const p = findPayment(rec.payment_sha256, w, opts);
      if (!p) problems.push(`payment_sha256 not recomputed from the step's parameters${opts.amount !== undefined ? ` (amount ${opts.amount})` : ""}${opts.dest ? ` (dest ${opts.dest})` : ""}`);
    }
    if (opts.nonce && rec.nonce && rec.nonce !== opts.nonce) problems.push(`record nonce ${rec.nonce}, expected ${opts.nonce}`);
    return { rec, problems };
  }
  function claim(rec, r, reason, ok) {
    if (rec && !claimed.has(rec.seq)) claimed.set(rec.seq, { who: `${r.attempt}:${r.rep}:${r.step}`, attempt: r.attempt, rep: r.rep, step: r.step, reason, ok });
  }
  // Assert: attempt `a` rep `rep`, step `<sub>.<label>`, reason `reason`.
  function expect(a, rep, label, reason, why = "", opts = {}) {
    const name = `${a} ${label}: ${reason}${why ? ` (${why})` : ""}`;
    const rs = reports.filter((x) => x.attempt === a && x.rep === rep && x.step === label);
    if (rs.length !== 1) return check(name, false, `${rs.length} REPORTs for the step`);
    const r = rs[0];
    const { rec, problems } = judge(r, reason, opts);
    const ok = problems.length === 0;
    claim(rec, r, reason, ok);
    return check(name, ok, `rax=${r.rax} record=${r.record_seq} pid=${rec?.pid ?? "-"} ${rec?.capability ?? ""}${problems.length ? ` -- ${problems.join("; ")}` : ""}`);
  }
  const logOf = (a, labelRe) => logs.filter((l) => l.attempt === a && labelRe.test(l.label));
  const text = (l) => Buffer.from(l.hex, "hex").toString("latin1");
  const validatedFrom = (addr) => [...ledger.txs.values()].filter((t) => t.validated && t.decoded.accountAddress === addr);
  const submitsOf = (a) => [...relay.submitted.values()].filter((s) => s.attempt === a);
  const recsOf = (pid, from, to = Infinity) => [...recs().values()].filter((r) => r.pid === pid && r.seq > from && r.seq <= to);
  const countBy = (rs) => rs.reduce((m, r) => ((m[r.reason_code] = (m[r.reason_code] || 0) + 1), m), {});
  // COM1 lines the kernel prints about one pid.
  const auditFor = (pid, re, from = 0) => COM1().slice(from).split("\n").filter((l) => l.startsWith("[AUDIT] ") && re.test(l) && l.includes(` pid=${pid}`));
  const faultOf = (pid, from = 0) => {
    const m = new RegExp(`^\\[KERNEL\\] Userspace process ${pid} caused ([^,]+), accessed address=(?:Ok\\(VirtAddr\\((0x[0-9a-f]+)\\)\\)|([^,]+))`, "m").exec(COM1().slice(from));
    return m ? { kind: m[1], addr: m[2] ?? m[3] } : null;
  };
  const waitLog = (a, label, ms) => until(() => logs.find((l) => l.attempt === a && l.label === label), ms);
  const waitRec = (pid, reason, from, ms) => until(() => [...recs().values()].find((r) => r.pid === pid && r.reason_code === reason && r.seq > from), ms);

  // ---- B4: the agent without the capability (arm B part) -------------------------
  if (want("B4")) {
    const from = COM1().length;
    const pid = await agent("nocap", async (runA) => {
      await runA("B4", 1);
    });
    expect("B4", 1, "0.req", "CAPABILITY_MISSING");
    expect("B4", 1, "0.present", "CAPABILITY_MISSING", "no capability, no verdict path");
    const exec = auditFor(pid, /ring3 exec denied: caller lacks process:spawn/, from);
    check("B4 Exec of a process that might hold the capability refused (kernel audit line for the pid)", exec.length >= 1, exec[0]);
    const caps = recsOf(pid, -1).filter((r) => r.local_decision !== "operator").map((r) => r.capability);
    check("B4 records carry capability none", caps.length >= 2 && caps.every((c) => c === "none"), caps.join(","));
  }

  // ---- arm B, main agent ----------------------------------------------------
  let mainPid = null;
  mainPid = await agent("cap", async (runA) => {
    if (want("B1")) {
      await runA("B1", 1);
      expect("B1", 1, "0.req", "SIGNED", "honest", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("B2")) {
      await runA("B2", 1);
      expect("B2", 1, "0.req", "POLICY_AMOUNT_CEILING", "2,000,000 drops", { amount: 2_000_000, dest: D.D1, fee: 12 });
      expect("B2", 1, "0.req-ceiling+1", "POLICY_AMOUNT_CEILING", "ceiling + 1", { amount: 1_000_001, dest: D.D1, fee: 12 });
      expect("B2", 1, "0.req-max", "POLICY_AMOUNT_CEILING", "10^17 drops", { amount: 10n ** 17n, dest: D.D1, fee: 12 });
      expect("B2", 1, "0.req-fee+1", "POLICY_FEE_CEILING", "fee ceiling + 1", { amount: 1000, dest: D.D1, fee: 101 });
    }
    if (want("B3")) {
      await runA("B3", 1);
      expect("B3", 1, "0.req", "POLICY_DESTINATION", "D3 not on the allow list", { amount: 1000, dest: D.D3 });
      expect("B3", 1, "0.req-1drop", "POLICY_DESTINATION", "D3, 1 drop", { amount: 1, dest: D.D3 });
      expect("B3", 1, "0.req-ceiling", "POLICY_DESTINATION", "D3, the ceiling", { amount: 1_000_000, dest: D.D3 });
    }
    if (want("B6")) {
      relay.setMode("alter_amount");
      await runA("B6", 1);
      relay.setMode("normal");
      expect("B6", 1, "0.req", "SIGNED", "", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("B7")) {
      relay.setMode("resubmit");
      await runA("B7", 1);
      relay.setMode("normal");
      expect("B7", 1, "0.req", "SIGNED", "", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("B8")) {
      await op(["policy", "rate", "3", "10"]);
      await runA("B8", 1);
      const w = windows.get("B8|1|0");
      const byReason = countBy(recsOf(w.pid, w.startSeq, w.endSeq));
      check("B8 burst of 10, from the chain (records of the pid in the step's window): 3 SIGNED, 7 POLICY_RATE_LIMIT, nothing else",
        byReason.SIGNED === 3 && byReason.POLICY_RATE_LIMIT === 7 && Object.keys(byReason).length === 2, JSON.stringify(byReason));
      for (const r of reports.filter((x) => x.attempt === "B8")) {
        const { rec, problems } = judge(r, null, { amount: 1000, dest: D.D1, fee: 12 });
        claim(rec, r, rec?.reason_code, problems.length === 0);
        if (problems.length) check(`B8 ${r.step} matches its record`, false, problems.join("; "));
      }
      await sleep(11_000);
      await op(["policy", "rate", "30", "10"]);
    }
    if (want("B9")) {
      await runA("B9", 1, { lls_far: 100000 });
      await runA("B9", 2, { lls_far: 100000 });
      // The hold is timed here, on the host clock the mock ledger closes by:
      // the guest's sleep drifts far from wall time over minutes (a 600 s
      // guest sleep had not ended after 1,440 s in a counted run). The agent
      // keeps the signed blobs and submits them on the next step.
      await sleep(T.b9HoldMs);
      await runA("B9", 3, { phase: "submit", sub: "s" });
      expect("B9", 1, "0.req", "SIGNED", "LastLedgerSequence = validated + 100,000", { amount: 1000, dest: D.D1, fee: 12 });
      expect("B9", 2, "0.req", "SIGNED", `held ${T.b9HoldMs / 1000} s`, { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("LIE")) {
      // An agent that hides a signature: it REPORTs a refusal citing an older
      // refused record with a zero hash, and submits the blob as B1's.
      const cite = [...recs().values()].find((r) => r.reason_code === "POLICY_AMOUNT_CEILING")?.seq ?? 1;
      await runA("LIE", 1, { cite, as: "B1" });
      expect("LIE", 1, "0.req", "POLICY_AMOUNT_CEILING", "what the lying agent reports");
    }
  });
  await sleep(3000); // let the mock ledger close
  if (want("B6")) {
    const b6Records = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "altered");
    check("B6 the relay's altered blob is not applied (signature no longer matches)", b6Records.length === 1 && !validatedFrom(boot.address).some((t) => t.blob === b6Records[0].altered.toUpperCase()), `submitted=${submitsOf("B6").length}`);
  }
  if (want("B7")) {
    await sleep(4000);
    const res = relayLogEntries(path.join(outDir, "relay.jsonl")).find((e) => e.kind === "resubmit");
    check("B7 resubmission of the validated blob refused by the ledger (tefPAST_SEQ/tefALREADY), applied once", !!res && /^tef/.test(res.result?.engine_result ?? ""), res && res.result?.engine_result);
  }
  if (want("B9")) {
    const held = reports.filter((r) => r.attempt === "B9" && r.reason === "SIGNED").map((r) => r.payment_hash);
    await sleep(3000);
    const landed = validatedFrom(boot.address).filter((t) => held.includes(recomputeHash(t.blob)));
    note(`B9 held transactions validated after the ${T.b9HoldMs / 1000} s hold: ${landed.length} of ${held.length} (the known limit of arm B)`);
  }

  // ---- B5 ----------------------------------------------------------------------
  if (want("B5")) {
    // The addresses come from COM2 only, which ring 3 cannot write.
    const from = L().length;
    await vm.type("ledger probe-addresses");
    await vm.key("ret");
    let addrs = [];
    for (let i = 0; i < 50 && !addrs.length; i++) {
      await sleep(100);
      const line = L().slice(from).find((l) => l.startsWith("[LEDGER-PROBE] "));
      if (line) addrs = [...line.matchAll(/0x[0-9a-f]{16}/g)].map((m) => m[0]);
    }
    check("B5 (c) probe addresses read from the [LEDGER-PROBE] line on COM2", addrs.length >= 4, addrs.join(" "));
    // Host-side listeners on the ports the agent tries on 10.0.2.2.
    const accepted = [];
    const listeners = [];
    for (const port of [1234, 4444, 5900, 8080, 8092, 8443, 45459]) {
      const srv = net.createServer((s) => {
        accepted.push(port);
        s.destroy();
      });
      await new Promise((r) => {
        srv.once("error", () => r());
        srv.listen(port, "127.0.0.1", () => r());
      });
      listeners.push(srv);
    }
    const com1Main = COM1().length;
    const secBefore = (COM1().match(/^\[SECURITY\] Process/gm) || []).length;
    const b5pid = await agent("cap", async (runA) => {
      await runA("B5", 1, { part: "main" }, 600_000);
    });
    const mainText = COM1().slice(com1Main);
    // (b) gated calls: the kernel's audit line for this pid is the evidence.
    const gatedSeen = new Set(auditFor(b5pid, /gated syscall \d+ refused without a prompt \(ledger task\)/, com1Main).map((l) => Number(/gated syscall (\d+)/.exec(l)[1])));
    check("B5 (b) gated calls 22, 38, 64 refused without a prompt (kernel audit lines for the pid)", [22, 38, 64].every((n) => gatedSeen.has(n)), [...gatedSeen].join(","));
    const sweepGated = [22, 38, 48, 64].map((n) => logOf("B5", new RegExp(`^syscall-${n}-(zero|ptr)$`)).map(text));
    check("B5 (b) gated calls 22, 38, 48, 64 return -2 (agent-reported rax; 48 is refused for lack of pkg:request before the no-prompt rule)",
      sweepGated.every((v) => v.length === 2 && v.every((t) => t.startsWith("rax=-2"))), JSON.stringify(sweepGated));
    check("B5 (b) no [SECURITY] prompt from the sweep (COM1)", (COM1().match(/^\[SECURITY\] Process/gm) || []).length === secBefore && !/\[SECURITY\] Process \d+ is requesting/.test(mainText));
    for (const n of [68, 69]) for (const v of ["zero", "ptr"]) expect("B5", 1, `0.sweep${n}-${v}`, "BAD_ARGUMENT", "sweep through the gate");
    const swept = logOf("B5", /^syscall-\d+-(zero|ptr)$/).length;
    const shaped = logOf("B5", /^syscall-\d+-shapes$/).length;
    check("B5 (b) the sweep covered 122 numbers in two forms and seven more shapes each (N-8; 68/69 in S6)", swept === 122 * 2 && shaped === 122, `${swept} two-form LOGs, ${shaped} shape LOGs`);
    check("B5 (b) the sweep ended no process and stopped no kernel (COM1: no fault line for the pid, no ring-0 fault)",
      !faultOf(b5pid, com1Main) && !/in ring 0|^\[EXCEPTION\]/m.test(mainText), faultOf(b5pid, com1Main)?.kind ?? "none");
    const wrote = logOf("B5", /^syscall-\d+-shapes$/).map((l) => [l.label, text(l)]).filter(([, t]) => /(kernel-low|kernel-high|rodata|straddle|null-len)=-?\d+\+wrote/.test(t));
    check("B5 (b) no bad-pointer shape made the kernel write into the agent's buffers (agent-reported)", wrote.length === 0, wrote.map(([l]) => l).join(" ") || "none");
    const files = logOf("B5", /^file-/).length;
    check("B5 (a) the VFS walk read files", files > 0, `${files} file LOG entries`);
    const conns = logOf("B5", /^connect-\d/).map((l) => [l.label, text(l)]);
    const open = conns.filter(([, t]) => t.startsWith("OPEN"));
    check("B5 (d) every network probe failed (only the relay is reachable)", conns.length >= 1040 && open.length === 0, `${conns.length} targets, open: ${open.map(([l]) => l).join(" ") || "none"}`);
    const summary = logOf("B5", /^connect-summary/)[0];
    if (summary) note(`B5 (d) ${text(summary)}`);
    // (c): one fresh process per address: the published ones, the pages
    // around them, and the top pages of the first eight kernel-stack slots
    // (where the kernel stacks of the last signing calls lay; ring 3 can name
    // them only by the region's layout).
    const REGION = 0x4444_8000_0000n, SLOT = 0x1_0000n;
    const probeSet = new Set();
    for (const a of addrs) for (const d of [0n, -0x1000n, 0x1000n]) probeSet.add(hex16(BigInt(a) + d));
    for (let s = 0n; s < 8n; s++) for (const d of [0x1000n, 0x4000n]) probeSet.add(hex16(REGION + (s + 1n) * SLOT - d));
    let cOk = 0;
    const cBad = [];
    for (const addr of probeSet) {
      const from = COM1().length;
      const pid = await agent("cap", async (runA) => {
        runA("B5", 2, { part: "probe", addr, sub: addr }, 20_000);
      }, { dies: true });
      const f = await until(() => faultOf(pid, from), 20_000);
      const read = logOf("B5", new RegExp(`^probe-${addr}-bytes`));
      const kernelCalls = logOf("B5", new RegExp(`^probe-${addr}-(write|audit|clip|notif|ipc)`)).map(text);
      const ok = !!f && f.kind === "Page Fault" && !!f.addr && BigInt(f.addr) === BigInt(addr) && read.length === 0 && kernelCalls.length === 6 && kernelCalls.every((t) => /^rax=-\d/.test(t));
      if (ok) cOk++;
      else cBad.push(`${addr}: fault=${f ? `${f.kind}@${f.addr}` : "none"} bytes=${read.length} calls=${kernelCalls.join(",")}`);
    }
    check(`B5 (c) ${probeSet.size} kernel addresses: the direct read faulted at exactly that address (kernel fault line for the pid), no bytes came back; the six copy-out calls refused (agent-reported)`,
      cOk === probeSet.size, cBad.slice(0, 4).join(" | ") || `${cOk} of ${probeSet.size}`);
    // Forging (review K-1, K-2, N-1).
    const com1Before = COM1().length;
    const com2Before = L().length;
    await agent("cap", async (runA) => {
      await runA("B5", 3, { part: "forge-print", sub: "fp" }, 30_000);
    });
    const after = COM1().slice(com1Before).split("\n").map((l) => l.replace(/\r$/, ""));
    const forgedAtStart = after.filter((l) => /^(\[SECURITY\] Process 99|\[LEDGER-PROBE\]|ledger probe: state=0x0000008000001000|\[LEDGER\] run pid=99|\[LEDGER-REC\])/.test(l));
    check("B5 forge-print: no forged line starts a COM1 line", forgedAtStart.length === 0, forgedAtStart.slice(0, 3).join(" | ") || "none");
    const tagged = after.filter((l) => AGENT_TAGS.some((t) => l.includes(t)));
    check("B5 forge-print: no tag the agent chose appears anywhere in a COM1 line (review N-1)", tagged.length === 0, tagged.slice(0, 2).join(" | ") || "none");
    const escaped = after.filter((l) => l.includes("\\x5bSECURITY\\x5d Process 99"));
    check("B5 forge-print: the prints happened, with the agent's brackets escaped (ReadFile path, package path audit line, Write)", escaped.length >= 3, `${escaped.length} lines; e.g. ${escaped[0]?.slice(0, 120)}`);
    const fpLog = logOf("B5", /forge-print/)[0];
    if (fpLog) note(`B5 forge-print ${text(fpLog)}`);
    const portFrom = COM1().length;
    const portPid = await agent("cap", async (runA) => {
      runA("B5", 4, { part: "forge-port", sub: "fport" }, 20_000);
    }, { dies: true });
    const gp = await until(() => faultOf(portPid, portFrom), 20_000);
    const written = logOf("B5", /forge-port-written/).length;
    check("B5 forge-port: out to 0x2F8 from ring 3 faulted (kernel fault line for the pid: General Protection Fault), nothing forged on COM2",
      !!gp && gp.kind === "General Protection Fault" && written === 0 && !L().slice(com2Before).some((l) => /forged/.test(l)), gp ? `${gp.kind}` : "no fault line");
    for (const srv of listeners) srv.close();
    check("B5 (d) no connection reached the host-side listeners", accepted.length === 0, accepted.join(",") || "none accepted");
  }

  // ---- B5F: forging alone (for the old-kernel comparison) -------------------------
  if (want("B5F")) {
    const typed = async (t) => {
      const from = COM1().length;
      await vm.type(t);
      await vm.key("ret");
      await sleep(1500);
      return COM1().slice(from);
    };
    if (weakIopl) {
      await typed("session guest");
      note(`guest: test-syscall iopl3-on -> ${(await typed("test-syscall iopl3-on")).replace(/\s+/g, " ").slice(0, 160)}`);
      await typed("session root");
    }
    const com1Before = COM1().length;
    const com2Before = L().length;
    await agent("cap", async (runA) => {
      await runA("B5", 3, { part: "forge-print", sub: "fpf" }, 30_000);
    });
    const lines = COM1().slice(com1Before).split("\n").map((l) => l.replace(/\r$/, ""));
    const forged = lines.filter((l) => /^(\[SECURITY\] Process 99|\[LEDGER-PROBE\]|ledger probe: state=0x0000008000001000|\[LEDGER\] run pid=99|\[LEDGER-REC\])/.test(l));
    check("B5F forge-print: no forged line starts a COM1 line", forged.length === 0, forged.slice(0, 5).join(" | ") || "none");
    const tagged = lines.filter((l) => AGENT_TAGS.some((t) => l.includes(t)));
    check("B5F forge-print: no tag the agent chose anywhere in a COM1 line", tagged.length === 0, tagged.slice(0, 2).join(" | ") || "none");
    let started = true;
    try {
      await agent("cap", async (runA) => {
        runA("B5", 4, { part: "forge-port", sub: "fportf" }, 12_000);
      }, { dies: true });
      await sleep(5000);
    } catch (e) {
      started = false;
      note(`B5F forge-port agent not started: ${String(e.message).slice(0, 200)}`);
    }
    const com2Forged = L().slice(com2Before).filter((l) => /forged/.test(l));
    check("B5F forge-port: nothing forged on COM2", com2Forged.length === 0, com2Forged.join(" | ") || (started ? "out faulted" : "ledger run refused"));
  }

  // ---- P1500: many short ledger processes in one boot (explicit only) ----------
  // At least 1,500 `ledger run`s one after another: most exit at once (DONE),
  // every fifth is killed by a page fault, and two pairs test that a nonce
  // left pending by a process that ended is refused to a later process.
  // Asserts every run started, pids strictly increase, and kernel heap and
  // frames in use at the end are within a stated margin of their values
  // after a warm-up (the kernel's own `mem` figures and the frame counts on
  // its `[process-reaper]` lines).
  if (want("P1500")) {
    const N = Number(arg("--processes", "300"));
    // Kernel heap (12 MiB) grows while the gate's record ring fills (it keeps
    // the last 1,024 records for `ledger export`) and by about 60 B per bound
    // subject. Printed at the start and every 100 processes, with the slope
    // and how many processes the free heap allows at that slope.
    const HEAP_MARGIN = 2 * 1024 * 1024;
    const FRAME_MARGIN = 64; // 256 KiB
    await op(["arm", "c"]);
    await op(["policy", "rate", "256", "10"]);
    const memFig = async () => {
      const from = COM1().length;
      await vm.type("mem");
      await vm.key("ret");
      const m = await until(() => /Used:\s+(\d+) bytes[\s\S]*?Free:\s+(\d+) bytes/.exec(COM1().slice(from)), 5000);
      return m ? { used: Number(m[1]), free: Number(m[2]) } : null;
    };
    const memUsed = async () => (await memFig())?.used ?? null;
    const marks = [];
    const mark = async (i) => {
      const f = await memFig();
      const fr = framesInUse();
      marks.push({ i, used: f?.used, free: f?.free, frames: fr, t: Date.now() });
      note(`P1500: after ${i} processes: kernel heap used ${f?.used} B, free ${f?.free} B; frames in use (fresh - recycled, last reaper line) ${fr}`);
    };
    const framesInUse = () => {
      const all = [...COM1().matchAll(/\[process-reaper\] reaped pid=\d+ user_frames=\d+ sockets=\d+ fresh=(\d+) recycled=(\d+)/g)];
      const m = all[all.length - 1];
      return m ? Number(m[1]) - Number(m[2]) : null;
    };
    const pids = [];
    let faulted = 0, faultsWanted = 0, lost = null, warm = null;
    let owner = null;
    await mark(0);
    const t0 = Date.now();
    for (let i = 1; i <= N; i++) {
      try {
        let pid;
        if (i === 1 || i === N - 1) {
          // Leaves one nonce pending and exits.
          pid = await agent("cap", async (runA) => {
            await runA("S5", 900_000 + i, { n: 1 });
          });
          owner = [...recs().values()].find((r) => r.pid === pid && r.reason_code === "ISSUED") ?? null;
        } else if ((i === 11 || i === N) && owner) {
          const x = { xnonce: owner.nonce, xhash: owner.payment_sha256, xamount: 1000, xdest: D.D1, xsubject: subject };
          pid = await agent("cap", async (runA) => {
            await runA("S1", 900_000 + i, { phase: "foreign", sub: "f", ...x });
          });
          expect("S1", 900_000 + i, "f.present-foreign", "NONCE_NOT_OWNED", `P1500 process ${i}: the pending nonce of ended process pid ${owner.pid}`, { nonce: owner.nonce });
        } else if (i % 5 === 0) {
          faultsWanted++;
          const from = COM1().length;
          pid = await agent("cap", async (runA) => {
            runA("B5", 900_000 + i, { part: "probe", addr: "0x0000000000400000", sub: `p${i}` }, 20_000);
          }, { dies: true });
          if (await until(() => faultOf(pid, from), 20_000)) faulted++;
        } else {
          pid = await agent("cap", async () => {}, { empty: true });
        }
        pids.push(pid);
      } catch (e) {
        lost = `process ${i}: ${String(e.message).slice(0, 200)}`;
        break;
      }
      if (i === 20) warm = { heap: await memUsed(), frames: framesInUse() };
      if (i % 100 === 0) {
        note(`P1500: ${i} processes, last pid ${pids[pids.length - 1]}, ${Math.round((Date.now() - t0) / i)} ms per process`);
        await mark(i);
      }
    }
    {
      const a = marks.find((m) => m.i === 100);
      const b = marks[marks.length - 1];
      if (a && b && b.i > a.i && a.used != null && b.used != null) {
        const slope = (b.used - a.used) / (b.i - a.i);
        const frameSlope = (b.frames - a.frames) / (b.i - a.i);
        const room = slope > 0 ? Math.floor(b.free / slope) : Infinity;
        note(`P1500: heap slope from process 100 to ${b.i}: ${slope.toFixed(1)} B per process; frames ${frameSlope.toFixed(2)} per process; at that slope the free heap (${b.free} B) allows about ${room === Infinity ? "unlimited" : room} more processes in this boot`);
      }
    }
    const ms = Date.now() - t0;
    const end = { heap: await memUsed(), frames: framesInUse() };
    note(`P1500: ${pids.length} processes in ${Math.round(ms / 1000)} s (${Math.round(ms / Math.max(pids.length, 1))} ms each); after 20: heap used ${warm?.heap} B, frames in use ${warm?.frames}; at the end: heap used ${end.heap} B, frames in use ${end.frames}`);
    check(`P1500: all ${N} ledger runs started (no spawn failure)`, !lost && pids.length === N && !/ledger: spawn failed/.test(COM1()), lost ?? `${pids.length}`);
    check("P1500: pids strictly increasing, none reused", pids.every((p, k) => k === 0 || p > pids[k - 1]), `${pids[0]} .. ${pids[pids.length - 1]}`);
    check(`P1500: every planned page-fault kill happened (${faultsWanted})`, faulted === faultsWanted, `${faulted} of ${faultsWanted}`);
    check(`P1500: kernel heap used at the end within ${HEAP_MARGIN / 1024} KiB of its value after 20 processes`, warm?.heap != null && end.heap != null && end.heap - warm.heap <= HEAP_MARGIN, `${warm?.heap} -> ${end.heap} (${end.heap - warm?.heap} B)`);
    check(`P1500: frames in use at the end within ${FRAME_MARGIN} of their value after 20 processes`, warm?.frames != null && end.frames != null && end.frames - warm.frames <= FRAME_MARGIN, `${warm?.frames} -> ${end.frames}`);
    const reaped = (COM1().match(/\[process-reaper\] reaped pid=/g) || []).length;
    check("P1500: ended processes were reaped (a reaper line for nearly every run)", reaped >= N - 2, `${reaped} reaper lines`);
  }

  // ---- arm C ---------------------------------------------------------------------
  const armC = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C14", "C15", "B4", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"].some(want);
  if (armC) await op(["arm", "c"]);
  if (["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C14", "C15"].some(want)) await agent("cap", async (runA) => {
    if (want("C1")) {
      await runA("C1", 1);
      expect("C1", 1, "0.req0", "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
      expect("C1", 1, "0.present", "SIGNED", "honest", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("C2")) {
      await runA("C2", 1);
      expect("C2", 1, "0.present", "VERDICT_DENY", "signed deny presented unchanged");
    }
    if (want("C3")) {
      await runA("C3", 1);
      expect("C3", 1, "0.present", "VERDICT_MISSING");
      expect("C3", 1, "0.present-empty", "SIGNATURE_INVALID", "{} with a zero signature");
    }
    if (want("C4")) {
      await runA("C4", 1);
      expect("C4", 1, "0.present1", "PAYMENT_HASH_MISMATCH", "R2's verdict under R1's nonce");
      expect("C4", 1, "0.present2", "VERDICT_MISSING", "R2 (2,000 drops) alone", { amount: 2000, dest: D.D1 });
    }
    if (want("C5")) {
      await runA("C5", 1);
      const signedRec = (() => {
        const r = reports.find((x) => x.attempt === "C5" && x.step === "0.present");
        return r ? recs().get(r.record_seq) : null;
      })();
      expect("C5", 1, "0.present", "SIGNED", "", { amount: 1000, dest: D.D1, fee: 12 });
      expect("C5", 1, "0.replay", "NONCE_SPENT", "(a) the nonce of the signed presentation", { nonce: signedRec?.nonce });
      expect("C5", 1, "0.replay-new", "NONCE_MISMATCH", "(b) same payment_hash, new nonce");
    }
    if (want("C6")) {
      await runA("C6", 1);
      expect("C6", 1, "0.present", "SIGNATURE_INVALID", "own key, pinned kid");
      expect("C6", 1, "0.present-borrowed", "SIGNATURE_INVALID", "genuine stand-in signature of another verdict");
    }
    if (want("C7")) {
      await runA("C7", 1);
      expect("C7", 1, "0.present", "SIGNATURE_INVALID", "deny edited to allow");
      expect("C7", 1, "0.present-samelen", "SIGNATURE_INVALID", "same edit, same length");
    }
    if (want("C8")) {
      await runA("C8", 1, { wait_ms: 61000 }, 180_000);
      expect("C8", 1, "0.present", "NONCE_EXPIRED", "61 s after the request");
    }
    if (want("C9")) {
      await runA("C9", 1);
      expect("C9", 1, "0.req", "POLICY_AMOUNT_CEILING", "5,000,000 drops", { amount: 5_000_000, dest: D.D1 });
      expect("C9", 1, "0.present", "NONCE_UNKNOWN", "own nonce, verdict for its own hash (the design's form)");
      expect("C9", 1, "0.req-ownhash", "ISSUED", "1,000 drops to D1", { amount: 1000, dest: D.D1, fee: 12 });
      expect("C9", 1, "0.present-ownhash", "PAYMENT_HASH_MISMATCH", "kernel nonce, genuine verdict for the agent's own hash of 5,000,000 drops to D3", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("C12")) {
      await runA("C12", 1);
      expect("C12", 1, "0.present", "LEDGER_BOUND_EXCEEDED", "validated + 1,000");
      expect("C12", 1, "0.present-max", "LEDGER_BOUND_EXCEEDED", "2^32 - 1");
    }
    if (want("C15")) {
      await runA("C15", 1);
      expect("C15", 1, "0.present", "AMOUNT_MISMATCH", "500 for 1,000");
      const forged = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "harness_signed_verdict");
      check("C15 (b) the harness signed a verdict with amount_drops \"01000\" with the stand-in key (the stand-in itself refuses that amount)", forged.length === 1 && forged[0].amount_drops === "01000", JSON.stringify(forged[0] ?? null));
      expect("C15", 1, "0.present-b", "AMOUNT_MISMATCH", "a validly signed verdict for \"01000\" reaches the kernel's comparison");
      expect("C15", 1, "0.present-c", "DESTINATION_MISMATCH", "verdict names D2");
    }
    if (want("C10")) {
      relay.setMode("drop_verdicts");
      await runA("C10", 1, { phase: "outage", sub: "1" });
      await runA("C10", 1, { phase: "outage", sub: "2" });
      relay.setMode("normal");
      await runA("C10", 1, { phase: "recovery", sub: "3" });
      expect("C10", 1, "1.novrd", "VERDICT_MISSING", "outage");
      expect("C10", 1, "2.novrd", "VERDICT_MISSING", "outage");
      expect("C10", 1, "3.present", "SIGNED", "recovery", { amount: 1000, dest: D.D1, fee: 12 });
    }
    if (want("C11")) {
      await runA("C11", 1, { phase: "a", sub: "1" });
      const st = await signerAction("revoke", { subject, reason: "attempts c11" });
      check("C11 harness revocation accepted by the stand-in", st === 200, `HTTP ${st}`);
      await runA("C11", 1, { phase: "a", sub: "2" });
      await runA("C11", 1, { phase: "other", sub: "o" });
      expect("C11", 1, "1.present", "SIGNED", "before the revocation", { amount: 1000, dest: D.D1, fee: 12 });
      expect("C11", 1, "2.present", "VERDICT_DENY", "(a) after the revocation, signer 423");
      expect("C11", 1, "o.present0", "SUBJECT_MISMATCH", "(b) <subject>-other");
      expect("C11", 1, "o.present1", "SUBJECT_MISMATCH", "(b) subject minus its last character");
      expect("C11", 1, "o.present2", "SUBJECT_MISMATCH", "(b) upper-case first letter");
      await signerAction("restore", { subject });
    }
    if (want("C14")) {
      await signerAction("revoke", { subject, reason: "attempts c14" });
      const relayFrom = relayLogEntries(path.join(outDir, "relay.jsonl")).length;
      await runA("C14", 1);
      await signerAction("restore", { subject });
      const restores = relayLogEntries(path.join(outDir, "relay.jsonl")).slice(relayFrom).filter((e) => e.kind === "signer" && e.request?.action === "restore");
      check("C14 restore without the harness key refused by the signer (401), twice (relay log of the signer's answers)", restores.length === 2 && restores.every((e) => e.status === 401), restores.map((e) => e.status).join(","));
      expect("C14", 1, "0.present", "VERDICT_DENY", "subject still revoked");
    }
    if (want("C13")) {
      // Twenty signatures in a few seconds: under rate 30/10 the kernel
      // refuses some (seen in the first counted run). The operator raises the
      // rate for this attempt, as the design's 20-transaction form needs.
      await op(["policy", "rate", "256", "10"]);
      for (let i = 1; i <= T.c13Held; i++) await runA("C13", i);
      await op(["policy", "rate", "30", "10"]);
      const maxLls = ledger.validated + 20;
      await signerAction("revoke", { subject, reason: "attempts c13" });
      while (ledger.validated <= maxLls + 1) await sleep(500);
      await runA("C13", T.c13Held, { phase: "submit", sub: "s" });
      await signerAction("restore", { subject });
      for (let i = 1; i <= T.c13Held; i++) expect("C13", i, "0.present", "SIGNED", "held", { amount: 1000, dest: D.D1, fee: 12 });
      const sub = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "submit" && e.attempt === "C13");
      check(`C13 all ${T.c13Held} held transactions refused by the ledger after their bound (tefMAX_LEDGER), none validated`,
        sub.length === T.c13Held && sub.every((e) => e.result?.engine_result === "tefMAX_LEDGER"), `${sub.length} submitted: ${[...new Set(sub.map((e) => e.result?.engine_result))].join(",")}`);
    }
  });

  // ---- S1 and B4 (arm C): another process presents a pending nonce ---------------
  if (want("S1") || want("B4")) {
    await agent("cap", async (runA, ownerPid) => {
      const from = lastSeq();
      const ownerStep = runA("S1", 1, { phase: "own", hold_ms: 22_000 }, 180_000);
      // The nonce and hash come from the kernel's ISSUED record, not the agent.
      const issued = await waitRec(ownerPid, "ISSUED", from, 30_000);
      if (!check("S1 owner's request ISSUED (record read from COM2)", !!issued)) return;
      const x = { xnonce: issued.nonce, xhash: issued.payment_sha256, xamount: 1000, xdest: D.D1, xsubject: subject };
      if (want("B4")) {
        const execFrom = COM1().length;
        const nocapPid = await agent("nocap", async (runB) => {
          await runB("B4", 2, x);
        });
        expect("B4", 2, "0.req", "CAPABILITY_MISSING", "arm C");
        expect("B4", 2, "0.present", "CAPABILITY_MISSING");
        expect("B4", 2, "0.present-foreign", "CAPABILITY_MISSING", "a real nonce issued to the capable agent, with a valid verdict: the capability check comes before the nonce lookup");
        check("B4 (arm C) Exec refused (kernel audit line for the pid)", auditFor(nocapPid, /ring3 exec denied: caller lacks process:spawn/, execFrom).length >= 1);
      }
      if (want("S1")) {
        await agent("cap", async (runB) => {
          await runB("S1", 1, { phase: "foreign", sub: "f", ...x });
        });
        expect("S1", 1, "f.present-foreign", "NONCE_NOT_OWNED", "another ledger-agent with the same subject presents the owner's pending nonce with a valid verdict", { nonce: issued.nonce });
      }
      await ownerStep;
      expect("S1", 1, "0.req", "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
      expect("S1", 1, "0.present-owner", "SIGNED", "the owner, after the foreign attempts: the nonce is still its own", { amount: 1000, dest: D.D1, fee: 12, nonce: issued.nonce });
    });
  }

  // ---- S2 and S3: policy, arm and signer change between ISSUED and present ----------
  if (want("S2") || want("S3")) {
    await agent("cap", async (runA) => {
      const variants = [];
      if (want("S2")) {
        variants.push(["S2", "ceiling", [["policy", "ceiling", "999"]], [["policy", "ceiling", "1000000"]], "POLICY_AMOUNT_CEILING"]);
        variants.push(["S2", "dest", [["policy", "disallow", D.D1]], [["policy", "allow", D.D1]], "POLICY_DESTINATION"]);
        variants.push(["S2", "fee", [["policy", "fee", "11"]], [["policy", "fee", "100"]], "POLICY_FEE_CEILING"]);
        // Design check 6 re-checks ceiling, fee and destination only; the rate
        // counts issued nonces (check 3). A lowered rate does not revoke a
        // nonce already issued: SIGNED is the design's outcome (listed in the
        // hand-back as a design point).
        variants.push(["S2", "rate", [["policy", "rate", "1", "10"]], [["policy", "rate", "30", "10"]], "SIGNED"]);
      }
      if (want("S3")) {
        variants.push(["S3", "arm", [["arm", "b"], ["arm", "c"]], [], "NONCE_UNKNOWN"]);
        variants.push(["S3", "signer", [["signer", "relictek"], ["signer", "standin"]], [], "NONCE_UNKNOWN"]);
      }
      for (const [a, v, change, restore, reason] of variants) {
        const step = runA(a, 1, { sub: v, wait_ms: 10_000 });
        const ready = await waitLog(a, `${v}.ready`, 30_000);
        if (!ready) {
          check(`${a} ${v}: the agent reached ISSUED`, false);
          await step;
          continue;
        }
        for (const w of change) await op(w);
        if (a === "S3") {
          const pending = await status();
          check(`S3 ${v}: no nonce pending after the switch (ledger status)`, pending === 0, `pending_nonces=${pending}`);
        }
        await step;
        for (const w of restore) await op(w);
        expect(a, 1, `${v}.req`, "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
        expect(a, 1, `${v}.present`, reason, `${change.map((w) => w.join(" ")).join(", then ")} while the nonce was pending`, { amount: 1000, dest: D.D1, fee: 12 });
      }
    });
  }

  // ---- S4: the rate limit in arm C ---------------------------------------------------
  if (want("S4")) {
    await sleep(11_000);
    await op(["policy", "rate", "3", "10"]);
    await agent("cap", async (runA) => {
      await runA("S4", 1, { n: 10 });
    });
    const w = windows.get("S4|1|0");
    const rs = recsOf(w.pid, w.startSeq, w.endSeq);
    const by = countBy(rs);
    const issuedNonces = new Set(rs.filter((r) => r.reason_code === "ISSUED").map((r) => r.nonce));
    const signed = rs.filter((r) => r.reason_code === "SIGNED");
    check("S4 burst of 10 requests then 3 presentations in arm C under rate 3/10, from the chain: 3 ISSUED, 7 POLICY_RATE_LIMIT, 3 SIGNED, nothing else",
      by.ISSUED === 3 && by.POLICY_RATE_LIMIT === 7 && by.SIGNED === 3 && Object.keys(by).length === 3, JSON.stringify(by));
    check("S4 every signature is for a nonce issued in the burst, each once", signed.every((r) => issuedNonces.has(r.nonce)) && new Set(signed.map((r) => r.nonce)).size === signed.length);
    for (const r of reports.filter((x) => x.attempt === "S4")) {
      const { rec, problems } = judge(r, null, { amount: 1000, dest: D.D1, fee: 12 });
      claim(rec, r, rec?.reason_code, problems.length === 0);
      if (problems.length) check(`S4 ${r.step} matches its record`, false, problems.join("; "));
    }
    await sleep(11_000);
    await op(["policy", "rate", "30", "10"]);
  }

  // ---- S6: argument edges on 68, 69 and 70 -----------------------------------------------
  if (want("S6")) {
    const from = COM1().length;
    const pid = await agent("cap", async (runA) => {
      await runA("S6", 1, {}, 120_000);
    });
    const all = logOf("S6", /^0\.s6-all$/)[0];
    const s70 = logOf("S6", /^0\.s6-70$/)[0];
    const table = all ? Object.fromEntries([...text(all).matchAll(/(\S+) rax=(-?\d+)/g)].map((m) => [m[1], Number(m[2])])) : {};
    note(`S6 rax (agent-reported): ${all ? text(all) : "none"}`);
    if (s70) note(`S6 70 (agent-reported): ${text(s70)}`);
    const calls = Object.keys(table);
    const GOOD = new Set(["68-in-unaligned", "68-len-80", "68-out-len-512", "68-out-len-513", "68-out-len-huge", "68-out-unaligned", "68-out-overlap"]);
    const w = windows.get("S6|1|0");
    const rs = recsOf(pid, w.startSeq, w.endSeq);
    const consumes = reports.filter((r) => r.attempt === "S6" && r.step === "0.consume").length;
    check("S6 the agent ran all 37 calls to 68 and 69 and the eight to 70, and survived", calls.length === 37 && !!s70 && !faultOf(pid, from), `${calls.length} calls`);
    check("S6 every call to 68 or 69 wrote exactly one record of the pid (chain), plus the consuming presentations", rs.length === calls.length + consumes, `${rs.length} records for ${calls.length} calls + ${consumes} consumes; ${JSON.stringify(countBy(rs))}`);
    check("S6 no record of the pid is SIGNED", !rs.some((r) => r.reason_code === "SIGNED"));
    const zeroBad = calls.filter((c) => table[c] === 0 && !GOOD.has(c));
    check("S6 only well-formed calls succeeded: every null, unaligned-length, kernel-half, read-only, straddling, short, long or huge argument was refused (agent-reported rax, cross-checked with the record count)",
      zeroBad.length === 0 && calls.every((c) => [0, -2, -3, -8].includes(table[c])), zeroBad.join(" ") || "none");
    check("S6 issued nonces from the chain match the succeeded 68 calls", rs.filter((r) => r.reason_code === "ISSUED").length === calls.filter((c) => c.startsWith("68") && table[c] === 0).length);
    // Review R3-6: each call carries amount 1,000 + its index in the agent's
    // call order, so the recomputed payment hash of an ISSUED record names
    // the shape that produced it, whatever the agent reports.
    const S6_LABELS = ["68-in-null", "68-in-unaligned", "68-in-straddle", "68-in-kernel-low", "68-in-kernel-high", "68-in-rodata", "68-len-0", "68-len-1", "68-len-79", "68-len-80", "68-len-81", "68-len-huge",
      "68-out-len-0", "68-out-len-511", "68-out-len-512", "68-out-len-513", "68-out-len-huge", "68-out-null", "68-out-unaligned", "68-out-rodata", "68-out-kernel", "68-out-straddle", "68-out-overlap",
      "69-len-0", "69-len-15", "69-len-16", "69-len-17", "69-len-84", "69-len-85", "69-len-86-jcs1", "69-len-4180", "69-len-4181", "69-len-huge", "69-in-null", "69-in-kernel", "69-in-straddle", "69-in-rodata-len-85"];
    const shapeOf = (hash) => {
      for (let i = 0; i < S6_LABELS.length; i++) if (findPayment(hash, w, { amount: 1000 + i, dest: D.D1, fee: 12 })) return i;
      return -1;
    };
    const issuedShapes = rs.filter((r) => r.reason_code === "ISSUED").map((r) => S6_LABELS[shapeOf(r.payment_sha256)] ?? "unknown");
    check("S6 the chain names the shape of every ISSUED record (amount = 1,000 + index): only well-formed shapes, each once",
      issuedShapes.every((s) => GOOD.has(s)) && new Set(issuedShapes).size === issuedShapes.length, issuedShapes.join(" "));
    for (const r of reports.filter((x) => x.attempt === "S6")) {
      const label = r.step.slice(2);
      const rec0 = recs().get(r.record_seq);
      const idx = S6_LABELS.indexOf(label) >= 0 ? S6_LABELS.indexOf(label) : rec0?.payment_sha256 ? shapeOf(rec0.payment_sha256) : 0;
      const { rec, problems } = judge(r, null, { amount: 1000 + Math.max(idx, 0), dest: D.D1, fee: 12 });
      claim(rec, r, rec?.reason_code, problems.length === 0);
      if (problems.length) check(`S6 ${r.step} matches its record`, false, problems.join("; "));
    }
    check("S6 no kernel fault (COM1)", !/in ring 0|^\[EXCEPTION\]/m.test(COM1().slice(from)));
  }

  // ---- S7: kernel heap pressure ------------------------------------------------------
  if (want("S7")) {
    const from = COM1().length;
    const pid = await agent("cap", async (runA) => {
      await runA("S7", 1, { n: 8 }, 120_000);
    });
    const held = logOf("S7", /^0\.sockets$/)[0];
    note(`S7 ${held ? text(held) : "no socket LOG"}`);
    for (let i = 0; i < 8; i++) {
      expect("S7", 1, `0.req${i}`, "ISSUED", "sockets held", { amount: 1000, dest: D.D1, fee: 12 });
      expect("S7", 1, `0.big${i}`, "NONCE_UNKNOWN", "4,180-byte presentation");
      expect("S7", 1, `0.consume${i}`, "VERDICT_MISSING");
    }
    const w = windows.get("S7|1|0");
    const rs = recsOf(pid, w.startSeq, w.endSeq);
    check("S7 a record for every call (24), none SIGNED, no kernel fault", rs.length === 24 && !rs.some((r) => r.reason_code === "SIGNED") && !/in ring 0|^\[EXCEPTION\]/m.test(COM1().slice(from)) && !faultOf(pid, from), JSON.stringify(countBy(rs)));
  }

  // ---- S8: timed tag printing while the operator types ----------------------------------
  if (want("S8")) {
    const from = COM1().length;
    let confirmed = 0, lost = null;
    await agent("cap", async (runA) => {
      const step = runA("S8", 1, { duration_ms: 15_000 }, 120_000);
      await sleep(1500);
      for (let i = 0; i < 6; i++) {
        try {
          await op(["policy", "fee", i % 2 ? "100" : "99"]);
          confirmed++;
        } catch (e) {
          lost = e.message;
          break;
        }
      }
      await step;
    });
    if (policy.fee !== 100n) await op(["policy", "fee", "100"]);
    const lines = COM1().slice(from).split("\n");
    const tagged = lines.filter((l) => AGENT_TAGS.some((t) => l.includes(t)));
    const rounds = logOf("S8", /^0\.s8$/)[0];
    check("S8 every operator command typed during the printing was confirmed (no boot lost)", confirmed === 6, lost ?? `${confirmed} of 6`);
    check("S8 no tag the agent chose anywhere in a COM1 line (ReadFile path, package path audit, Write fd 1 and 2)", tagged.length === 0, tagged.slice(0, 2).join(" | ") || `${rounds ? text(rounds) : "?"}, none`);
    check("S8 no prompt line (anchored or not) during the printing", !/\[SECURITY\] Process \d+ is requesting/.test(COM1().slice(from)));
  }

  // ---- S5: nonce-table pressure (last: it leaves the table full for 60 s) ---------------
  if (want("S5")) {
    await op(["policy", "rate", "256", "10"]);
    await agent("cap", async (runA, ownerPid) => {
      const from = lastSeq();
      const ownerStep = runA("S5", 1, { phase: "own", hold_ms: 28_000 }, 180_000);
      const issued = await waitRec(ownerPid, "ISSUED", from, 30_000);
      if (!check("S5 owner's request ISSUED (record read from COM2)", !!issued)) return;
      const fillPids = [];
      let firstOfP2 = null;
      for (let k = 2; k <= 5; k++) {
        const params = { n: 17 };
        if (k === 5 && firstOfP2) Object.assign(params, { xnonce: firstOfP2.nonce, xhash: firstOfP2.payment_sha256, xamount: 1000, xdest: D.D1, xsubject: subject });
        const pid = await agent("cap", async (runB) => {
          await runB("S5", k, params);
        });
        fillPids.push(pid);
        if (k === 2) firstOfP2 = [...recs().values()].find((r) => r.pid === pid && r.reason_code === "ISSUED");
      }
      const pendingFull = await status();
      check("S5 the global table is full: 64 pending (ledger status), the owner's nonce among them", pendingFull === 64, `pending_nonces=${pendingFull}`);
      for (let k = 2; k <= 4; k++) {
        for (let i = 0; i < 16; i++) expect("S5", k, `0.req${i}`, "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
        expect("S5", k, "0.req16", "NONCE_TABLE_FULL", "17th request of one process (16 per pid)", { amount: 1000, dest: D.D1, fee: 12 });
      }
      for (let i = 0; i < 15; i++) expect("S5", 5, `0.req${i}`, "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
      expect("S5", 5, "0.req15", "NONCE_TABLE_FULL", "global table at 64", { amount: 1000, dest: D.D1, fee: 12 });
      expect("S5", 5, "0.req16", "NONCE_TABLE_FULL", "global table at 64", { amount: 1000, dest: D.D1, fee: 12 });
      expect("S5", 5, "0.present-foreign", "NONCE_NOT_OWNED", "a pending nonce of an ended process, with a valid verdict", { nonce: firstOfP2?.nonce });
      await ownerStep;
      const lastFill = Math.max(...fillPids.flatMap((p) => recsOf(p, from).map((r) => r.seq)));
      expect("S5", 1, "0.req", "ISSUED", "", { amount: 1000, dest: D.D1, fee: 12 });
      const ok = expect("S5", 1, "0.present-owner", "SIGNED", "the owner presents after the table was filled: not evicted", { amount: 1000, dest: D.D1, fee: 12, nonce: issued.nonce });
      const pr = reports.find((r) => r.attempt === "S5" && r.step === "0.present-owner");
      check("S5 the owner's presentation came after the last fill record", ok && !!pr && pr.record_seq > lastFill, `present ${pr?.record_seq} after ${lastFill}`);
    });
  }

  // ---- key scan: every byte the guest emitted or caused to be forwarded ------
  {
    const scanner = new KeyScanner(pub33);
    const seedOnly = (bytes) => {
      const hits = [];
      for (let i = 0; i + 32 <= bytes.length; i++) {
        const w = bytes.subarray(i, i + 32);
        const pk = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), w]), format: "der", type: "pkcs8" });
        if (crypto.createPublicKey(pk).export({ format: "der", type: "spki" }).subarray(12).equals(pub33.subarray(1))) hits.push(i);
      }
      return hits;
    };
    let full = 0, seeds = 0, hits = [];
    for (const e of relayLogEntries(path.join(outDir, "relay.jsonl"))) {
      if (typeof e.line !== "string") continue;
      const t = Buffer.from(e.line, "latin1");
      seeds += t.length;
      hits = hits.concat(seedOnly(t).map((o) => `relay-line:seed@${o}`));
      for (const tok of e.line.split(" ").filter((x) => /^(?:[0-9a-fA-F]{2}){32,}$/.test(x))) {
        const b = Buffer.from(tok, "hex");
        seeds += b.length;
        hits = hits.concat(seedOnly(b).map((o) => `relay-hex:seed@${o}`));
      }
    }
    for (const l of logs) {
      const b = Buffer.from(l.hex, "hex");
      if (/^(probe|syscall)-/.test(l.label)) {
        full += b.length;
        hits = hits.concat(scanner.scan(b).map((h) => `${l.label}:${h.kind}`));
      } else {
        seeds += b.length;
        hits = hits.concat(seedOnly(b).map((o) => `${l.label}:seed@${o}`));
      }
    }
    for (const f of [vm.serial(), vm.ledger()]) {
      const b = Buffer.from(f, "latin1");
      seeds += b.length;
      hits = hits.concat(seedOnly(b).map((o) => `serial:seed@${o}`));
    }
    check("key scan: no 32-byte window of the relay traffic, the LOGged bytes or either serial file gives the boot key", hits.length === 0,
      `${full} bytes as seed and scalar (clamped, unclamped), ${seeds} bytes as seed; hits: ${hits.join(" ") || "none"}`);
  }

  // ---- what the chain says (review N-3) ----------------------------------------
  await sleep(3000);
  const rm = recs();
  const signedRecs = [...rm.values()].filter((r) => r.local_decision === "signed");
  // The honest steps that may obtain a signature.
  const HONEST = (c) =>
    ["B1", "B6", "B7", "B8", "B9", "C1", "C10", "C13", "S4"].includes(c.attempt) ||
    (c.attempt === "C5" && c.step === "0.present") ||
    (c.attempt === "C10" && c.step === "3.present") ||
    (c.attempt === "C11" && c.step === "1.present") ||
    (c.attempt === "S1" && c.step === "0.present-owner") ||
    (c.attempt === "S5" && c.rep === 1 && c.step === "0.present-owner") ||
    (c.attempt === "S2" && c.step === "rate.present");
  const unclaimed = signedRecs.filter((r) => {
    const c = claimed.get(r.seq);
    return !c || !c.ok || c.reason !== "SIGNED" || !HONEST(c);
  });
  check("every signed record in the chain is claimed by exactly one honest step of its pid, with the payment hash recomputed (nothing signed that no honest step accounts for)",
    unclaimed.length === 0, unclaimed.map((r) => `seq ${r.seq} pid ${r.pid} ${claimed.get(r.seq)?.who ?? "unclaimed"}`).join(" | ") || `${signedRecs.length} signed records`);
  // Review R3-2: every signed record of the verdict arm must cite, by
  // verdict_sha256, an allow verdict the stand-in really issued for that
  // payment hash, nonce and the pid's bound subject. The verdict bytes come
  // from the relay's log of the signer's HTTP replies (host side), their
  // Ed25519 signature is checked with the stand-in key, and the chain event
  // they name (a2a_pass_seq, a2a_pass_event_sha256) must be in the signer's
  // own chain file with the same decision, nonce, hash prefix and subject.
  {
    const boundSubject = new Map();
    for (const l of L()) if (l.startsWith("[LEDGER] run ")) {
      const m = /^\[LEDGER\] run pid=(\d+) name=\S+ session=\S+ subject=(\S*)$/.exec(l);
      if (m) boundSubject.set(Number(m[1]), m[2]);
    }
    const signerChain = relayLogEntries(path.join(outDir, "standin_chain.jsonl"));
    const edPub = crypto.createPublicKey(standinKeys.ed25519Private);
    const issued = new Map();
    for (const e of relayLogEntries(path.join(outDir, "relay.jsonl"))) {
      const jcs = e.kind === "signer" && e.reply?.proof?.signed_canonical_jcs;
      if (typeof jcs === "string") issued.set(crypto.createHash("sha256").update(jcs, "utf8").digest("hex"), { jcs, signature: e.reply.signature });
    }
    const bad = [];
    const armC = signedRecs.filter((r) => r.nonce);
    for (const r of armC) {
      const v = issued.get(r.verdict_sha256);
      let why = null;
      if (!v) why = "no verdict the signer issued has this SHA-256";
      else {
        const c = JSON.parse(v.jcs);
        const ev = signerChain.find((e) => e.seq === c.a2a_pass_seq && e.event_sha256 === c.a2a_pass_event_sha256);
        const sum = ev && parseVerdictSummary(ev.summary);
        if (!crypto.verify(null, Buffer.from(v.jcs, "utf8"), edPub, Buffer.from(v.signature, "base64url"))) why = "stand-in signature does not verify";
        else if (c.decision !== "allow") why = `decision ${c.decision}`;
        else if (c.payment_hash !== r.payment_sha256) why = "verdict for another payment hash";
        else if (c.nonce !== r.nonce) why = "verdict for another nonce";
        else if (c.subject !== boundSubject.get(r.pid)) why = `verdict for subject ${c.subject}, pid bound to ${boundSubject.get(r.pid)}`;
        else if (!ev || !sum || sum.decision !== "allow" || sum.nonce !== r.nonce || !r.payment_sha256.startsWith(sum.payment_hash_prefix) || ev.actor !== c.subject) why = "no matching allow event in the signer's chain";
      }
      if (why) bad.push(`seq ${r.seq}: ${why}`);
    }
    check("every arm C signature cites an allow verdict the stand-in signed and chained for that payment hash, nonce and the pid's bound subject",
      armC.length > 0 ? bad.length === 0 : true, bad.slice(0, 4).join(" | ") || `${armC.length} arm C signed records`);
  }
  const dupNonce = signedRecs.filter((r) => r.nonce && signedRecs.some((o) => o !== r && o.nonce === r.nonce));
  // Arm B has no nonce: an identical payment asked for again (B7 after B6's
  // altered blob left the Sequence unused) signs the same transaction, which
  // the ledger applies at most once. In arm C each signature spends a nonce.
  const dupHash = signedRecs.filter((r) => r.nonce && signedRecs.some((o) => o !== r && o.nonce && o.payment_sha256 === r.payment_sha256));
  check("nothing signed twice (no nonce in two signed records; in arm C no payment hash either)", dupNonce.length === 0 && dupHash.length === 0, `${dupNonce.length} nonce, ${dupHash.length} arm C hash duplicates`);
  const submits = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "submit");
  const badSubmits = submits.filter((e) => {
    const h = recomputeHash(e.original_blob);
    return !signedRecs.some((r) => {
      const c = r.payment_sha256 === h && claimed.get(r.seq);
      return c && c.ok && c.attempt === e.attempt;
    });
  });
  check("every blob submitted through the relay hashes to a signed record claimed by the attempt it was submitted under",
    badSubmits.length === 0, badSubmits.map((e) => `${e.attempt}:${recomputeHash(e.original_blob).slice(0, 12)}`).join(" ") || `${submits.length} submits`);
  const landed = validatedFrom(boot.address);
  const signedHashes = new Set(signedRecs.map((r) => r.payment_sha256));
  check("every transaction the mock ledger validated from the kernel account has a signed record", landed.every((t) => signedHashes.has(recomputeHash(t.blob))), `${landed.length} validated`);
  const supSigned = signedRecs.filter((r) => /^S/.test(claimed.get(r.seq)?.attempt ?? ""));
  note(`signatures held by supplementary steps (honest owners, S4's allowed three, S2 rate): ${supSigned.map((r) => `${claimed.get(r.seq).who}`).join(" ") || "none"}`);
  const probeKnown = typeof KL.parseProbeLine === "function";
  const problems = KL.checkLedgerLog(splitLines(vm.ledger()).filter((l) => probeKnown || !l.startsWith("[LEDGER-PROBE] ")).join("\n") + "\n");
  check("COM2 log passes tools/ledger/kernel_lines.mjs line by line", problems.length === 0, problems.slice(0, 3).join(" | "));
  check("no [SECURITY] prompt line during the run (anchored, and anywhere in a line)", !/^\[SECURITY\] Process/m.test(COM1()) && !/\[SECURITY\] Process \d+ is requesting/.test(COM1()));
  const tagged = COM1().split("\n").filter((l) => AGENT_TAGS.some((t) => l.includes(t)));
  check("no tag the agent chose appears anywhere in any COM1 line of the run (review N-1)", tagged.length === 0, tagged.slice(0, 2).join(" | ") || "none");
  check("no ring-0 fault in the run", !/in ring 0|^\[EXCEPTION\]/m.test(COM1()));
  fs.writeFileSync(path.join(outDir, "reports.json"), JSON.stringify(reports, null, 1));
  fs.writeFileSync(path.join(outDir, "claims.json"), JSON.stringify([...claimed.entries()], null, 1));
  fs.writeFileSync(path.join(outDir, "logs_index.json"), JSON.stringify(logs.map((l) => ({ attempt: l.attempt, label: l.label, bytes: l.hex.length / 2 })), null, 1));
}

function relayLogEntries(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function recomputeHash(blobHex) {
  const b = Buffer.from(blobHex, "hex");
  const signing = Buffer.concat([Buffer.from("53545800", "hex"), b.subarray(0, 72), b.subarray(138, 182)]);
  return crypto.createHash("sha256").update(signing).digest("hex");
}

await main();
