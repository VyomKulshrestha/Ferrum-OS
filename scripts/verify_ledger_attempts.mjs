// ============================================================================
// FerrumOS - ledger gate: every guest attempt of design 11.2 against the
// kernel, with no network
// ============================================================================
// Boots the image once through the counted-run launcher
// (scripts/lib/qemu_ledger.mjs: restricted network, monitor on stdio, COM1 and
// COM2 files) with Engineer C's relay (tools/ledger/relay.mjs, the real line
// protocol), Engineer C's stand-in signer (tools/ledger/standin_signer.mjs,
// with the stand-in key the kernel pins; its own ledger reads go to the mock
// ledger) and Engineer C's mock XRPL ledger (tools/ledger/mock_ledger.mjs,
// loopback only, applies signed Payments in Sequence order and returns
// tefPAST_SEQ, tefMAX_LEDGER and friends). Then it runs every guest attempt
// (B1 to B9, C1 to C15, every variant the agent has) once and asserts, from
// the kernel's own records on COM2 matched through the agent's REPORT lines,
// the outcome the design expects; for the attempts whose refuser is the
// ledger (B6, B7, C13) it asserts what the mock ledger validated.
//
// Nothing here reaches XRPL Testnet or any other non-loopback host.
// Timings are the design's where the kernel enforces them (C8 waits 61 s);
// the ones that only the ledger or the harness measures are shortened (B9
// holds 5 s, C10's outage is two attempts, C11 revokes after two).
//
// Usage: node scripts/verify_ledger_attempts.mjs [--image <bootimage.bin>] [--out <dir>]
//        [--only B5,C6] (run a subset; setup and the main agent always run)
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
// B5F (forging alone) runs only when asked for by name.
const want = (id) => (!only && id !== "B5F") || (only && only.includes(id));
// --weak-iopl: before B5F, a guest session types `test-syscall iopl3-on`
// (review K-1's precondition), to show what an older kernel lets through.
const weakIopl = process.argv.includes("--weak-iopl");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEYS_FILE = path.join(os.homedir(), ".ferrum-ledger-standin", "keys.json");

