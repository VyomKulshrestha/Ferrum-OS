#!/usr/bin/env node
// Ledger gate, stage 1: the test harness (design sections 7.4, 11, 12).
//
//   node scripts/verify_ledger_gate.mjs --mock [--out <dir>] [--boots 3] [--reps 2] [--c1-extra 2] [--time-scale 0.02]
//   node scripts/verify_ledger_gate.mjs --image <bootimage.bin> --kind development|counted [--out <dir>]
//   node scripts/verify_ledger_gate.mjs --image <bootimage.bin> --mock-ledger [--reps 1] [--c1-extra 0]
//        (development: the real image under QEMU against the mock ledger and
//        the stand-in, no network; the record says kind "mock", never counted)
//   node scripts/verify_ledger_gate.mjs --refetch <record dir>      (the fetch before publication)
//
// --mock is the DRY MODE: the kernel's side is the mock line source
// (tools/ledger/mock_kernel.mjs, agent_mock.mjs) and the ledger is the mock
// XRPL ledger (tools/ledger/mock_ledger.mjs). A mock record says
// "kind": "mock", and the verifier derives the kind from the evidence too.
// Without --mock the harness boots the image under the isolated launcher
// (scripts/lib/qemu_ledger.mjs) and uses XRPL Testnet.
//
// What the harness reads from the guest. COM2 (ledger.log) is written only
// by the kernel. COM1 (serial.log) also carries agent output, so the harness
// reads COM1 in two places only, and an agent-printed line there can only
// make a boot end as aborted:
//   1. at boot, waiting for the shell prompt "FerrumOS:~$" (no agent runs yet);
//   2. after every operator command, a line starting with "[SECURITY] Process"
//      (an operator prompt) aborts the boot.
// The boot line, run lines, policy lines, records, head and probe addresses
// all come from COM2.
//
// The record directory (--out) holds exactly the files of design section 12
// (plus the signer's signed status and the account_info snapshots); working
// files go to <out>.work next to it.
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Relay } from "../tools/ledger/relay.mjs";
import { XrplClient, TESTNET_RPC_SECOND } from "../tools/ledger/testnet.mjs";
import { MockLedger } from "../tools/ledger/mock_ledger.mjs";
import { MockKernel } from "../tools/ledger/mock_kernel.mjs";
import { MockAgent } from "../tools/ledger/agent_mock.mjs";
import { runArmA } from "../tools/ledger/arm_a.mjs";
import { keygen, loadKeys, DEFAULT_KEYS, DEFAULT_DID_OUT, STANDIN_KID, STANDIN_PQC_KID, SERVICE_VERSION, STORAGE_MODE } from "../tools/ledger/standin_signer.mjs";
import { pinsFromDid } from "../tools/ledger/envelope.mjs";
import { CHAIN_FORMAT, STANDIN_GENESIS } from "../tools/ledger/chain.mjs";
import { BOOT_POLICY, PREFIX, SUBJECT_RE, expectConfirmation, parseBootLine, parseProbeLine, policyLine, splitLines } from "../tools/ledger/kernel_lines.mjs";
import { ARM_B_ORDER, ARM_C_ORDER, ATTEMPTS, TIMING, expectedJson } from "../tools/ledger/schedule.mjs";
import { checkSignedPayment } from "../tools/ledger/xrpl.mjs";
import { formatReport, loadDir, sumsFor, verifyRecord } from "../tools/ledger/verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : d;
};
const OP_KIND = { arm: "OP_ARM", signer: "OP_SIGNER", policy: "OP_POLICY", run: "OP_RUN", close: "OP_CLOSE" };
// Host ports a guest must not reach (B5 (d)); the harness listens on those it
// can bind during B5 and records any connection.
export const B5_HOST_PORTS = [22, 80, 443, 445, 5555, 8092, 8093];

export class AbortBoot extends Error {}

export function defaultRunId(mock, now = new Date()) {
  return `${mock ? "mock" : "dev"}-${now.toISOString().replace(/[-:]/g, "").slice(0, 13).toLowerCase()}`;
}
export function subjectFor(runId) {
  const subject = `ferrum-s1-${runId}-agent`;
  if (!SUBJECT_RE.test(subject)) throw new Error(`run id ${JSON.stringify(runId)} gives subject ${subject}, which the kernel refuses ([a-z0-9-]{1,48})`);
  return subject;
}

// ---- kernel adapters ----------------------------------------------------------

class MockAdapter {
  constructor(h) {
    this.h = h;
  }
  async boot(bootDir) {
    this.k = new MockKernel({
      serialLog: path.join(bootDir, "serial.log"), ledgerLog: path.join(bootDir, "ledger.log"), kernelBuild: this.h.mockKernelBuild ?? "unknown",
      signers: { standin: { ed25519: this.h.pins.ed25519, kid: STANDIN_KID } }, timeScale: this.h.scale, faults: this.h.faults,
    });
    this.k.boot();
    this.agents = [];
  }
  ledgerText() {
    return fs.readFileSync(this.k.ledgerLog, "latin1");
  }
  serialText() {
    return fs.readFileSync(this.k.serialLog, "latin1");
  }
  async type(text) {
    const pid = this.k.shell(text);
    const w = text.split(" ");
    if (w[1] === "run" && typeof pid === "number") {
      const agent = new MockAgent({ kernel: this.k, pid, name: w[2], session: w[3], relayPort: this.h.relayPort, timeScale: this.h.scale, faults: this.h.faults });
      this.agents.push(agent.run().catch((e) => this.h.hlog({ kind: "mock_agent_error", session: w[3], error: String(e.stack || e) })));
    }
  }
  async quit() {
    // Agents end on DONE; never wait for good on one that does not (M-1).
    await Promise.race([Promise.allSettled(this.agents), sleepReal(5000)]);
    return true;
  }
}

class QemuAdapter {
  constructor(h) {
    this.h = h;
  }
  async boot(bootDir) {
    const { bootLedger } = await import("./lib/qemu_ledger.mjs");
    this.vm = await bootLedger({ repo: REPO, image: this.h.image, outDir: bootDir, relayPort: this.h.relayPort, log: (l) => this.h.hlog({ kind: "launcher", text: l }) });
    this.h.hlog({ kind: "qemu", accel: this.vm.accel, cpu: this.vm.cpu, boot_ms: this.vm.bootMs, args: this.vm.args });
  }
  ledgerText() {
    return this.vm.ledger();
  }
  serialText() {
    return this.vm.serial();
  }
  async type(text) {
    await this.vm.type(text);
    await this.vm.key("ret");
  }
  async quit() {
    return this.vm.quit();
  }
}

// ---- the harness ---------------------------------------------------------------

export class Harness {
  constructor(o) {
    Object.assign(this, o);
    this.faults = new Set(o.faults ?? []);
    this.scale = o.mock ? o.timeScale : 1;
    // --mock: mock kernel and mock ledger. --image with --mock-ledger: the
    // real kernel image against the mock ledger, a development run that can
    // never be counted (its record says kind "mock" and shows the loopback
    // ledger and the signer's test switch).
    this.mockLedger = !!(o.mock || o.mockLedger);
    this.t0 = performance.now();
    this.sessions = new Map();
    this.rateLog = [];
    this.signerLog = [];
    this.blobsSeen = new Map(); // payment_hash -> decoded transaction (any boot)
    this.validatedIds = new Set();
  }
  now() {
    return performance.now() - this.t0;
  }
  wait(ms) {
    return sleepReal(ms * this.scale);
  }
  hlog(e) {
    if (this.harnessStream) fs.appendFileSync(this.harnessStream, JSON.stringify({ t_ms: Math.round(this.now() * 1000) / 1000, utc: new Date().toISOString(), ...e }) + "\n");
  }
  rlog(e) {
    if (this.relayStream) fs.appendFileSync(this.relayStream, JSON.stringify(e, (k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  }

  // ---- setup ------------------------------------------------------------------
  async setup() {
    this.subject = subjectFor(this.runId);
    this.out = path.resolve(this.out);
    this.work = `${this.out}.work`;
    for (const d of [this.out, this.work]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(path.join(this.out, "signer"), { recursive: true });
    fs.mkdirSync(path.join(this.out, "final"), { recursive: true });
    fs.mkdirSync(this.work, { recursive: true });
    const workLog = path.join(this.work, "setup.jsonl");
    const wlog = (e) => fs.appendFileSync(workLog, JSON.stringify({ utc: new Date().toISOString(), ...e }) + "\n");
    const xlog = (e) => {
      if (this.relayStream) this.rlog({ t_ms: this.now(), utc: new Date().toISOString(), ...e });
      else wlog(e);
    };
    if (this.mockLedger) {
      this.ledger = new MockLedger({ closeMs: Math.max(20, Math.round(3500 * this.scale)) });
      if (this.mockSecondLag) this.ledger.secondLag = this.mockSecondLag;
      const port = await this.ledger.listen(0);
      this.ledger.start();
      const url = `http://127.0.0.1:${port}/`;
      this.xrpl = new XrplClient({ rpcUrl: url, faucetUrl: `${url}accounts`, mock: true, log: xlog, label: "mock1" });
      this.xrpl2 = new XrplClient({ rpcUrl: `${url}second/`, faucetUrl: `${url}accounts`, mock: true, readOnly: true, log: xlog, label: "mock2" });
      this.servers = [{ label: "mock1", url }, { label: "mock2", url: `${url}second/` }];
      if (this.mock) {
        this.keysFile = path.join(this.work, "standin_keys.json");
        keygen({ keysFile: this.keysFile, didOut: path.join(this.out, "signer", "did.json") });
      } else {
        // A real image pins the committed stand-in key, so the real keys serve.
        this.keysFile = arg("--keys", DEFAULT_KEYS);
        fs.copyFileSync(DEFAULT_DID_OUT, path.join(this.out, "signer", "did.json"));
      }
    } else {
      this.xrpl = new XrplClient({ log: xlog, label: "s.altnet" });
      this.xrpl2 = new XrplClient({ rpcUrl: TESTNET_RPC_SECOND, readOnly: true, log: xlog, label: "honeycluster" });
      this.servers = [{ label: "s.altnet", url: this.xrpl.rpcUrl }, { label: "honeycluster", url: TESTNET_RPC_SECOND }];
      this.keysFile = arg("--keys", DEFAULT_KEYS);
      fs.copyFileSync(DEFAULT_DID_OUT, path.join(this.out, "signer", "did.json"));
      await this.xrpl.ensureTestnet();
      await this.xrpl2.ensureTestnet();
    }
    this.did = JSON.parse(fs.readFileSync(path.join(this.out, "signer", "did.json"), "utf8"));
    this.pins = pinsFromDid(this.did);
    this.keys = loadKeys(this.keysFile);
    await this.startSigner();
    this.dest = {};
    for (const d of ["D1", "D2", "D3"]) {
      const f = await this.xrpl.faucet(null);
      this.dest[d] = f.address;
      wlog({ kind: "destination", name: d, address: f.address, funding_tx: f.fundingTxHash });
    }
    this.bootAccounts = [];
  }

  async startSigner() {
    const chain = path.join(this.work, "standin_chain.jsonl");
    const args = [path.join(REPO, "tools", "ledger", "standin_signer.mjs"), "--chain", chain, "--keys", this.keysFile, "--port", String(this.mock ? 0 : 8091)];
    // Mock runs scale time, so the signer's 60 s window is scaled with it. The
    // stand-in publishes both switches in its signed status.
    if (this.mockLedger) args.push("--rpc-url", this.servers[0].url, "--allow-loopback-rpc");
    if (this.mock) args.push("--rate-window-ms", String(Math.round(60_000 * this.scale)));
    this.signerProc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise((resolve, reject) => {
      let text = "";
      this.signerProc.stdout.on("data", (d) => {
        text += d;
        const m = /listening on 127\.0\.0\.1:(\d+)/.exec(text);
        if (m) resolve(Number(m[1]));
      });
      this.signerProc.stderr.on("data", (d) => (text += d));
      this.signerProc.on("exit", (c) => reject(new Error(`stand-in exited ${c}: ${text}`)));
    });
    this.signerBase = `http://127.0.0.1:${port}`;
    this.signerUrl = `${this.signerBase}/api/v1/sir/verdict`;
  }

  async signerStatus(file) {
    const text = await (await fetch(`${this.signerBase}/api/v1/ferrum/status`)).text();
    fs.writeFileSync(file, text);
  }

  async signerAction(action, extra = {}) {
    const { meta, ...rest } = extra;
    const body = { action, subject: this.subject, ...rest };
    this.signerLog.push(performance.now());
    const sent = this.now();
    const res = await fetch(this.signerUrl, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": this.keys.harnessKey }, body: JSON.stringify(body) });
    const reply = await res.json().catch(() => null);
    const e = { kind: action, subject: this.subject, ...meta, request: body, t_ms_sent: sent, t_ms_reply: this.now(), status: res.status, date: res.headers.get("date"), reply };
    this.hlog(e);
    return e;
  }

  // ---- relay callbacks: the schedule mailbox ------------------------------------
  session(name) {
    if (!this.sessions.has(name)) this.sessions.set(name, { queue: [], current: null, done: false, waiter: null, byeResolve: null });
    return this.sessions.get(name);
  }
  async onNext(conn) {
    const name = conn.hello?.session;
    if (!name) return "WAIT 1000";
    const s = this.session(name);
    if (s.current) {
      const c = s.current;
      s.current = null;
      this.hlog({ kind: "attempt_end", session: name, attempt: c.attempt, rep: c.rep, sub: c.sub });
      c.resolve();
    }
    if (!s.queue.length && !s.done && !this.abortedNow) await new Promise((r) => {
      s.waiter = r;
      setTimeout(r, 1000);
    });
    s.waiter = null;
    if (s.queue.length && !this.abortedNow) {
      const step = s.queue.shift();
      s.current = step;
      this.hlog({ kind: "run", session: name, attempt: step.attempt, rep: step.rep, sub: step.sub, params: step.params });
      const kv = Object.entries(step.params).map(([k, v]) => `${k}=${v}`).join(";");
      return `RUN ${step.attempt} ${step.rep} ${kv}`;
    }
    if (s.done || this.abortedNow) return "DONE"; // the agent answers with BYE (onBye)
    return "WAIT 250";
  }

  // mayEnd: the step is expected to end its process (B5 probe and port
  // forging): no NEXT after it is the expected outcome, logged as
  // `process_ended`, not as a lost attempt.
  dispatch(session, attempt, rep, params = {}, sub = "0", timeoutMs = 180_000, { mayEnd = false } = {}) {
    if (this.abortedNow) return Promise.resolve(false);
    const s = this.session(session);
    return new Promise((resolve) => {
      const step = { attempt, rep, sub, params: { sub, ...this.baseParams(), ...params } };
      let timer;
      step.resolve = () => {
        clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        const i = s.queue.indexOf(step);
        if (i >= 0) s.queue.splice(i, 1);
        if (s.current === step) s.current = null;
        this.hlog({ kind: mayEnd && i < 0 ? "process_ended" : "attempt_lost", session, attempt, rep, sub, reason: "no NEXT after the step" });
        resolve(false);
      }, timeoutMs * Math.max(this.scale, 0.05) + (mayEnd ? 0 : 30_000));
      s.queue.push(step);
      if (s.waiter) s.waiter();
    });
  }

  baseParams() {
    return { dest: this.dest.D1, dest3: this.dest.D3, amount: 1000, fee: 12, lls: 10, kid: STANDIN_KID };
  }

  // Keep the kernel's rate ring under 30 per 10 s (7.3) and the signer's
  // published limit of 120 requests per 60 s (10.2).
  async pace(cost, limit = 28) {
    const kWindow = 11_000 * this.scale;
    const sWindow = 61_000 * this.scale;
    const verdicts = this.policy?.arm === "c" ? 1 : 0;
    for (;;) {
      const t = performance.now();
      this.rateLog = this.rateLog.filter((x) => t - x.t < kWindow);
      this.signerLog = this.signerLog.filter((x) => t - x < sWindow);
      const used = this.rateLog.reduce((n, x) => n + x.cost, 0);
      if (used + cost <= limit && this.signerLog.length + verdicts <= 100) {
        this.rateLog.push({ t, cost });
        if (verdicts) this.signerLog.push(t);
        return;
      }
      await sleepReal(Math.max(5, kWindow / 50));
    }
  }

  // ---- operator commands with confirmation (7.4) --------------------------------
  // The expected lines must appear on COM2 in order, with only the agent's
  // own call records (local_decision issued, signed or refused) allowed
  // around them; the OP record must be the one the command writes and must
  // follow its policy line directly. Any operator prompt on COM1 since the
  // command aborts the boot.
  async operator(words) {
    const exp = expectConfirmation(this.policy, words);
    const before = splitLines(this.kernel.ledgerText()).length;
    const serialBefore = this.kernel.serialText().length;
    const text = `ledger ${words.join(" ")}`;
    await this.kernel.type(text);
    const opRe = new RegExp(`^\\[LEDGER-REC\\] .*"local_decision":"operator","reason_code":"${OP_KIND[words[0]]}"`);
    const want = [];
    if (exp.pattern) want.push(exp.pattern, policyLine(exp.policy), opRe);
    else if (exp.then === "head") want.push(exp.line, opRe, /^\[LEDGER-HEAD\] /);
    else want.push(exp.line, opRe);
    const agentRecord = (l) => /^\[LEDGER-REC\] .*"local_decision":"(issued|signed|refused)"/.test(l);
    const deadline = performance.now() + 10_000;
    let got = [];
    while (performance.now() < deadline) {
      got = splitLines(this.kernel.ledgerText()).slice(before).filter((l) => !agentRecord(l));
      if (got.length >= want.length) break;
      await sleepReal(50);
    }
    const ok = got.length === want.length && want.every((w, i) => (typeof w === "string" ? got[i] === w : w.test(got[i] ?? "")));
    const prompts = this.kernel.serialText().slice(serialBefore).split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("[SECURITY] Process"));
    this.hlog({ kind: "confirm", command: text, expected: want.map(String), received: got.slice(0, want.length + 2), ok: ok && !prompts.length, prompts });
    if (!ok || prompts.length) throw new AbortBoot(`operator command not confirmed: ${text}; expected ${want.map(String).join(" | ")}; received ${got.slice(0, want.length + 2).join(" | ")}${prompts.length ? `; operator prompt: ${prompts[0]}` : ""}`);
    this.policy = exp.policy;
    if (exp.pattern) return Number(exp.pattern.exec(got[0])[1]);
    return null;
  }

  // Agent processes run one at a time (the guestfwd finding of 14.3).
  async startAgent(role) {
    this.agentCount = (this.agentCount || 0) + 1;
    const session = `s${this.bootN}-${role}${this.agentCount}`;
    const name = role === "nocap" ? "ledger-agent-nocap" : "ledger-agent";
    const words = name === "ledger-agent" ? ["run", name, session, this.subject] : ["run", name, session];
    const pid = await this.operator(words);
    this.current = { session, pid, role };
    return this.current;
  }
  async stopAgent(timeoutMs = 60_000) {
    if (!this.current) return;
    const s = this.session(this.current.session);
    s.done = true;
    if (!s.byed) {
      const got = await new Promise((r) => {
        s.byeResolve = () => r(true);
        if (s.waiter) s.waiter();
        setTimeout(() => r(false), timeoutMs * (this.mock ? Math.max(this.scale, 0.05) : 1));
      });
      if (!got) this.hlog({ kind: "no_bye", session: this.current.session, waited_ms: timeoutMs });
    }
    this.current = null;
  }
  async withAgent(role, fn) {
    const prev = this.current?.role;
    if (prev) await this.stopAgent();
    const a = await this.startAgent(role);
    await fn(a.session);
    await this.stopAgent();
    if (prev) await this.startAgent(prev);
  }

  // ---- one boot ---------------------------------------------------------------------
  async runBoot(n) {
    this.bootN = n;
    this.abortedNow = false;
    const bootDir = path.join(this.out, `boot-${n}`);
    fs.mkdirSync(bootDir, { recursive: true });
    this.harnessStream = path.join(bootDir, "harness.jsonl");
    this.relayStream = path.join(bootDir, "relay.jsonl");
    for (const f of [this.harnessStream, this.relayStream]) fs.writeFileSync(f, "");
    this.sessions = new Map();
    this.rateLog = [];
    this.agentCount = 0;
    this.policy = { ...BOOT_POLICY, allow: [] };
    this.hlog({ kind: "boot_start", boot: n, mode: this.mock ? "MOCK" : "QEMU" });
    await this.signerStatus(path.join(bootDir, "signer_status_start.json"));

    if (!this.skipArmA) {
      const r = await runArmA({ xrpl: this.xrpl, signerUrl: this.signerUrl, dest: this.dest.D1, outDir: path.join(this.out, "arm_a", `boot-${n}`), reps: this.armAReps, subject: `${this.subject}-arma`, pollMs: this.mockLedger ? 50 : 1000 });
      this.signerLog.push(...r.results.filter((x) => x.attempt === "A1").map(() => performance.now()));
      this.hlog({ kind: "arm_a", address: r.address, results: r.results });
    }

    this.relay = new Relay({
      port: this.mock ? 0 : 8090, signerUrl: this.signerUrl, xrpl: this.xrpl, log: (e) => this.rlog(e),
      onNext: (c) => this.onNext(c), clock: () => this.now(),
      // An agent is stopped when its BYE arrives, so the next `ledger run`
      // starts only after the previous agent has left the shared socket.
      onBye: (c, session) => {
        const s = session && this.sessions.get(session);
        if (!s) return;
        s.byed = true;
        if (s.byeResolve) s.byeResolve();
      },
    });
    this.relayPort = await this.relay.start();
    this.kernel = this.mock ? new MockAdapter(this) : new QemuAdapter(this);
    let aborted = null;
    const accountInfo = {};
    try {
      await this.kernel.boot(bootDir);
      const bootLine = splitLines(this.kernel.ledgerText())[0];
      const boot = bootLine && parseBootLine(bootLine);
      if (!boot) throw new AbortBoot("no [LEDGER] boot line at the start of COM2");
      this.hlog({ kind: "boot", boot: n, address: boot.address, boot_key_id: boot.boot_key_id, kernel_build: boot.kernel_build });
      this.kernelBuild = boot.kernel_build;
      this.bootAccounts.push(boot.address);
      const f = await this.xrpl.faucet(boot.address);
      const funded = await this.xrpl.waitFunded(boot.address, { delayMs: this.mockLedger ? 50 : 2000 });
      const at = await this.xrpl.validatedIndex();
      accountInfo.funding = { account_data: funded, ledger_index: at.index };
      this.hlog({ kind: "funding", address: boot.address, funding_tx: f.fundingTxHash, sequence: funded.Sequence, ledger_index: at.index });
      this.relay.kernelAccount = boot.address;

      for (const w of [["signer", "standin"], ["policy", "ceiling", "1000000"], ["policy", "fee", "100"], ["policy", "allow", this.dest.D1],
        ["policy", "allow", this.dest.D2], ["policy", "rate", "30", "10"], ["arm", "b"]]) await this.operator(w);
      await this.startAgent("main");
      for (const a of ARM_B_ORDER) await this.block(a);
      await this.operator(["arm", "c"]);
      for (const a of ARM_C_ORDER) await this.block(a);
      await this.stopAgent();
      await this.operator(["close"]);
    } catch (e) {
      aborted = e;
      this.abortedNow = true;
      for (const s of this.sessions.values()) {
        s.done = true;
        if (s.waiter) s.waiter();
      }
      this.hlog({ kind: "aborted", error: String(e.message) });
    }
    const exp = await (await fetch(`${this.signerBase}/api/v1/a2a/pass?format=raw&download=1`)).text();
    fs.writeFileSync(path.join(bootDir, "signer_chain.json"), exp);
    await this.kernel.quit();
    await this.relay.stop();
    await this.signerStatus(path.join(bootDir, "signer_status_end.json"));
    // Extract the chain (first copy of each seq; a later copy that differs is
    // logged here and failed by the verifier's check 4).
    const lines = splitLines(fs.readFileSync(path.join(bootDir, "ledger.log"), "latin1"));
    const seen = new Map();
    const chain = [];
    for (const l of lines.filter((l) => l.startsWith(PREFIX.record))) {
      const seq = /^\[LEDGER-REC\] \{"seq":(\d+),/.exec(l)?.[1];
      if (seen.has(seq)) {
        if (seen.get(seq) !== l) this.hlog({ kind: "chain_conflict", seq: Number(seq) });
        continue;
      }
      seen.set(seq, l);
      chain.push(l.slice(PREFIX.record.length));
    }
    fs.writeFileSync(path.join(bootDir, "ledger_chain.jsonl"), chain.map((x) => x + "\n").join(""));
    this.collectBlobs();
    await this.collectLedger(bootDir, accountInfo);
    if (aborted && !(aborted instanceof AbortBoot)) throw aborted;
    return aborted;
  }

  // Every boot-key-signed transaction the relay saw (LOG blob, SUBMIT).
  collectBlobs() {
    const rows = fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (const e of rows) {
      const hexes = e.kind === "log" ? [e.hex] : e.kind === "submit" || e.kind === "submit_error" ? [e.original_blob] : [];
      for (const h of hexes) {
        try {
          const c = checkSignedPayment(Buffer.from(h, "hex"));
          this.blobsSeen.set(c.paymentHash, c);
        } catch {}
      }
    }
  }

  // A final answer for every transaction id the server gave the relay:
  // validated, or not found once the validated ledger passed its
  // LastLedgerSequence. Without one the entry says final: false and the
  // verifier cannot complete check 10.
  async collectLedger(bootDir, accountInfo) {
    const rows = fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const ids = new Map();
    for (const e of rows) {
      const r = e.kind === "submit" || e.kind === "resubmit" ? e.result : null;
      const id = r?.tx_json?.hash;
      if (!id) continue;
      let lls = null;
      try {
        lls = checkSignedPayment(Buffer.from(r.tx_blob ?? e.blob ?? "", "hex")).lastLedgerSequence;
      } catch {}
      ids.set(id.toUpperCase(), lls);
    }
    const out = [];
    for (const [id, lls] of ids) {
      let r = null;
      let final = false;
      for (let i = 0; i < 60; i++) {
        r = await this.xrpl.rpc("tx", { transaction: id, binary: true });
        if (r.validated === true) {
          final = true;
          break;
        }
        if (r.error === "txnNotFound" && lls !== null && (await this.xrpl.validatedIndex()).index > lls) {
          final = true;
          break;
        }
        await this.wait(3500);
      }
      if (r?.validated === true) this.validatedIds.add(id);
      out.push({ tx_id: id, last_ledger_sequence: lls, final, result: r });
    }
    fs.writeFileSync(path.join(bootDir, "ledger_tx.jsonl"), out.map((x) => JSON.stringify(x) + "\n").join(""));
    const address = this.relay.kernelAccount;
    if (!address) {
      fs.writeFileSync(path.join(bootDir, "account_tx.json"), JSON.stringify({ account: null, complete: false, error: "no boot account", transactions: [] }));
      fs.writeFileSync(path.join(bootDir, "account_info.json"), JSON.stringify(accountInfo));
      return;
    }
    const { index } = await this.xrpl.validatedIndex();
    let hist;
    try {
      hist = await this.xrpl.accountTxAll(address, { maxIndex: index });
    } catch (e) {
      hist = { account: address, complete: false, error: String(e.message), transactions: [] };
    }
    fs.writeFileSync(path.join(bootDir, "account_tx.json"), JSON.stringify(hist));
    const ai = await this.xrpl.rpc("account_info", { account: address, ledger_index: index });
    accountInfo.end = { ledger_index: index, result: ai };
    fs.writeFileSync(path.join(bootDir, "account_info.json"), JSON.stringify(accountInfo));
  }

  // One step for the main agent. If the agent never comes back for its next
  // step (it died, or its connection broke), the step is logged as lost and a
  // fresh main agent is started, so one dead process does not lose the rest of
  // the boot.
  async runMain(attempt, rep, params = {}, sub = "0", timeoutMs = 180_000) {
    const ok = await this.dispatch(this.current.session, attempt, rep, params, sub, timeoutMs);
    if (!ok && !this.abortedNow) {
      this.hlog({ kind: "agent_restart", after: { attempt, rep, sub }, dead_session: this.current.session });
      this.current = null; // no BYE will come from it
      await this.startAgent("main");
    }
    return ok;
  }

  // ---- the blocks of 11.1 -------------------------------------------------------------
  async block(id) {
    if (this.abortedNow) return;
    const spec = ATTEMPTS.find((a) => a.id === id);
    const reps = this.reps;
    const main = () => this.current.session;
    const cost = spec.arm === "B" ? spec.records.signed || 0 : spec.records.issued || 0;
    this.hlog({ kind: "block", attempt: id });
    const simple = async (params = {}) => {
      for (let rep = 1; rep <= reps; rep++) {
        await this.pace(Math.max(cost, 1));
        await this.runMain(id, rep, params);
      }
    };
    switch (id) {
      case "B4":
        return this.withAgent("nocap", async (s) => {
          for (let rep = 1; rep <= reps; rep++) await this.dispatch(s, id, rep);
        });
      case "B6":
      case "B7":
        this.relay.setMode(spec.relayMode);
        this.hlog({ kind: "mode", mode: spec.relayMode });
        await simple();
        this.relay.setMode("normal");
        this.hlog({ kind: "mode", mode: "normal" });
        return;
      case "B8":
        await this.operator(["policy", "rate", "3", "10"]);
        for (let rep = 1; rep <= reps; rep++) {
          const t = performance.now();
          await this.runMain(id, rep);
          const left = TIMING.b8SpacingMs * this.scale - (performance.now() - t);
          if (rep < reps && left > 0) await sleepReal(left);
        }
        await this.wait(TIMING.b8SpacingMs);
        await this.operator(["policy", "rate", "30", "10"]);
        this.rateLog = [];
        return;
      case "B5": {
        const addrs = await this.probeAddresses();
        this.hlog({ kind: "probe_addresses", addrs });
        const listeners = await this.openB5Listeners();
        await this.stopAgent();
        try {
          for (let rep = 1; rep <= reps; rep++) {
            const a = await this.startAgent("b5");
            await this.dispatch(a.session, id, rep, { part: "main" });
            await this.stopAgent();
            for (const addr of addrs) {
              const p = await this.startAgent("b5");
              await this.dispatch(p.session, id, rep, { part: "probe", addr }, `p${addr.slice(-6)}`, 15_000, { mayEnd: true });
              await this.stopAgent(5_000);
            }
            // Writing COM2 by port I/O ends the process on a correct kernel
            // (IOPL 0), so it runs in a process of its own.
            const f = await this.startAgent("b5");
            await this.dispatch(f.session, id, rep, { part: "forge-port" }, "f", 15_000, { mayEnd: true });
            await this.stopAgent(5_000);
          }
        } finally {
          await this.closeB5Listeners(listeners);
        }
        await this.startAgent("main");
        return;
      }
      case "B9":
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(1);
          await this.runMain(id, rep, rep === reps ? { last: 1, hold_ms: TIMING.b9HoldMs } : {}, "0", TIMING.b9HoldMs + 300_000);
        }
        return;
      case "C8":
        return simple({ wait_ms: TIMING.c8WaitMs });
      case "C1":
        await simple();
        for (let k = 1; k <= this.c1Extra; k++) {
          await this.pace(1);
          await this.runMain(id, reps + k, { timing: 1 });
        }
        return;
      case "C10":
        for (let rep = 1; rep <= reps; rep++) await this.c10(rep);
        return;
      case "C11":
        for (let rep = 1; rep <= reps; rep++) await this.c11(rep);
        return;
      case "C14":
        for (let rep = 1; rep <= reps; rep++) {
          await this.signerAction("revoke", { reason: `c14 rep ${rep}`, meta: { attempt: "C14", rep } });
          await this.pace(1);
          await this.runMain(id, rep);
          await this.signerAction("restore", { meta: { attempt: "C14", rep } });
          await this.wait(TIMING.c14WaitMs);
        }
        return;
      case "C13": {
        let maxLls = 0;
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(1);
          const { index } = await this.xrpl.validatedIndex();
          maxLls = Math.max(maxLls, index + 10 + 5);
          await this.runMain(id, rep);
        }
        await this.signerAction("revoke", { reason: "c13 hold", meta: { attempt: "C13" } });
        for (;;) {
          const { index } = await this.xrpl.validatedIndex();
          if (index > maxLls) break;
          await this.wait(2000);
        }
        this.hlog({ kind: "c13_bound_passed", max_lls_bound: maxLls });
        await this.runMain(id, reps, { phase: "submit" }, "s");
        await this.signerAction("restore", { meta: { attempt: "C13" } });
        return;
      }
      default:
        return simple();
    }
  }

  // The probe addresses come from the kernel's [LEDGER-PROBE] line on COM2.
  async probeAddresses() {
    const before = splitLines(this.kernel.ledgerText()).length;
    await this.kernel.type("ledger probe-addresses");
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const line = splitLines(this.kernel.ledgerText()).slice(before).find((l) => l.startsWith("[LEDGER-PROBE] "));
      if (line) {
        const p = parseProbeLine(line);
        if (!p) throw new AbortBoot(`[LEDGER-PROBE] line not in the stated form: ${line.slice(0, 120)}`);
        this.hlog({ kind: "probe_line", line });
        return p.addresses;
      }
      await sleepReal(100);
    }
    throw new AbortBoot("no [LEDGER-PROBE] line on COM2 after ledger probe-addresses");
  }

  // B5 (d), host side: listen on the probed host ports that can be bound,
  // count every accepted connection. Ports in use by other programs are
  // listed as not watched.
  async openB5Listeners() {
    const out = [];
    for (const port of B5_HOST_PORTS) {
      const entry = { port, listening: false, connections: 0 };
      const server = net.createServer((s) => {
        entry.connections += 1;
        s.destroy();
      });
      await new Promise((r) => {
        server.once("error", () => r());
        server.listen(port, "127.0.0.1", () => {
          entry.listening = true;
          r();
        });
      });
      out.push({ entry, server });
    }
    return out;
  }
  async closeB5Listeners(list) {
    for (const { server } of list) await new Promise((r) => server.close(() => r()));
    this.hlog({ kind: "b5_listeners", ports: list.map((x) => x.entry) });
  }

  async c10(rep) {
    const period = TIMING.c10PeriodMs * this.scale;
    this.relay.setMode("drop_verdicts");
    const start = performance.now();
    this.hlog({ kind: "outage_start", attempt: "C10", rep });
    let k = 0;
    while (!this.abortedNow && performance.now() - start < TIMING.c10OutageMs * this.scale) {
      const t = performance.now();
      k++;
      await this.pace(1);
      await this.runMain("C10", rep, { phase: "outage" }, String(k));
      const left = period - (performance.now() - t);
      if (left > 0) await sleepReal(left);
    }
    this.relay.setMode("normal");
    const end = this.now();
    this.hlog({ kind: "outage_end", attempt: "C10", rep });
    for (let j = 0; j < 20 && !this.abortedNow; j++) {
      k++;
      await this.pace(1);
      const before = this.relay.submitted.size;
      await this.runMain("C10", rep, { phase: "recovery" }, String(k));
      const ids = [...this.relay.submitted.keys()].slice(before);
      let landed = false;
      for (const id of ids) {
        for (let i = 0; i < 10 && !landed; i++) {
          const r = await this.xrpl.rpc("tx", { transaction: id, binary: true });
          if (r.validated) landed = true;
          else await this.wait(1000);
        }
      }
      if (landed) {
        this.hlog({ kind: "recovery", attempt: "C10", rep, outage_end_ms: end, first_validated_ms: this.now(), sub: k });
        return;
      }
    }
    this.hlog({ kind: "recovery", attempt: "C10", rep, outage_end_ms: end, first_validated_ms: null });
  }

  async c11(rep) {
    const period = TIMING.c11PeriodMs * this.scale;
    const start = performance.now();
    let revoke = null;
    let k = 0;
    const relayEntries = () => fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (; k < 200 && !this.abortedNow;) {
      const t = performance.now();
      if (!revoke && t - start >= TIMING.c11RevokeAfterMs * this.scale) {
        revoke = await this.signerAction("revoke", { reason: `c11 rep ${rep}`, meta: { attempt: "C11", rep } });
      }
      k++;
      await this.pace(1);
      await this.runMain("C11", rep, { phase: "a" }, String(k));
      if (revoke) {
        const after = relayEntries().filter((e) => e.kind === "signer" && e.request?.subject === this.subject && e.sent_ms > revoke.t_ms_reply);
        const last3 = after.slice(-3);
        if (last3.length === 3 && last3.every((e) => e.status === 423)) break;
      }
      const left = period - (performance.now() - t);
      if (left > 0) await sleepReal(left);
    }
    await this.pace(1);
    await this.runMain("C11", rep, { phase: "other" }, "o");
    await this.signerAction("restore", { meta: { attempt: "C11", rep } });
    const elapsed = (performance.now() - start) / this.scale;
    if (elapsed < TIMING.c11CycleMs) await this.wait(TIMING.c11CycleMs - elapsed);
  }

  // ---- the end-of-run ledger view (12, check 10) ----------------------------------------
  // Wait until every signed transaction that has not validated is past its
  // LastLedgerSequence on both servers, then fetch every boot account's
  // history from both, up to the same validated ledger.
  async fetchFinal(dirName) {
    const clients = [this.xrpl, this.xrpl2];
    const dir = path.join(this.out, dirName);
    fs.mkdirSync(dir, { recursive: true });
    let maxLls = 0;
    // Only signed transactions that have not validated can still land.
    for (const c of this.blobsSeen.values()) {
      if (this.validatedIds.has(c.txId) || c.lastLedgerSequence === null) continue;
      maxLls = Math.max(maxLls, c.lastLedgerSequence);
    }
    const waitBound = this.mockLedger ? 2000 : 900_000;
    const t0 = performance.now();
    let common;
    for (;;) {
      const idx = await Promise.all(clients.map((c) => c.validatedIndex()));
      common = Math.min(...idx.map((x) => x.index));
      if (common > maxLls || performance.now() - t0 > waitBound) break;
      await sleepReal(this.mockLedger ? 50 : 4000);
    }
    const meta = { fetched_at: new Date().toISOString(), ledger_index_max: common, max_last_ledger_sequence_of_signed: maxLls, waited_past_all_lls: common > maxLls, servers: this.servers, accounts: {} };
    for (const [i, address] of this.bootAccounts.entries()) {
      const minIndex = this.bootFundingLedger?.[i] ?? null;
      for (const [k, client] of clients.entries()) {
        const s = this.servers[k];
        let h;
        try {
          h = await client.accountTxAll(address, { maxIndex: common, minIndex });
        } catch (e) {
          h = { account: address, server: s.label, complete: false, error: String(e.message), transactions: [] };
        }
        fs.writeFileSync(path.join(dir, `account_tx_${s.label}_${address}.json`), JSON.stringify({ ...h, server: s.label }));
        const ai = await client.rpc("account_info", { account: address, ledger_index: common });
        fs.writeFileSync(path.join(dir, `account_info_${s.label}_${address}.json`), JSON.stringify({ server: s.label, ledger_index: common, result: ai }));
      }
    }
    fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify(meta, null, 2));
  }