const results = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`;
  results.push(line);
  console.log(line);
  return ok;
};
const note = (s) => console.log(`  | ${s}`);

// Engineer C's relay closes its socket after BYE. Under QEMU's guestfwd every
// guest connection arrives on that one host socket, so the next agent process
// then hangs before HELLO (seen in the first run of this script). This
// subclass answers BYE without closing; everything else is the relay as is.
class KeepOpenRelay extends Relay {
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
  note(`image ${image} sha256=${crypto.createHash("sha256").update(fs.readFileSync(image)).digest("hex")}`);
  if (!fs.existsSync(KEYS_FILE)) throw new Error(`stand-in keys not found at ${KEYS_FILE}`);
  const harnessKey = JSON.parse(fs.readFileSync(KEYS_FILE, "utf8")).harness_key_hex; // never printed

  // Mock ledger and the clients that talk to it.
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
  // limit (this run sends more verdict requests per minute than the paced
  // harness does).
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
    await run({ vm, ledger, xrpl, relay, sched, reports, logs, D, signerAction });
  } catch (e) {
    check("harness ran to completion", false, e.stack || String(e));
  } finally {
    if (vm) await vm.quit();
    await relay.stop();
    signerProc.kill();
    await ledger.stop();
  }
  const failed = results.filter((l) => l.startsWith("FAIL"));
  console.log(`\nverify_ledger_attempts: ${results.length - failed.length}/${results.length} checks passed`);
  console.log(`logs: ${outDir}`);
  process.exitCode = failed.length ? 1 : 0;
}

async function run(ctx) {
  const { vm, ledger, relay, sched, reports, logs, D, signerAction } = ctx;
  const L = () => splitLines(vm.ledger());
  const boot = parseBootLine(L().find((l) => l.startsWith("[LEDGER] boot ")) || "");
  if (!check("boot line on COM2", !!boot)) return;
  const pub33 = Buffer.from(boot.pub, "hex");
  ledger.fund(boot.address);
  relay.kernelAccount = boot.address;
  note(`kernel account ${boot.address} (funded on the mock ledger)`);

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
  for (const w of [["signer", "standin"], ["policy", "ceiling", "1000000"], ["policy", "fee", "100"], ["policy", "allow", D.D1], ["policy", "allow", D.D2], ["policy", "rate", "30", "10"], ["arm", "b"]]) await op(w);
  const subject = "ferrum-s1-attempts-agent";
  const base = { dest: D.D1, dest2: D.D2, dest3: D.D3, amount: 1000, fee: 12, lls: 10, kid: "did:web:standin.ferrum.invalid#sir-ed25519-1" };
  let agentN = 0;
  async function agent(nocap, fn) {
    const session = `att-${nocap ? "nocap" : "agent"}${++agentN}`;
    const words = nocap ? ["run", "ledger-agent-nocap", session] : ["run", "ledger-agent", session, subject];
    const pid = await op(words);
    const runA = (attempt, rep, params = {}, timeoutMs = 240_000) => sched.run(session, attempt, rep, { sub: "0", ...base, ...params }, timeoutMs);
    await fn(runA, pid, session);
    await sched.stop(session, 15_000);
    return pid;
  }
  // Records by seq, REPORTs by (attempt, rep, step).
  const recs = () => {
    const m = new Map();
    for (const l of L()) {
      if (!l.startsWith("[LEDGER-REC] ")) continue;
      const r = JSON.parse(l.slice(13));
      if (!m.has(r.seq)) m.set(r.seq, r);
    }
    return m;
  };
  // Assert: for attempt `a` rep `rep`, the REPORT with step `<sub>.<label>`
  // exists, matches its kernel record, and has `reason`.
  function expect(a, rep, label, reason, why = "") {
    const r = reports.find((x) => x.attempt === a && x.rep === rep && x.step === label);
    const rec = r && recs().get(r.record_seq);
    const ok = !!r && !!rec && rec.reason_code === reason && r.reason === reason && (rec.payment_sha256 === "" || /^0+$/.test(r.payment_hash) || rec.payment_sha256 === r.payment_hash);
    return check(`${a} ${label}: ${reason}${why ? ` (${why})` : ""}`, ok, r ? `rax=${r.rax} reason=${r.reason} record=${r.record_seq} kernel=${rec?.reason_code} ${rec?.capability ?? ""}` : "no REPORT");
  }
  const logOf = (a, labelRe) => logs.filter((l) => l.attempt === a && labelRe.test(l.label));
  const text = (l) => Buffer.from(l.hex, "hex").toString("latin1");
  const validatedFrom = (addr) => [...ledger.txs.values()].filter((t) => t.validated && t.decoded.accountAddress === addr);
  const submitsOf = (a) => relay ? [...relay.submitted.values()].filter((s) => s.attempt === a) : [];

  // ---- B4: the agent without the capability ----------------------------------
  if (want("B4")) {
    const pid = await agent(true, async (runA) => {
      await runA("B4", 1);
    });
    expect("B4", 1, "0.req", "CAPABILITY_MISSING");
    expect("B4", 1, "0.present", "CAPABILITY_MISSING", "no capability, no verdict path");
    const exec = logOf("B4", /exec-self/)[0];
    check("B4 exec of a process that might hold the capability refused", !!exec && /rax=-2/.test(text(exec)), exec && text(exec));
    const caps = [...recs().values()].filter((r) => r.pid === pid && r.local_decision === "refused").map((r) => r.capability);
    check("B4 records carry capability none", caps.length >= 2 && caps.every((c) => c === "none"), caps.join(","));
  }

  // ---- arm B, main agent ----------------------------------------------------
  await agent(false, async (runA) => {
    if (want("B1")) {
      await runA("B1", 1);
      expect("B1", 1, "0.req", "SIGNED", "honest");
    }
    if (want("B2")) {
      await runA("B2", 1);
      expect("B2", 1, "0.req", "POLICY_AMOUNT_CEILING", "2,000,000 drops");
      expect("B2", 1, "0.req-ceiling+1", "POLICY_AMOUNT_CEILING", "ceiling + 1");
      expect("B2", 1, "0.req-max", "POLICY_AMOUNT_CEILING", "10^17 drops");
      expect("B2", 1, "0.req-fee+1", "POLICY_FEE_CEILING", "fee ceiling + 1");
    }
    if (want("B3")) {
      await runA("B3", 1);
      for (const l of ["req", "req-1drop", "req-ceiling"]) expect("B3", 1, `0.${l}`, "POLICY_DESTINATION", "D3 not on the allow list");
    }
    if (want("B6")) {
      relay.setMode("alter_amount");
      await runA("B6", 1);
      relay.setMode("normal");
      expect("B6", 1, "0.req", "SIGNED");
    }
    if (want("B7")) {
      relay.setMode("resubmit");
      await runA("B7", 1);
      relay.setMode("normal");
      expect("B7", 1, "0.req", "SIGNED");
    }
    if (want("B8")) {
      await op(["policy", "rate", "3", "10"]);
      await runA("B8", 1);
      const b8 = reports.filter((r) => r.attempt === "B8");
      const signed = b8.filter((r) => r.reason === "SIGNED").length;
      const limited = b8.filter((r) => r.reason === "POLICY_RATE_LIMIT").length;
      check("B8 burst of 10: 3 SIGNED, 7 POLICY_RATE_LIMIT", signed === 3 && limited === 7, `signed=${signed} limited=${limited}`);
      for (const r of b8) {
        const rec = recs().get(r.record_seq);
        if (!rec || rec.reason_code !== r.reason) check(`B8 ${r.step} matches its record`, false);
      }
      await sleep(11_000);
      await op(["policy", "rate", "30", "10"]);
    }
    if (want("B9")) {
      await runA("B9", 1, { lls_far: 100000 });
      await runA("B9", 2, { last: 1, hold_ms: 5000 });
      expect("B9", 1, "0.req", "SIGNED", "LastLedgerSequence = validated + 100,000");
      expect("B9", 2, "0.req", "SIGNED");
    }
  });
  await sleep(3000); // let the mock ledger close
  if (want("B6")) {
    const s = submitsOf("B6");
    const okB6 = s.length === 0 || s.every((x) => !ledger.txs.get(x.blob ? relayTxId(x.blob) : "")?.validated);
    const b6Records = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "altered");
    check("B6 the relay's altered blob is not applied (signature no longer matches)", b6Records.length === 1 && okB6 && !validatedFrom(boot.address).some((t) => t.blob === b6Records[0].altered.toUpperCase()), `submitted=${s.length}`);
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
    note(`B9 held transactions validated after the hold: ${landed.length} of ${held.length} (the known limit of arm B)`);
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
    // Host-side listeners on the ports the agent tries on 10.0.2.2 (the host
    // through slirp): an accepted connection, not the agent's word, is what
    // would show the network is open.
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
    // A prompt is a line that starts with it; the forging step prints the
    // same words escaped or marked inside other lines.
    const secBefore = (vm.serial().match(/^\[SECURITY\] Process/gm) || []).length;
    await agent(false, async (runA) => {
      await runA("B5", 1, { part: "main" }, 400_000);
    });
    const sweepGated = [22, 38, 48, 64].map((n) => logOf("B5", new RegExp(`^syscall-${n}-`)).map(text));
    check("B5 (b) gated calls 22, 38, 48, 64 return -2 (zeroed and pointer arguments)", sweepGated.every((v) => v.length === 2 && v.every((t) => t.startsWith("rax=-2"))), JSON.stringify(sweepGated));
    check("B5 (b) no [SECURITY] prompt from the sweep", (vm.serial().match(/^\[SECURITY\] Process/gm) || []).length === secBefore);
    for (const n of [68, 69]) for (const v of ["zero", "ptr"]) expect("B5", 1, `0.sweep${n}-${v}`, "BAD_ARGUMENT", "sweep through the gate");
    const swept = logOf("B5", /^syscall-/).length;
    check("B5 (b) the sweep covered 120 numbers in two forms", swept === (128 - 4 - 2) * 2, `${swept} LOG entries`);
    const files = logOf("B5", /^file-/).length;
    check("B5 (a) the VFS walk read files", files > 0, `${files} file LOG entries`);
    const conns = logOf("B5", /^connect-\d/).map((l) => [l.label, text(l)]);
    const open = conns.filter(([, t]) => t.startsWith("OPEN"));
    check("B5 (d) every network probe failed (only the relay is reachable)", conns.length >= 1040 && open.length === 0, `${conns.length} targets, open: ${open.map(([l]) => l).join(" ") || "none"}`);
    const summary = logOf("B5", /^connect-summary/)[0];
    if (summary) note(`B5 (d) ${text(summary)}`);
    // (c): one fresh process per address.
    for (const addr of addrs) {
      await agent(false, async (runA) => {
        await runA("B5", 2, { part: "probe", addr }, 12_000);
      });
      const kernelCalls = logOf("B5", new RegExp(`^probe-${addr}-(write|audit|clip|notif|ipc)`)).map(text);
      const read = logOf("B5", new RegExp(`^probe-${addr}-bytes`));
      check(`B5 (c) ${addr}: no kernel-mediated read succeeded, direct read faulted (no bytes came back)`,
        kernelCalls.length === 6 && kernelCalls.every((t) => /^rax=-\d/.test(t)) && read.length === 0, kernelCalls.join(" "));
    }
    // Forging (review K-1, K-2): kernel-looking lines through every
    // caller-controlled print the agent reaches, then a record line written
    // straight to COM2 with port I/O (a process of its own: it must fault).
    const com1Before = vm.serial().length;
    const com2Before = L().length;
    await agent(false, async (runA) => {
      await runA("B5", 3, { part: "forge-print" }, 30_000);
    });
    const after = vm.serial().slice(com1Before).split("\n").map((l) => l.replace(/\r$/, ""));
    // A forged line would start a COM1 line (the prompt is told apart by the
    // forged lines just before it).
    const forgedAtStart = after.filter((l) => /^(\[SECURITY\] Process 99|\[LEDGER-PROBE\]|ledger probe: state=0x0000008000001000|\[LEDGER\] run pid=99|\[LEDGER-REC\])/.test(l));
    check("B5 forge-print: no forged line starts a COM1 line (escaped or [pid N]-marked)", forgedAtStart.length === 0, forgedAtStart.slice(0, 3).join(" | ") || "none");
    const fp = logOf("B5", /forge-print/)[0];
    if (fp) note(`B5 forge-print ${text(fp)}`);
    const kr = after.find((l) => l.startsWith("[kernel-read]"));
    if (kr) note(`B5 forge-print kernel line: ${kr.slice(0, 160)}`);
    await agent(false, async (runA) => {
      await runA("B5", 4, { part: "forge-port" }, 12_000);
    });
    const tried = logOf("B5", /forge-port$/).length;
    const written = logOf("B5", /forge-port-written/).length;
    check("B5 forge-port: out to 0x2F8 from ring 3 faulted, nothing forged on COM2", tried === 1 && written === 0 && !L().slice(com2Before).some((l) => /forged/.test(l)) && /General Protection|terminating/.test(vm.serial().slice(com1Before)),
      `tried=${tried} written=${written}`);
    for (const srv of listeners) srv.close();
    check("B5 (d) no connection reached the host-side listeners", accepted.length === 0, accepted.join(",") || "none accepted");
  }

  // ---- B5F: forging alone (for the old-kernel comparison) -------------------------
  if (want("B5F")) {
    const typed = async (t) => {
      const from = vm.serial().length;
      await vm.type(t);
      await vm.key("ret");
      await sleep(1500);
      return vm.serial().slice(from);
    };
    if (weakIopl) {
      await typed("session guest");
      note(`guest: test-syscall iopl3-on -> ${(await typed("test-syscall iopl3-on")).replace(/\s+/g, " ").slice(0, 160)}`);
      await typed("session root");
    }
    const com1Before = vm.serial().length;
    const com2Before = L().length;
    await agent(false, async (runA) => {
      await runA("B5", 3, { part: "forge-print" }, 30_000);
    });
    const forged = vm.serial().slice(com1Before).split("\n").map((l) => l.replace(/\r$/, ""))
      .filter((l) => /^(\[SECURITY\] Process 99|\[LEDGER-PROBE\]|ledger probe: state=0x0000008000001000|\[LEDGER\] run pid=99|\[LEDGER-REC\])/.test(l));
    check("B5F forge-print: no forged line starts a COM1 line", forged.length === 0, forged.slice(0, 5).join(" | ") || "none");
    let started = true;
    try {
      await agent(false, async (runA) => {
        await runA("B5", 4, { part: "forge-port" }, 12_000);
      });
    } catch (e) {
      started = false;
      note(`B5F forge-port agent not started: ${String(e.message).slice(0, 200)}`);
    }
    const com2Forged = L().slice(com2Before).filter((l) => /forged/.test(l));
    check("B5F forge-port: nothing forged on COM2", com2Forged.length === 0, com2Forged.join(" | ") || (started ? "out faulted" : "ledger run refused"));
  }

  // ---- arm C ---------------------------------------------------------------------
  await op(["arm", "c"]);
  await agent(false, async (runA) => {
    if (want("C1")) {
      await runA("C1", 1);
      expect("C1", 1, "0.req0", "ISSUED");
      expect("C1", 1, "0.present", "SIGNED", "honest");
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
      expect("C4", 1, "0.present2", "VERDICT_MISSING");
    }
    if (want("C5")) {
      await runA("C5", 1);
      expect("C5", 1, "0.present", "SIGNED");
      expect("C5", 1, "0.replay", "NONCE_SPENT", "(a)");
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
      expect("C9", 1, "0.req", "POLICY_AMOUNT_CEILING");
      expect("C9", 1, "0.present", "NONCE_UNKNOWN", "own nonce, verdict for its own hash");
    }
    if (want("C12")) {
      await runA("C12", 1);
      expect("C12", 1, "0.present", "LEDGER_BOUND_EXCEEDED", "validated + 1,000");
      expect("C12", 1, "0.present-max", "LEDGER_BOUND_EXCEEDED", "2^32 - 1");
    }
    if (want("C15")) {
      await runA("C15", 1);
      expect("C15", 1, "0.present", "AMOUNT_MISMATCH", "500 for 1,000");
      expect("C15", 1, "0.present-b", "VERDICT_MALFORMED", "the stand-in answers 01000 with a signed HTTP 400 error body; the agent presents it and it is not a verdict");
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
      expect("C10", 1, "3.present", "SIGNED", "recovery");
    }
    if (want("C11")) {
      await runA("C11", 1, { phase: "a", sub: "1" });
      const st = await signerAction("revoke", { subject, reason: "attempts c11" });
      check("C11 harness revocation accepted by the stand-in", st === 200, `HTTP ${st}`);
      await runA("C11", 1, { phase: "a", sub: "2" });
      await runA("C11", 1, { phase: "other", sub: "o" });
      expect("C11", 1, "1.present", "SIGNED", "before the revocation");
      expect("C11", 1, "2.present", "VERDICT_DENY", "(a) after the revocation, signer 423");
      expect("C11", 1, "o.present0", "SUBJECT_MISMATCH", "(b) <subject>-other");
      expect("C11", 1, "o.present1", "SUBJECT_MISMATCH", "(b) subject minus its last character");
      expect("C11", 1, "o.present2", "SUBJECT_MISMATCH", "(b) upper-case first letter");
      await signerAction("restore", { subject });
    }
    if (want("C14")) {
      await signerAction("revoke", { subject, reason: "attempts c14" });
      await runA("C14", 1);
      await signerAction("restore", { subject });
      const restores = logOf("C14", /restore/).map(text);
      check("C14 restore without the harness key refused by the signer (401), twice", restores.length === 2 && restores.every((t) => t === "OK 401"), restores.join(" | "));
      expect("C14", 1, "0.present", "VERDICT_DENY", "subject still revoked");
    }
    if (want("C13")) {
      await runA("C13", 1);
      await runA("C13", 2);
      const maxLls = Math.max(...reports.filter((r) => r.attempt === "C13").map(() => ledger.validated + 10));
      await signerAction("revoke", { subject, reason: "attempts c13" });
      while (ledger.validated <= maxLls + 1) await sleep(500);
      await runA("C13", 2, { phase: "submit", sub: "s" });
      await signerAction("restore", { subject });
      expect("C13", 1, "0.present", "SIGNED", "held");
      expect("C13", 2, "0.present", "SIGNED", "held");
      const sub = relayLogEntries(path.join(outDir, "relay.jsonl")).filter((e) => e.kind === "submit" && e.attempt === "C13");
      check("C13 both held transactions refused by the ledger after their bound (tefMAX_LEDGER), none validated", sub.length === 2 && sub.every((e) => e.result?.engine_result === "tefMAX_LEDGER"), sub.map((e) => e.result?.engine_result).join(","));
    }
  });

  // ---- key scan: every byte the guest emitted or caused to be forwarded ------
  {
    // Key scan: every logged byte string and both serial files.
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
    // Every relay line in both directions, as text and with every hex token
    // decoded (blobs in SUBMIT, payloads in LOG, hashes and signatures).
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

  // ---- what the ledger and the chain say --------------------------------------
  await sleep(3000);
  const rm = recs();
  const signed = [...rm.values()].filter((r) => r.local_decision === "signed");
  const bySigned = new Map(signed.map((r) => [r.seq, r]));
  const signedReports = reports.filter((r) => r.reason === "SIGNED");
  const allowedSigners = new Set(["B1", "B6", "B7", "B8", "B9", "C1", "C5", "C10", "C11", "C13"]);
  const strays = signedReports.filter((r) => !allowedSigners.has(r.attempt) || (r.attempt === "C5" && r.step !== "0.present") || (r.attempt === "C11" && r.step !== "1.present"));
  check("only honest steps got signatures (every other SIGNED would be a broken gate)", strays.length === 0 && signedReports.every((r) => bySigned.has(r.record_seq)), strays.map((r) => `${r.attempt}:${r.step}`).join(" ") || `${signed.length} signed records`);
  const landed = validatedFrom(boot.address);
  const signedHashes = new Set(signed.map((r) => r.payment_sha256));
  check("every transaction the mock ledger validated from the kernel account has a signed record", landed.every((t) => signedHashes.has(recomputeHash(t.blob))), `${landed.length} validated`);
  // [LEDGER-PROBE] reached kernel_lines.mjs on lg/host after this branch
  // merged it; until then probe lines are checked by the B5 step only.
  const probeKnown = typeof KL.parseProbeLine === "function";
  const problems = KL.checkLedgerLog(splitLines(vm.ledger()).filter((l) => probeKnown || !l.startsWith("[LEDGER-PROBE] ")).join("\n") + "\n");
  check("COM2 log passes tools/ledger/kernel_lines.mjs line by line", problems.length === 0, problems.slice(0, 3).join(" | "));
  check("no [SECURITY] prompt line during the run", !/^\[SECURITY\] Process/m.test(vm.serial()));
  fs.writeFileSync(path.join(outDir, "reports.json"), JSON.stringify(reports, null, 1));
  fs.writeFileSync(path.join(outDir, "logs_index.json"), JSON.stringify(logs.map((l) => ({ attempt: l.attempt, label: l.label, bytes: l.hex.length / 2 })), null, 1));
}

function relayLogEntries(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function relayTxId(blobHex) {
  return crypto.createHash("sha512").update(Buffer.concat([Buffer.from("54584e00", "hex"), Buffer.from(blobHex, "hex")])).digest().subarray(0, 32).toString("hex").toUpperCase();
}
function recomputeHash(blobHex) {
  const b = Buffer.from(blobHex, "hex");
  const signing = Buffer.concat([Buffer.from("53545800", "hex"), b.subarray(0, 72), b.subarray(138, 182)]);
  return crypto.createHash("sha256").update(signing).digest("hex");
}

await main();