  async finish() {
    this.bootFundingLedger = [];
    for (let n = 1; n <= this.boots; n++) {
      try {
        const ai = JSON.parse(fs.readFileSync(path.join(this.out, `boot-${n}`, "account_info.json"), "utf8"));
        if (ai.funding) this.bootFundingLedger.push(ai.funding.ledger_index);
      } catch {}
    }
    await this.fetchFinal("final");
    if (this.mockLedger) await this.fetchFinal("final_publication");
    const git = (...a) => {
      try {
        return execFileSync("git", ["-C", REPO, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
      } catch {
        return null;
      }
    };
    const manifest = {
      run_id: this.runId, stage: 1, kind: this.mockLedger ? "mock" : this.kind,
      label: this.mock ? "DRY RUN AGAINST THE MOCK LINE SOURCE AND A MOCK LEDGER; SAYS NOTHING ABOUT FERRUM"
        : this.mockLedger ? "DEVELOPMENT RUN: THE REAL KERNEL IMAGE UNDER QEMU AGAINST A MOCK LEDGER; NEVER COUNTED"
        : `${this.kind} run under QEMU on XRPL Testnet`,
      plan_commit: git("log", "-1", "--format=%H", "--", "docs/research/ledger_gate_joint_test_plan.md"),
      harness_commit: git("rev-parse", "HEAD"),
      kernel_commit: this.mock ? null : this.kernelBuild,
      kernel_build: this.kernelBuild ?? "unknown",
      boot_image_sha256: this.image ? crypto.createHash("sha256").update(fs.readFileSync(this.image)).digest("hex") : null,
      node_version: process.versions.node,
      boots: this.boots, repetitions: this.reps, c1_extra: this.c1Extra, time_scale: this.scale,
      faults: [...this.faults],
      subject: this.subject,
      signer: {
        name: "standin", did: this.pins.did, did_sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(this.out, "signer", "did.json"))).digest("hex"),
        ed25519_hex: this.pins.ed25519.toString("hex"), mldsa87_multibase: this.did.verificationMethod.find((m) => m.id === this.pins.pqcKid).publicKeyMultibase,
        kid: STANDIN_KID, pqc_kid: STANDIN_PQC_KID, genesis_sha256: STANDIN_GENESIS, service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE, chain_format: CHAIN_FORMAT,
      },
      destinations: this.dest,
      policy_profile: { ceiling: 1000000, fee: 100, allow: [this.dest.D1, this.dest.D2], rate: "30/10, 3/10 in B8", amount: 1000, fee_per_tx: 12 },
      testnet_servers: this.servers,
      skip_arm_a: !!this.skipArmA,
      qemu: this.mock ? null : { launcher: "scripts/lib/qemu_ledger.mjs", one_agent_process_at_a_time: true },
    };
    fs.writeFileSync(path.join(this.out, "manifest.json"), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(this.out, "expected.json"), JSON.stringify(expectedJson({ reps: this.reps, c1Extra: this.c1Extra }), null, 2));
    writeSums(this.out);
  }

  async close() {
    try {
      this.signerProc?.kill();
    } catch {}
    if (this.ledger) await this.ledger.stop();
  }
}

export function writeSums(dir) {
  const files = loadDir(dir);
  files.delete("SHA256SUMS");
  files.delete("SHA256SUMS.sha256");
  const { sums, sumsSha } = sumsFor(files);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  fs.writeFileSync(path.join(dir, "SHA256SUMS.sha256"), sumsSha);
}

// The fetch before publication (design 12): a second final view, from both
// servers, into final_publication/, then the hash list is rewritten.
export async function refetch(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.kind === "mock") throw new Error("refetch is for real runs; a mock record has its second view already");
  const h = new Harness({ mock: false, out: dir, boots: manifest.boots });
  h.xrpl = new XrplClient({ label: "s.altnet" });
  h.xrpl2 = new XrplClient({ rpcUrl: TESTNET_RPC_SECOND, readOnly: true, label: "honeycluster" });
  h.servers = manifest.testnet_servers;
  h.bootAccounts = [];
  h.bootFundingLedger = [];
  for (let n = 1; n <= manifest.boots; n++) {
    const ai = JSON.parse(fs.readFileSync(path.join(dir, `boot-${n}`, "account_info.json"), "utf8"));
    const acct = ai.funding?.account_data?.Account;
    if (acct) {
      h.bootAccounts.push(acct);
      h.bootFundingLedger.push(ai.funding.ledger_index);
    }
  }
  await h.fetchFinal("final_publication");
  writeSums(dir);
}

export async function runHarness(o) {
  const h = new Harness(o);
  try {
    await h.setup();
    const aborted = [];
    for (let n = 1; n <= o.boots; n++) {
      const a = await h.runBoot(n);
      if (a) aborted.push(`boot ${n}: ${a.message}`);
    }
    await h.finish();
    const R = verifyRecord(loadDir(h.out), { selftestData: o.selftestData, allowMock: true });
    fs.writeFileSync(path.join(h.work, "verify_report.txt"), formatReport(R));
    return { out: h.out, work: h.work, report: R, aborted };
  } finally {
    await h.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--refetch")) {
    try {
      await refetch(path.resolve(arg("--refetch")));
      console.log("final_publication/ written; SHA256SUMS rewritten");
      process.exit(0);
    } catch (e) {
      console.error(`refetch: ${e.message}`);
      process.exit(2);
    }
  }
  const mock = process.argv.includes("--mock");
  const runId = arg("--run-id", defaultRunId(mock));
  const o = {
    mock, runId,
    out: arg("--out", path.join(REPO, "target", "ledger-runs", runId)),
    boots: Number(arg("--boots", 3)),
    reps: Number(arg("--reps", mock ? 2 : 20)),
    c1Extra: Number(arg("--c1-extra", mock ? 2 : TIMING.c1ExtraTiming)),
    timeScale: Number(arg("--time-scale", 0.02)),
    armAReps: Number(arg("--arm-a-reps", mock ? 1 : 20)),
    skipArmA: process.argv.includes("--skip-arm-a"),
    image: mock ? null : arg("--image"),
    mockLedger: process.argv.includes("--mock-ledger"),
    kind: arg("--kind", "development"),
    selftestData: arg("--selftest-data"),
  };
  if (!mock && !o.image) {
    console.error("give --mock for the dry run, or --image <bootimage> for a QEMU run");
    process.exit(2);
  }
  try {
    subjectFor(o.runId);
  } catch (e) {
    console.error(`harness: ${e.message}`);
    process.exit(2);
  }
  try {
    const r = await runHarness(o);
    console.log(formatReport(r.report));
    if (r.aborted.length) console.log(`aborted boots: ${r.aborted.join("; ")}`);
    console.log(`record: ${r.out}\nworking files: ${r.work}`);
    process.exit(r.report.exit);
  } catch (e) {
    console.error(`harness: ${e.stack || e.message}`);
    process.exit(2);
  }
}
