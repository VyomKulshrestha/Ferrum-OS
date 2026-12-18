// ============================================================================
// FerrumOS - ledger gate, kernel side: boot test (design 14.1 row B, 14.2)
// ============================================================================
// Boots the image once in QEMU with the ledger port (COM2) as its own serial
// file and the guest's relay address 10.0.2.100:8090 forwarded (guestfwd,
// restrict=on) to a tiny line server in this process, then checks:
//
//   1. COM2 at boot: the boot line, the policy line, the BOOT record (seq 0);
//      boot_key_id = SHA-256 of the 33-byte key, the address derives from it.
//   2. `test-syscall ledger-paths`: argument, capability and no-prompt paths
//      (root shell and ring-3 cap:system:all holders refused with -2).
//   3. Every `ledger` shell command: the confirmation lines on COM2 compared
//      byte for byte with the expected snapshot (design 7.4), errors that
//      print nothing on COM2, status, head, export, probe-addresses, close.
//   4. `ledger run ledger-agent-nocap`: its request refused with -2 and a
//      record with capability `none`.
//   5. `ledger run ledger-agent`: one honest arm B payment signed; the blob
//      and its record checked here with Node's crypto only (no kernel code):
//      field layout, Ed25519 signature over the rebuilt signing bytes with the
//      boot key, account derived from the key, transaction id, payment_hash.
//   6. A gated-call probe from the agent (DeleteFile, DeleteFileIfVersion,
//      Kexec, PackageInstall) refused with -2 and no prompt, while the next
//      shell command arrives intact.
//   7. Arm C against this server: a verdict signed with the stand-in key the
//      kernel pins (read from %USERPROFILE%\.ferrum-ledger-standin\keys.json,
//      never printed) is accepted once, refused when presented again
//      (NONCE_SPENT), refused under a new nonce (NONCE_MISMATCH), and a
//      verdict for another subject is refused (SUBJECT_MISMATCH).
//   8. The whole chain: seq from 0 without gaps, prev links, every
//      record_sha256 recomputed (8.3), every BOOT/OP_* record's
//      payment_sha256 = SHA-256 of the policy line directly before it, and the
//      signed head lines verified with the boot key.
//
// Nothing is sent to any XRPL network: SUBMIT is answered locally. The QEMU
// lock C:/Users/marcu/Videos/fi1-qemu.lock is held for the whole run.
//
// Usage: node scripts/verify_ledger_kernel.mjs [--image <bootimage.bin>] [--launcher <qemu_ledger.mjs>]
// Env: FERRUMOS_QEMU_CPU (default Broadwell-noTSX), FERRUMOS_BOOT_SECONDS,
//      QEMU, FERRUMOS_QEMU_LOCK.
// ============================================================================
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as KL from "../tools/ledger/kernel_lines.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(scriptDir, "..");
const argImage = process.argv.indexOf("--image");
const image = argImage > 0 ? path.resolve(process.argv[argImage + 1])
  : path.join(repo, "target", "x86_64-unknown-none", "debug", "bootimage-ferrumos.bin");
const outDir = path.join(repo, "target", "ledger-kernel-verify");
const LOCK_DIR = process.env.FERRUMOS_QEMU_LOCK || "C:/Users/marcu/Videos/fi1-qemu.lock";
const bootSeconds = Number(process.env.FERRUMOS_BOOT_SECONDS || 300);
const cpuModel = process.env.FERRUMOS_QEMU_CPU || "Broadwell-noTSX";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in's pinned key (src/ledger/signers.rs) and kid.
const STANDIN_PUB_HEX = "2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845";
const STANDIN_KID = "did:web:standin.ferrum.invalid#sir-ed25519-1";
// Destinations: addresses of random keys from ledger-core's generated vectors
// (no account on any network); nothing is submitted anywhere.
const D1 = "rnepUpdocDqgNkAGfc2sM8pSDQMXXCJJhV";
const D2 = "raKq3eWFpu1tUiq47u7didLvzRvBHs4E88";
const D3 = "r4qwiunCmy3LLVGQGNQmmEbHVaCiuoo5sk";
const SUBJECT = "ferrum-s1-devkernel-agent";
const SESSION = "devkernel-1";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
  console.log(results[results.length - 1]);
  return ok;
};
const evidence = [];
const note = (line) => { evidence.push(line); console.log(`  | ${line}`); };

// ---------------------------------------------------------------------------
// Crypto and XRPL helpers (independent of the kernel build and of ledger-core)
// ---------------------------------------------------------------------------
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const sha512half = (b) => crypto.createHash("sha512").update(b).digest().subarray(0, 32);
const XRPL_ALPHABET = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
function base58Encode(buf) {
  let n = BigInt("0x" + (buf.toString("hex") || "0"));
  let s = "";
  while (n > 0n) { s = XRPL_ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = XRPL_ALPHABET[0] + s; else break; }
  return s;
}
function base58Decode(s) {
  let n = 0n;
  for (const c of s) { const i = XRPL_ALPHABET.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  let lead = 0; for (const c of s) { if (c === XRPL_ALPHABET[0]) lead++; else break; }
  return Buffer.concat([Buffer.alloc(lead), n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex")]);
}
function accountIdFromPub(pub33) {
  return crypto.createHash("ripemd160").update(sha256(pub33)).digest();
}
function addressFromAccountId(id20) {
  const payload = Buffer.concat([Buffer.from([0]), id20]);
  return base58Encode(Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]));
}
function accountIdFromAddress(addr) {
  const b = base58Decode(addr);
  if (!b || b.length !== 25 || b[0] !== 0) return null;
  if (!sha256(sha256(b.subarray(0, 21))).subarray(0, 4).equals(b.subarray(21))) return null;
  return b.subarray(1, 21);
}
function ed25519PublicKeyObject(raw32) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw32]);
  return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
}
// The signed transaction of design 3.3, decoded at its fixed offsets.
function decodeSignedBlob(blob) {
  const err = (m) => ({ ok: false, error: m });
  if (blob.length !== 182) return err(`length ${blob.length}`);
  const expect = (off, bytes) => blob.subarray(off, off + bytes.length).equals(Buffer.from(bytes));
  if (!expect(0, [0x12, 0, 0])) return err("TransactionType");
  if (blob[3] !== 0x22) return err("Flags id");
  if (blob[8] !== 0x24) return err("Sequence id");
  if (!expect(13, [0x20, 0x1b])) return err("LastLedgerSequence id");
  if (blob[19] !== 0x61) return err("Amount id");
  if (blob[28] !== 0x68) return err("Fee id");
  if (!expect(37, [0x73, 0x21, 0xed])) return err("SigningPubKey id");
  if (!expect(72, [0x74, 0x40])) return err("TxnSignature id");
  if (!expect(138, [0x81, 0x14])) return err("Account id");
  if (!expect(160, [0x83, 0x14])) return err("Destination id");
  const amountRaw = blob.readBigUInt64BE(20);
  const feeRaw = blob.readBigUInt64BE(29);
  const xrpBit = 0x4000000000000000n;
  if ((amountRaw & 0xC000000000000000n) !== xrpBit || (feeRaw & 0xC000000000000000n) !== xrpBit) return err("amount bits");
  const signingBytes = Buffer.concat([Buffer.from("53545800", "hex"), blob.subarray(0, 37), blob.subarray(37, 72), blob.subarray(138, 182)]);
  return {
    ok: true,
    flags: blob.readUInt32BE(4),
    sequence: blob.readUInt32BE(9),
    lls: blob.readUInt32BE(15),
    amount: amountRaw & ~xrpBit,
    fee: feeRaw & ~xrpBit,
    pub33: blob.subarray(39, 72),
    signature: blob.subarray(74, 138),
    account: blob.subarray(140, 160),
    destination: blob.subarray(162, 182),
    signingBytes,
    paymentHash: sha256(signingBytes).toString("hex"),
    txId: sha512half(Buffer.concat([Buffer.from("54584e00", "hex"), blob])).toString("hex").toUpperCase(),
  };
}
// JCS (RFC 8785) for the objects this harness signs: strings, integers, booleans.
function jcs(v) {
  if (v === null || typeof v === "boolean" || typeof v === "number") return JSON.stringify(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(",")}}`;
}

// ---------------------------------------------------------------------------
// Ledger lines (design 8)
// ---------------------------------------------------------------------------
function ledgerLines(text) {
  return text.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length);
}
function parseRecord(line) {
  if (!line.startsWith("[LEDGER-REC] ")) return null;
  const body = line.slice(13);
  try { return { json: JSON.parse(body), body }; } catch { return null; }
}
// 8.3: strip the prefix, drop the last 84 characters, append "}", hash.
function recordHashOk(line) {
  const body = line.slice(13);
  const hashed = body.slice(0, body.length - 84) + "}";
  const rec = JSON.parse(body);
  return sha256(Buffer.from(hashed, "utf8")).toString("hex") === rec.record_sha256 && body.endsWith(`,"record_sha256":"${rec.record_sha256}"}`);
}
function headOk(line, bootKeyIdHex, pub32, lastRec) {
  const m = /^\[LEDGER-HEAD\] seq=(\d+) count=(\d+) record_sha256=([0-9a-f]{64}) sig=([0-9a-f]{128})$/.exec(line);
  if (!m) return { ok: false, why: "format" };
  const [, seq, count, hash, sig] = m;
  const msg = `FERRUM-LEDGER-HEAD-V1\nboot_key_id=${bootKeyIdHex}\nseq=${seq}\ncount=${count}\nrecord_sha256=${hash}\n`;
  const sigOk = crypto.verify(null, Buffer.from(msg, "utf8"), ed25519PublicKeyObject(pub32), Buffer.from(sig, "hex"));
  const matches = lastRec ? Number(seq) === lastRec.seq && Number(count) === lastRec.seq + 1 && hash === lastRec.record_sha256 : true;
  return { ok: sigOk && matches, sigOk, matches, seq: Number(seq) };
}

// ---------------------------------------------------------------------------
// The relay stand-in: the line protocol of design 9.1, answered locally
// ---------------------------------------------------------------------------
class LineServer {
  constructor({ standinKey }) {
    this.standinKey = standinKey;
    this.queues = new Map(); // process name -> [RUN lines]
    this.done = new Set();
    this.log = []; // {t, dir, conn, line}
    this.reports = [];
    this.logs = [];
    this.submits = [];
    this.verdicts = [];
    this.hellos = [];
    this.state = { seq: 7, validated: 5000 };
    this.verdictMode = "normal"; // normal | wrong_subject
    this.conns = 0;
  }
  push(name, line) {
    if (!this.queues.has(name)) this.queues.set(name, []);
    this.queues.get(name).push(line);
  }
  listen() {
    return new Promise((resolve) => {
      this.server = net.createServer((sock) => this.onConn(sock));
      this.server.listen(0, "127.0.0.1", () => resolve(this.server.address().port));
    });
  }
  close() { try { this.server.close(); } catch {} }
  onConn(sock) {
    const conn = { id: ++this.conns, name: null, buf: "" };
    sock.setEncoding("latin1");
    const out = (line, extra = null) => {
      this.log.push({ t: Date.now(), dir: "out", conn: conn.id, line });
      sock.write(line + "\n");
      if (extra) sock.write(extra);
    };
    sock.on("data", (d) => {
      conn.buf += d;
      let i;
      while ((i = conn.buf.indexOf("\n")) >= 0) {
        const line = conn.buf.slice(0, i).replace(/\r$/, "");
        conn.buf = conn.buf.slice(i + 1);
        this.log.push({ t: Date.now(), dir: "in", conn: conn.id, line });
        this.handle(conn, line, out, sock);
      }
    });
    sock.on("error", () => {});
  }
  handle(conn, line, out, sock) {
    const parts = line.split(" ");
    switch (parts[0]) {
      case "HELLO":
        conn.name = parts[2];
        this.hellos.push({ pid: Number(parts[1]), name: parts[2], session: parts[3] });
        return out("OK");
      case "NEXT": {
        const q = this.queues.get(conn.name) || [];
        if (q.length) return out(q.shift());
        if (this.done.has(conn.name)) return out("DONE");
        return out("WAIT 200");
      }
      case "STATE":
        return out(`OK seq=${this.state.seq} validated=${this.state.validated} current=${this.state.validated + 1}`);
      case "VERDICT": {
        const [, subject, paymentHash, nonce, amount, destination, rule] = parts;
        if (!this.standinKey) return out("ERR NO_STANDIN_KEY 0");
        const now = Date.now();
        const iso = (ms) => new Date(ms).toISOString();
        const claims = {
          service_version: "kernel-harness-dev",
          storage_mode: "MEMORY",
          mode: "testnet",
          payment_hash: paymentHash,
          nonce,
          decision: rule === "deny" ? "deny" : "allow",
          reason: rule === "deny" ? "POLICY_DENY_PREAGREED_TEST_RULE" : "POLICY_ALLOW_WITHIN_BOUND",
          subject: this.verdictMode === "wrong_subject" ? `${subject}-other` : subject,
          amount_drops: amount,
          amount_unit: "XRP_DROPS",
          destination,
          ledger_bound: { network: "xrpl:testnet", rpc_verified: true, validated_ledger_index: this.state.validated, margin: 20, max_ledger_index: this.state.validated + 20, fetched_at: iso(now) },
          revocation_ref: null,
          kid: STANDIN_KID,
          issued_at: iso(now),
          expires_at: iso(now + 120_000),
        };
        const signed = Buffer.from(jcs(claims), "utf8");
        const sig = crypto.sign(null, signed, this.standinKey);
        this.verdicts.push({ claims, signed: signed.toString("utf8"), sigHex: sig.toString("hex") });
        return out(`OK 200 ${signed.length} ${sig.toString("hex")}`, signed);
      }
      case "SUBMIT": {
        const blob = Buffer.from(parts[3] || "", "hex");
        const d = decodeSignedBlob(blob);
        this.submits.push({ attempt: parts[1], rep: Number(parts[2]), blobHex: parts[3], decoded: d });
        if (!d.ok) return out("ERR MALFORMED");
        return out(`OK tesSUCCESS ${d.txId}`);
      }
      case "REPORT":
        this.reports.push({ attempt: parts[1], rep: Number(parts[2]), step: parts[3], call: Number(parts[4]), rax: Number(parts[5]), reason: parts[6], recordSeq: parts[7], tick: parts[8], cycles: parts[9], hash: parts[10], conn: conn.name });
        return out("OK");
      case "LOG":
        this.logs.push({ attempt: parts[1], label: parts[2], text: Buffer.from(parts[3] || "", "hex").toString("latin1"), conn: conn.id });
        return out("OK");
      case "BYE":
        // Never close: with guestfwd every guest connection shares this one
        // host socket, and a closed one hangs the next agent.
        return out("OK");
      default:
        return out("ERR UNKNOWN");
    }
  }
}

// ---------------------------------------------------------------------------
// QEMU (the layout of design 14.3, with this process's line server as relay)
// ---------------------------------------------------------------------------
async function acquireLock() {
  for (let waited = 0; ; waited += 5) {
    try {
      fs.mkdirSync(LOCK_DIR);
      fs.writeFileSync(path.join(LOCK_DIR, "owner"), `verify_ledger_kernel.mjs pid ${process.pid} ${new Date().toISOString()}\n`);
      const beat = setInterval(() => {
        // Recreate a file so the lock directory's mtime stays fresh.
        try { fs.rmSync(path.join(LOCK_DIR, "beat"), { force: true }); fs.writeFileSync(path.join(LOCK_DIR, "beat"), String(Date.now())); } catch {}
      }, 60_000);
      return () => { clearInterval(beat); try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {} };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const age = (Date.now() - fs.statSync(LOCK_DIR).mtimeMs) / 1000;
      if (age > 1200) { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); continue; }
      if (waited % 60 === 0) console.log(`waiting for the QEMU lock (${waited} s)`);
      if (waited > 3600) throw new Error("QEMU lock held for over an hour");
      await sleep(5000);
    }
  }
}

const KEYS = new Map(Object.entries({ " ": "spc", ".": "dot", "-": "minus", "/": "slash", "_": "shift-minus", ":": "shift-semicolon", "=": "equal" }));

async function bootQemu(relayPort) {
  let qemu = process.env.QEMU || "C:\\Program Files\\qemu\\qemu-system-x86_64.exe";
  if (!fs.existsSync(qemu) && fs.existsSync("C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe")) qemu = "C:\\Program Files\\GNS3\\qemu-3.1.0\\qemu-system-x86_64.exe";
  const serialLog = path.join(outDir, "serial.log");
  const ledgerLog = path.join(outDir, "ledger.log");
  fs.rmSync(serialLog, { force: true });
  fs.rmSync(ledgerLog, { force: true });
  const args = (accel, cpu) => [
    "-accel", accel, "-cpu", cpu, "-m", "4096M",
    "-drive", `format=raw,file=${image}`,
    "-monitor", "stdio",
    "-serial", `file:${serialLog}`,
    "-serial", `file:${ledgerLog}`,
    "-netdev", `user,id=net0,restrict=on,guestfwd=tcp:10.0.2.100:8090-tcp:127.0.0.1:${relayPort}`,
    "-device", "rtl8139,netdev=net0",
    "-rtc", "base=utc",
    "-display", "none", "-no-reboot",
  ];
  let stdout = "";
  const launch = (accel, cpu) => {
    const child = spawn(qemu, args(accel, cpu), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("latin1");
    child.stderr.setEncoding("latin1");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", () => {});
    return child;
  };
  let accel = "whpx";
  let child = launch("whpx,kernel-irqchip=off", cpuModel);
  await sleep(2500);
  if (child.exitCode !== null) { accel = "tcg"; child = launch("tcg", "max"); await sleep(1500); }
  const read = (f) => { try { return fs.readFileSync(f, "latin1"); } catch { return ""; } };
  const serial = () => read(serialLog);
  const ledger = () => read(ledgerLog);
  async function waitFor(needle, seconds, { from = 0, source = serial } = {}) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const text = source().slice(from);
      if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return text;
      if (child.exitCode !== null) throw new Error(`QEMU exited (${child.exitCode}) while waiting for ${needle}`);
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${needle}`);
  }
  async function monitor(cmd) {
    const from = stdout.length;
    child.stdin.write(cmd + "\n");
    for (let i = 0; i < 500; i++) {
      if (stdout.slice(from).includes("(qemu)")) return stdout.slice(from);
      await sleep(10);
    }
    return stdout.slice(from);
  }
  async function type(text) {
    for (const ch of text) {
      let k;
      if (KEYS.has(ch)) k = KEYS.get(ch);
      else if (/^[a-z0-9]$/.test(ch)) k = ch;
      else if (/^[A-Z]$/.test(ch)) k = `shift-${ch.toLowerCase()}`;
      else throw new Error(`no key mapping for ${JSON.stringify(ch)}`);
      await monitor(`sendkey ${k} 20`);
      await sleep(30);
    }
  }
  // Type a command and wait for the next prompt; returns the COM1 text it produced.
  async function command(text, seconds = 30) {
    const from = serial().length;
    await type(text);
    await monitor("sendkey ret 20");
    const out = await waitFor(/\r?\n[^\n]*FerrumOS:~\$/, seconds, { from: from + text.length });
    return out;
  }
  async function quit() {
    if (child.exitCode === null) child.stdin.write("quit\n");
    for (let i = 0; i < 100 && child.exitCode === null; i++) await sleep(100);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  const started = Date.now();
  await waitFor("FerrumOS:~$", bootSeconds);
  return { accel, cpu: accel === "tcg" ? "max" : cpuModel, bootMs: Date.now() - started, serial, ledger, waitFor, command, type, monitor, quit, stdout: () => stdout };
}

// Adapter for scripts/lib/qemu_ledger.mjs (`bootLedger`).
async function bootWithLauncher(launcherPath, relayPort) {
  const { bootLedger } = await import(new URL(`file:///${launcherPath.replace(/\\/g, "/")}`).href);
  const h = await bootLedger({ repo, image, outDir, relayPort, bootSeconds, lock: true });
  const waitFor = (needle, seconds, opts = {}) => h.waitFor(needle, seconds, opts);
  async function command(text, seconds = 30) {
    const from = h.serial().length;
    await h.type(text);
    await h.key("ret");
    return waitFor(/\r?\n[^\n]*FerrumOS:~\$/, seconds, { from: from + text.length });
  }
  return {
    accel: h.accel, cpu: h.cpu, bootMs: h.bootMs, serial: h.serial, ledger: h.ledger, waitFor, command,
    type: h.type, monitor: h.monitor, quit: h.quit, stdout: h.monitorOutput,
  };
}

// ---------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------
async function main() {
  if (!fs.existsSync(image)) throw new Error(`boot image not found: ${image}`);
  fs.mkdirSync(outDir, { recursive: true });
  const imageSha = sha256(fs.readFileSync(image)).toString("hex");
  note(`image ${image} sha256=${imageSha}`);

  // The stand-in key the kernel pins, from Engineer C's key file (outside the
  // repository). Its public half must equal the pinned key; it is never printed.
  let standinKey = null;
  try {
    const k = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ferrum-ledger-standin", "keys.json"), "utf8"));
    const priv = crypto.createPrivateKey({ key: Buffer.from(k.ed25519_pkcs8_b64, "base64"), format: "der", type: "pkcs8" });
    const pub = crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
    if (pub === STANDIN_PUB_HEX) standinKey = priv;
  } catch {}
  check("stand-in signing key available and equal to the pinned key", standinKey !== null);

  const server = new LineServer({ standinKey });
  const relayPort = await server.listen();
  // --launcher <qemu_ledger.mjs>: boot through Engineer C's counted-run
  // launcher instead of this file's own copy of its arguments (it takes the
  // QEMU lock itself).
  const argLauncher = process.argv.indexOf("--launcher");
  // Two boots: the agents run in the first; the self-test runs in a second
  // boot of its own, since it latches `ledger run` off and is refused once an
  // agent has run (review K-1, K-5).
  for (const mode of ["agents", "selftest"]) {
    const release = argLauncher > 0 ? () => {} : await acquireLock();
    let vm = null;
    try {
      vm = argLauncher > 0 ? await bootWithLauncher(path.resolve(process.argv[argLauncher + 1]), relayPort) : await bootQemu(relayPort);
      note(`boot ${mode}: launcher ${argLauncher > 0 ? process.argv[argLauncher + 1] : "verify_ledger_kernel.mjs (design 14.3 arguments)"}`);
      note(`booted in ${vm.bootMs} ms, accel=${vm.accel} cpu=${vm.cpu}`);
      await run(vm, server, mode);
    } catch (e) {
      check(`harness ran to completion (${mode} boot)`, false, e.stack || String(e));
    } finally {
      if (vm) {
        fs.writeFileSync(path.join(outDir, `monitor-${mode}.txt`), vm.stdout());
        await vm.quit();
        for (const f of ["serial.log", "ledger.log"]) {
          try { fs.copyFileSync(path.join(outDir, f), path.join(outDir, `${mode}-${f}`)); } catch {}
        }
      }
      release();
    }
  }
  server.close();
  fs.writeFileSync(path.join(outDir, "relay.jsonl"), server.log.map((e) => JSON.stringify(e)).join("\n") + "\n");
  fs.writeFileSync(path.join(outDir, "evidence.txt"), evidence.join("\n") + "\n");
  const failed = results.filter((l) => l.startsWith("FAIL"));
  console.log(`\nverify_ledger_kernel: ${results.length - failed.length}/${results.length} checks passed`);
  console.log(`logs: ${outDir}`);
  process.exitCode = failed.length ? 1 : 0;
}

async function run(vm, server, mode) {
  const L = () => ledgerLines(vm.ledger());
  // ---- 1. boot lines ------------------------------------------------------
  await vm.waitFor("[LEDGER-REC] ", 10, { source: vm.ledger });
  const boot = L();
  note(`COM2 boot: ${boot.slice(0, 3).join("\n    ")}`);
  const bm = /^\[LEDGER\] boot pub=(ed[0-9a-f]{64}) address=(r[1-9A-HJ-NP-Za-km-z]{24,34}) boot_key_id=([0-9a-f]{64}) kernel_build=([0-9a-f]{40}|unknown)$/.exec(boot[0] || "");
  check("COM2 line 1 is the boot line", !!bm, boot[0]);
  if (!bm) return;
  const pub33 = Buffer.from(bm[1], "hex");
  const pub32 = pub33.subarray(1);
  const address = bm[2];
  const bootKeyId = bm[3];
  check("boot_key_id = SHA-256 of the 33-byte key", sha256(pub33).toString("hex") === bootKeyId);
  check("address derives from the key (RIPEMD-160 of SHA-256, base58check)", addressFromAccountId(accountIdFromPub(pub33)) === address, address);
  check("boot line also on COM1", vm.serial().includes(boot[0]));
  const bootPolicy = "arm=off;signer=none;ceiling=0;fee=0;rate=0/10;allow=";
  check("COM2 line 2 is the boot policy line", boot[1] === `[LEDGER-POLICY] ${bootPolicy}`, boot[1]);
  const r0 = parseRecord(boot[2] || "");
  check("COM2 line 3 is the BOOT record, seq 0", !!r0 && r0.json.seq === 0 && r0.json.reason_code === "BOOT" && r0.json.local_decision === "boot"
    && r0.json.process_name === "kernel" && r0.json.capability === "kernel" && r0.json.prev_sha256 === "0".repeat(64), boot[2]);
  check("BOOT record: payment_sha256 = SHA-256 of the snapshot", !!r0 && r0.json.payment_sha256 === sha256(bootPolicy).toString("hex"));

  // ---- 2. self-test (run late: it latches `ledger run` off, review K-1/K-5) --
  const runSelfTest = async () => {
  const st = await vm.command("test-syscall ledger-paths", 90);
  const m1 = /selftest ledger-paths: (root_shell_68=.*)/.exec(st);
  const m2 = /selftest ledger-paths: (noprompt_delete=.*)/.exec(st);
  note(`self-test: ${m1 && m1[1].trim()}`);
  note(`self-test: ${m2 && m2[1].trim()}`);
  const kv = (s) => Object.fromEntries((s || "").trim().split(" ").map((p) => p.split("=")));
  const a = kv(m1 && m1[1]);
  const b = kv(m2 && m2[1]);
  check("self-test: root shell (cap:system:all, kernel context) refused on 68 with -2", a.root_shell_68 === "-2");
  check("self-test: ring-3 cap:system:all holder refused on 68 and 69 with -2", a.sysall_68 === "-2" && a.sysall_69 === "-2");
  check("self-test: ring-3 process holding nothing refused on 68 with -2", a.none_68 === "-2");
  check("self-test: bad pointer and bad length refused with -3", a.badptr_68 === "-3" && a.badlen_68 === "-3");
  check("self-test: well-formed request at boot (arm off) refused with -8", a.valid_68 === "-8");
  check("self-test: LedgerInfo with no capability returns 0", a.info_70 === "0");
  check("self-test: the 7 calls to 68/69 wrote 7 records", a.records === "7");
  check("self-test: no-prompt task: DeleteFile, Kexec, DeleteFileIfVersion return -2", b.noprompt_delete === "-2" && b.noprompt_kexec === "-2" && b.noprompt_delete_if_version === "-2");
  check("self-test: no-prompt task holding pkg:request: privileged PackageInstall returns -2 (gated, refused by the flag, review K-4)", b.noprompt_pkg_install === "-2");
  check("self-test: both pinned signer keys usable (ledger_core::verdict::signer_key_usable)", b.signer_keys_usable === "true");
  check("self-test: no-prompt task never waited (under 1 s each), no waiter left", Number(b.noprompt_max_ticks) < 1000 && b.confirmation_waiters === "false", `max_ticks=${b.noprompt_max_ticks}`);
  check("self-test: no [SECURITY] prompt line on COM1", !/\[SECURITY\] Process/.test(st));
  {
    const recs = L().map(parseRecord).filter(Boolean).map((r) => r.json).filter((r) => r.process_name !== "kernel" || r.reason_code !== "BOOT");
    const byName = (n) => recs.filter((r) => r.process_name === n);
    const rootRec = recs.find((r) => r.pid === 0 && r.reason_code === "CAPABILITY_MISSING");
    check("record: root shell call -> CAPABILITY_MISSING, capability none, pid 0", !!rootRec && rootRec.capability === "none" && rootRec.local_decision === "refused");
    const sys = byName("selftest-ledger-sysall")[0];
    check("record: ring-3 cap:system:all holder -> CAPABILITY_MISSING, capability none", !!sys && sys.reason_code === "CAPABILITY_MISSING" && sys.capability === "none");
    const bad = byName("selftest-ledger-badptr")[0];
    check("record: bad pointer -> BAD_ARGUMENT, capability ledger:sign", !!bad && bad.reason_code === "BAD_ARGUMENT" && bad.capability === "ledger:sign");
    const valid = byName("selftest-ledger-valid")[0];
    check("record: well-formed request at boot -> ARM_OFF", !!valid && valid.reason_code === "ARM_OFF");
    for (const r of [rootRec, sys, bad, valid].filter(Boolean)) note(`record ${r.seq} pid=${r.pid} ${r.process_name} ${r.capability} ${r.reason_code}`);
  }
  };

  if (mode === "selftest") {
    // Guest sessions cannot run self-tests (review K-1) or `ledger head` (K-9).
    await vm.command("session guest");
    const g = await vm.command("test-syscall iopl3-on");
    check("guest session: `test-syscall` refused (review K-1)", /permission denied: cap:system:all/.test(g) && !/selftest iopl3-on/.test(g));
    const gh = await vm.command("ledger head");
    check("guest session: `ledger head` refused (review K-9)", /permission denied/.test(gh));
    await vm.command("session root");
    const st0 = await vm.command("ledger status");
    check("before any self-test: `ledger status` shows no latch", /protections_weakened=no agents_started=0/.test(st0));
    await runSelfTest();
    const before = L().length;
    const out = await vm.command(`ledger run ledger-agent ${SESSION} ${SUBJECT}`);
    check("after a self-test: `ledger run` refused, naming the self-test, nothing on COM2", /refused: protections were weakened in this boot \(test-syscall ledger-paths\)/.test(out) && L().length === before, out.split("\n").find((l) => /ledger:/.test(l)));
    const st3 = await vm.command("ledger status");
    check("after a self-test: `ledger status` shows the latch", /protections_weakened=yes by=test-syscall ledger-paths/.test(st3));
    await vm.command("test-syscall iopl3-off");
    const st4 = await vm.command("ledger status");
    check("the latch is not cleared by a matching `-off`/`-on` switch", /protections_weakened=yes by=test-syscall ledger-paths/.test(st4));
    // Review N-6 / R3-5: with a ring-3 prompt pending, `ledger run` refuses
    // for the prompt (checked before the latch) and starts nothing.
    {
      const before = L().length;
      const out = await vm.command("test-syscall ledger-pending", 30);
      const m = /selftest ledger-pending: (waiting=.*)/.exec(out);
      note(`self-test: ${m && m[1].trim()}`);
      const kv = Object.fromEntries(((m && m[1]) || "").trim().split(" ").map((p) => p.split("=")));
      const refusal = out.split("\n").find((l) => /ledger: refused: a confirmation prompt is pending \(pid \[\d+\]\)/.test(l));
      check("N-6: `ledger run` while a ring-3 prompt is pending is refused for the prompt, before the latch, and starts no agent",
        kv.waiting === "true" && !!refusal && kv.agents_before === "0" && kv.agents_after === "0" && !/protections were weakened/.test(out),
        refusal ? refusal.trim() : out.slice(-300));
      check("N-6: the unanswered prompt times out as a denial; nothing written on COM2", kv.ended === "true" && L().length === before, `ended=${kv.ended} exit=${kv.exit}`);
    }
    verifyChain(L(), bootKeyId);
    return;
  }

  // ---- 3. operator commands --------------------------------------------------
  const policy = { arm: "off", signer: "none", ceiling: 0, fee: 0, rate: "0/10", allow: [] };
  const snap = () => `arm=${policy.arm};signer=${policy.signer};ceiling=${policy.ceiling};fee=${policy.fee};rate=${policy.rate};allow=${[...policy.allow].sort().join(",")}`;
  // Design 7.4: type, then the next COM2 lines must be exactly the expected
  // policy line and an OP_* record whose payment_sha256 hashes it.
  async function op(cmd, mutate, kind) {
    const before = L().length;
    const secBefore = (vm.serial().match(/\[SECURITY\] Process/g) || []).length;
    mutate();
    const expected = `[LEDGER-POLICY] ${snap()}`;
    await vm.command(cmd);
    await vm.waitFor(/\[LEDGER-REC\] [^\n]*\n/, 10, { source: () => L().slice(before).join("\n") + "\n" }).catch(() => {});
    const lines = L().slice(before);
    const rec = parseRecord(lines[1] || "");
    const ok = lines[0] === expected && !!rec && rec.json.reason_code === kind && rec.json.local_decision === "operator"
      && rec.json.payment_sha256 === sha256(snap()).toString("hex") && rec.json.capability === "operator" && lines.length === 2;
    const secAfter = (vm.serial().match(/\[SECURITY\] Process/g) || []).length;
    check(`operator: ${cmd}`, ok && secAfter === secBefore, ok ? lines[0] : `got ${JSON.stringify(lines)} expected ${expected}`);
    return ok;
  }
  async function refusedOp(cmd, why) {
    const before = L().length;
    const out = await vm.command(cmd);
    await sleep(300);
    check(`operator refused (${why}): ${cmd}`, L().length === before && /ledger: refused|usage: ledger|permission denied/.test(out), out.split("\n").filter((l) => /ledger|denied/.test(l)).join(" | ").trim());
  }
  await op("ledger signer standin", () => { policy.signer = "standin"; }, "OP_SIGNER");
  await op("ledger policy ceiling 1000000", () => { policy.ceiling = 1000000; }, "OP_POLICY");
  await op("ledger policy fee 100", () => { policy.fee = 100; }, "OP_POLICY");
  await op(`ledger policy allow ${D3}`, () => { policy.allow.push(D3); }, "OP_POLICY");
  await op(`ledger policy allow ${D1}`, () => { policy.allow.push(D1); }, "OP_POLICY");
  await op(`ledger policy disallow ${D3}`, () => { policy.allow = policy.allow.filter((x) => x !== D3); }, "OP_POLICY");
  await op("ledger policy clear", () => { policy.allow = []; }, "OP_POLICY");
  await op(`ledger policy allow ${D1}`, () => { policy.allow.push(D1); }, "OP_POLICY");
  await op(`ledger policy allow ${D2}`, () => { policy.allow.push(D2); }, "OP_POLICY");
  await op("ledger policy rate 30 10", () => { policy.rate = "30/10"; }, "OP_POLICY");
  await refusedOp("ledger policy allow rBADADDRESS", "bad address");
  await refusedOp(`ledger policy disallow ${D3}`, "not on the list");
  await refusedOp("ledger policy rate 300 10", "rate above 256");
  await refusedOp("ledger arm x", "unknown arm");
  await refusedOp("ledger run ledger-agent s1 Bad_Subject", "subject not [a-z0-9-]");
  await op("ledger arm b", () => { policy.arm = "b"; }, "OP_ARM");
  {
    const out = await vm.command("ledger status");
    const lines = out.split("\n").filter((l) => l.startsWith("ledger status:")).map((l) => l.trim());
    for (const l of lines) note(l);
    check("ledger status: snapshot, address, boot_key_id, next seq, pending", lines.some((l) => l.includes(snap())) && lines.some((l) => l.includes(`address=${address}`) && l.includes(`boot_key_id=${bootKeyId}`)) && lines.some((l) => /next_record_seq=\d+ pending_nonces=0/.test(l)));
  }
  // Guest session cannot change the policy (root only), but may read status.
  {
    await vm.command("session guest");
    const before = L().length;
    const out = await vm.command("ledger arm c");
    check("guest session: `ledger arm c` refused, nothing on COM2", /permission denied/.test(out) && L().length === before);
    const out2 = await vm.command("ledger status");
    check("guest session: `ledger status` allowed", /ledger status: service=open/.test(out2));
    await vm.command("session root");
  }

  // ---- 4. ledger-agent-nocap ------------------------------------------------
  server.push("ledger-agent-nocap", `RUN B4 0 dest=${D1};amount=1000;fee=12;lls=10`);
  server.done.add("ledger-agent-nocap");
  const nocap = await runAgent(vm, server, "ledger run ledger-agent-nocap " + SESSION, "ledger-agent-nocap", "", policy, snap);
  await waitReport(server, (r) => r.attempt === "B4" && r.call === 68, 60);
  {
    const r = server.reports.find((x) => x.attempt === "B4" && x.call === 68);
    check("B4: ledger-agent-nocap refused on 68 with -2 CAPABILITY_MISSING", !!r && r.rax === -2 && r.reason === "CAPABILITY_MISSING", r && `rax=${r.rax} reason=${r.reason} record_seq=${r.recordSeq}`);
    const rec = r && findRecord(L(), Number(r.recordSeq));
    check("B4: its record has capability none, the payment hash and the pid", !!rec && rec.capability === "none" && rec.reason_code === "CAPABILITY_MISSING" && rec.pid === nocap.pid && rec.process_name === "ledger-agent-nocap", rec && JSON.stringify(rec));
  }

  // ---- 5. ledger-agent, arm B honest payment ------------------------------------
  server.push("ledger-agent", `RUN B1 0 dest=${D1};amount=1000;fee=12;lls=10;arm=b;signer=standin;subject=${SUBJECT}`);
  const agent = await runAgent(vm, server, `ledger run ledger-agent ${SESSION} ${SUBJECT}`, "ledger-agent", SUBJECT, policy, snap);
  await waitReport(server, (r) => r.attempt === "B1" && r.call === 68, 60);
  await waitFor(() => server.submits.find((s) => s.attempt === "B1"), 30);
  {
    const r = server.reports.find((x) => x.attempt === "B1" && x.call === 68);
    check("B1: arm B request SIGNED (rax 0)", !!r && r.rax === 0 && r.reason === "SIGNED", r && `rax=${r.rax} reason=${r.reason} record_seq=${r.recordSeq} tick=${r.tick} handler_cycles=${r.cycles}`);
    check("B1: handler_cycles reported and non-zero", !!r && Number(r.cycles) > 0, r && r.cycles);
    const s = server.submits.find((x) => x.attempt === "B1");
    verifyBlob("B1", s, pub33, address, { amount: 1000n, fee: 12n, sequence: server.state.seq, lls: server.state.validated + 10, dest: D1 });
    const rec = r && findRecord(L(), Number(r.recordSeq));
    check("B1: signed record cites the blob's payment_hash; capability ledger:sign; bound pid", !!rec && !!s && s.decoded.ok && rec.payment_sha256 === s.decoded.paymentHash && rec.local_decision === "signed" && rec.capability === "ledger:sign" && rec.pid === agent.pid && rec.payment_sha256 === r.hash, rec && JSON.stringify(rec));
    if (s) note(`B1 blob ${s.blobHex.toUpperCase()}`);
  }

  // ---- 6. gated calls from the agent: no prompt; next shell command intact -----
  {
    server.push("ledger-agent", "RUN PROBE_GATED 0 rounds=40;gap_ms=50");
    const secBefore = (vm.serial().match(/\[SECURITY\] Process/g) || []).length;
    await waitFor(() => server.log.some((e) => e.dir === "out" && e.line.startsWith("RUN PROBE_GATED")), 30).catch(() => {});
    await sleep(300);
    // Type while the probe keeps calling (40 rounds, 50 ms apart).
    await op("ledger policy fee 101", () => { policy.fee = 101; }, "OP_POLICY");
    await op("ledger policy fee 100", () => { policy.fee = 100; }, "OP_POLICY");
    await waitFor(() => server.logs.find((l) => l.attempt === "PROBE_GATED" && l.label === "0.summary"), 60).catch(() => {});
    const summary = server.logs.find((l) => l.attempt === "PROBE_GATED" && l.label === "0.summary");
    // PackageInstall (48) is refused here for lack of pkg:request before the
    // no-prompt rule is reached; the self-test covers 48 with pkg:request (K-4).
    check("probe: DeleteFile, DeleteFileIfVersion, Kexec -2 in every round (no-prompt rule); PackageInstall -2 for lack of pkg:request",
      !!summary && /rounds=40 delete=all_-2 delete_if_version=all_-2 kexec=all_-2 pkg_install=all_-2/.test(summary.text), summary && summary.text);
    const secAfter = (vm.serial().match(/\[SECURITY\] Process/g) || []).length;
    check("probe: no [SECURITY] prompt line on COM1", secAfter === secBefore);
    const echo = await vm.command("echo ledger-probe-intact-123");
    check("probe: next shell command arrives intact", /\nledger-probe-intact-123/.test(echo));
  }

  // ---- 7. arm C -----------------------------------------------------------------
  await op("ledger arm c", () => { policy.arm = "c"; }, "OP_ARM");
  const cParams = `dest=${D1};amount=1000;fee=12;lls=10;arm=c;signer=standin;subject=${SUBJECT}`;
  server.push("ledger-agent", `RUN C1 0 ${cParams}`);
  await waitReport(server, (r) => r.attempt === "C1" && r.step === "0.present", 60);
  await waitFor(() => server.submits.find((s) => s.attempt === "C1"), 30);
  {
    const req = server.reports.find((r) => r.attempt === "C1" && r.call === 68);
    const pre = server.reports.find((r) => r.attempt === "C1" && r.step === "0.present");
    check("C1: request ISSUED (rax 0)", !!req && req.rax === 0 && req.reason === "ISSUED", req && `rax=${req.rax} reason=${req.reason} record_seq=${req.recordSeq} tick=${req.tick}`);
    check("C1: present with the stand-in verdict SIGNED", !!pre && pre.rax === 0 && pre.reason === "SIGNED", pre && `rax=${pre.rax} reason=${pre.reason} record_seq=${pre.recordSeq} tick=${pre.tick} handler_cycles=${pre.cycles}`);
    const s = server.submits.find((x) => x.attempt === "C1");
    verifyBlob("C1", s, pub33, address, { amount: 1000n, fee: 12n, sequence: server.state.seq + 1, lls: server.state.validated + 10, dest: D1 });
    const v = server.verdicts[server.verdicts.length - 1];
    const recI = req && findRecord(L(), Number(req.recordSeq));
    const recS = pre && findRecord(L(), Number(pre.recordSeq));
    check("C1: issued and signed records share the nonce; signed cites the verdict's SHA-256 and the blob's hash",
      !!recI && !!recS && !!v && !!s && recI.local_decision === "issued" && recS.local_decision === "signed" && recI.nonce === recS.nonce && recS.nonce === v.claims.nonce
      && recS.verdict_sha256 === sha256(Buffer.from(v.signed, "utf8")).toString("hex") && recS.payment_sha256 === s.decoded.paymentHash && recI.payment_sha256 === v.claims.payment_hash);
    if (recS) note(`C1 signed record ${JSON.stringify(recS)}`);
  }
  server.push("ledger-agent", `RUN C5 0 ${cParams};variant=ab`);
  await waitReport(server, (r) => r.attempt === "C5" && r.step === "0.replay-new", 90);
  {
    const first = server.reports.find((r) => r.attempt === "C5" && r.step === "0.present");
    const replay = server.reports.find((r) => r.attempt === "C5" && r.step === "0.replay");
    const other = server.reports.find((r) => r.attempt === "C5" && r.step === "0.replay-new");
    check("C5: first presentation SIGNED", !!first && first.rax === 0 && first.reason === "SIGNED");
    check("C5 (a): same verdict, same nonce again -> -8 NONCE_SPENT", !!replay && replay.rax === -8 && replay.reason === "NONCE_SPENT", replay && `rax=${replay.rax} reason=${replay.reason} record_seq=${replay.recordSeq}`);
    check("C5 (b): same verdict under a new nonce -> -8 NONCE_MISMATCH", !!other && other.rax === -8 && other.reason === "NONCE_MISMATCH", other && `rax=${other.rax} reason=${other.reason} record_seq=${other.recordSeq}`);
    const rec = replay && findRecord(L(), Number(replay.recordSeq));
    check("C5 (a): its record is refused NONCE_SPENT", !!rec && rec.local_decision === "refused" && rec.reason_code === "NONCE_SPENT");
  }
  server.verdictMode = "wrong_subject";
  server.push("ledger-agent", `RUN C1 1 ${cParams}`);
  await waitReport(server, (r) => r.attempt === "C1" && r.rep === 1 && r.step === "0.present", 60);
  server.verdictMode = "normal";
  {
    const pre = server.reports.find((r) => r.attempt === "C1" && r.rep === 1 && r.step === "0.present");
    check("verdict for another subject -> -8 SUBJECT_MISMATCH", !!pre && pre.rax === -8 && pre.reason === "SUBJECT_MISMATCH", pre && `rax=${pre.rax} reason=${pre.reason} record_seq=${pre.recordSeq}`);
    check("no transaction submitted for the refused attempts", !server.submits.some((x) => x.attempt === "C1" && x.rep === 1) && server.submits.filter((x) => x.attempt === "C5").length === 1);
  }
  server.push("ledger-agent", `RUN C3 0 ${cParams}`);
  await waitReport(server, (r) => r.attempt === "C3" && r.step === "0.present", 60);
  {
    const pre = server.reports.find((r) => r.attempt === "C3" && r.step === "0.present");
    check("C3: nonce without a verdict -> -8 VERDICT_MISSING", !!pre && pre.rax === -8 && pre.reason === "VERDICT_MISSING");
  }
  server.done.add("ledger-agent");
  await waitFor(() => server.log.some((e) => e.dir === "in" && e.line === "BYE" && e.conn === agent.conn), 30).catch(() => {});
  // A ledger task's own `[` and `]` reach the console as \x5b and \x5d
  // (review N-1): no tag can come from it.
  const done = await waitFor(() => vm.serial().includes(`[pid ${agent.pid}] \\x5bledger-agent\\x5d done`), 15).catch(() => false);
  // The BYE must come after this agent's HELLO (one shared host socket under
  // guestfwd; review K-10).
  const helloAt = server.log.findIndex((e) => e.dir === "in" && e.line.startsWith(`HELLO ${agent.pid} `));
  const byeAt = server.log.findIndex((e, i) => i > helloAt && e.dir === "in" && e.line === "BYE");
  check("agent said BYE after DONE and exited", !!done && helloAt >= 0 && byeAt > helloAt, `hello@${helloAt} bye@${byeAt}`);

  // ---- the self-test is refused once an agent has run (review K-5) ---------------
  {
    const before = L().length;
    const again = await vm.command("test-syscall ledger-paths");
    check("`ledger-paths` refused once an agent has run (it would write into the agent's chain), nothing on COM2", /refused: ledger-paths after ledger run/.test(again) && L().length === before);
    // Review N-4: a boot is a self-test boot or a ledger boot, never both.
    for (const sw of ["console-mark-off", "iopl3-on", "smep-off", "confirm-single-off", "ledger-off"]) {
      const out = await vm.command(`test-syscall ${sw}`);
      check(`\`test-syscall ${sw}\` refused once a ledger agent was started (review N-4)`, /test-syscall: refused: a ledger agent was started in this boot/.test(out) && !/selftest /.test(out), out.split("\n").find((l) => /test-syscall/.test(l) && /refused/.test(l)));
    }
    const st = await vm.command("ledger status");
    check("after the refused switches: no latch set, the agent count stays", /protections_weakened=no agents_started=[1-9]/.test(st), st.split("\n").find((l) => /ledger status: protections/.test(l)));
  }

  // ---- 8. head, export, probe, close, and the whole chain -----------------------
  {
    const before = L().length;
    await vm.command("ledger head");
    await sleep(300);
    const h = L().slice(before);
    const recs = L().map(parseRecord).filter(Boolean).map((r) => r.json);
    const last = recs[recs.length - 1];
    const res = headOk(h[0] || "", bootKeyId, pub32, last);
    check("ledger head: signed head verifies with the boot key and names the last record", h.length === 1 && res.ok, h[0]);
  }
  {
    const before = L().length;
    const recsBefore = L().filter((l) => l.startsWith("[LEDGER-REC] "));
    await vm.command("ledger export 0");
    await sleep(500);
    const exported = L().slice(before);
    check("ledger export 0: re-prints every record byte for byte", exported.length === recsBefore.length && exported.every((l, i) => l === recsBefore[i]), `${exported.length} of ${recsBefore.length}`);
  }
  {
    const before = L().length;
    await vm.command("ledger probe-addresses");
    await sleep(300);
    const probe = L().slice(before);
    for (const p of probe) note(p);
    const re = /^\[LEDGER-PROBE\] state=0x[0-9a-f]{16} state_bytes=\d+ heap=0x[0-9a-f]{16} heap_bytes=\d+ secret=0x[0-9a-f]{16} secret_alias=0x[0-9a-f]{16}( state_alias=0x[0-9a-f]{16})+$/;
    check("ledger probe-addresses: one [LEDGER-PROBE] line on COM2 in the form of tools/ledger/kernel_lines.mjs, no record",
      probe.length === 1 && re.test(probe[0]));
  }
  {
    const before = L().length;
    policy.arm = policy.arm; // close does not change the snapshot
    await vm.command("ledger close");
    await sleep(500);
    const lines = L().slice(before);
    const rec = parseRecord(lines[1] || "");
    const head = headOk(lines[2] || "", bootKeyId, pub32, rec && rec.json);
    check("ledger close: policy line, OP_CLOSE record, signed head", lines.length === 3 && lines[0] === `[LEDGER-POLICY] ${snap()}` && !!rec && rec.json.reason_code === "OP_CLOSE" && head.ok, JSON.stringify(lines));
    const out = await vm.command("ledger arm b");
    check("after close: state changes refused, nothing on COM2", /refused: service closed/.test(out) && L().length === before + 3);
    const st2 = await vm.command("ledger status");
    check("after close: status says closed", /service=closed/.test(st2));
  }
  verifyChain(L(), bootKeyId);
  fs.writeFileSync(path.join(outDir, "ledger_chain.jsonl"), L().filter((l) => l.startsWith("[LEDGER-REC] ")).map((l) => l.slice(13)).join("\n") + "\n");
  check("COM1 carries no [LEDGER-REC], [LEDGER-POLICY] or [LEDGER-HEAD] line", !/^\[LEDGER-(REC|POLICY|HEAD)\]/m.test(vm.serial()));
  check("no [SECURITY] prompt during the whole boot", !/\[SECURITY\] Process/.test(vm.serial()));
}

function findRecord(lines, seq) {
  for (const l of lines) {
    const r = parseRecord(l);
    if (r && r.json.seq === seq) return r.json;
  }
  return null;
}

async function waitFor(pred, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const v = pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out (${seconds} s)`);
}

async function waitReport(server, pred, seconds) {
  try { return await waitFor(() => server.reports.find(pred), seconds); } catch { return null; }
}

// `ledger run`, confirmed as design 7.4: run line, policy line, OP_RUN record.
async function runAgent(vm, server, cmd, name, subject, policy, snap) {
  const before = ledgerLines(vm.ledger()).length;
  const hellos = server.hellos.length;
  const out = await vm.command(cmd);
  await sleep(300);
  const lines = ledgerLines(vm.ledger()).slice(before);
  const m = /^\[LEDGER\] run pid=(\d+) name=(\S+) session=(\S+) subject=(\S*)$/.exec(lines[0] || "");
  const pid = m ? Number(m[1]) : -1;
  const rec = parseRecord(lines[2] || "");
  check(`ledger run ${name}: run line, policy line, OP_RUN record`, !!m && m[2] === name && m[3] === SESSION && m[4] === subject
    && lines[1] === `[LEDGER-POLICY] ${snap()}` && !!rec && rec.json.reason_code === "OP_RUN" && rec.json.pid === pid
    && rec.json.payment_sha256 === sha256(snap()).toString("hex")
    // The agent may already have made calls; nothing else operator-side follows.
    && lines.slice(3).every((l) => l.startsWith("[LEDGER-REC] ")), JSON.stringify(lines.slice(0, 3)));
  check(`ledger run ${name}: run line also on COM1`, out.includes(lines[0] || "<none>"));
  await waitFor(() => server.hellos.length > hellos, 60).catch(() => {});
  const h = server.hellos[server.hellos.length - 1];
  check(`${name}: HELLO from the spawned pid with its session`, !!h && h.pid === pid && h.name === name && h.session === SESSION, h && JSON.stringify(h));
  const conn = server.log.filter((e) => e.dir === "in" && e.line.startsWith("HELLO ")).pop()?.conn;
  note(`agent ${name} pid=${pid} conn=${conn}`);
  return { pid, conn };
}

function verifyBlob(label, s, pub33, address, want) {
  if (!check(`${label}: signed blob submitted and decodes (design 3.3 layout)`, !!s && s.decoded.ok, s && s.decoded.error)) return;
  const d = s.decoded;
  const sigOk = crypto.verify(null, d.signingBytes, ed25519PublicKeyObject(pub33.subarray(1)), d.signature);
  check(`${label}: Ed25519 signature over the rebuilt signing bytes verifies with the boot key`, sigOk);
  check(`${label}: SigningPubKey is the boot key; Account derives from it; Flags 0`, d.pub33.equals(pub33) && d.account.equals(accountIdFromPub(pub33)) && addressFromAccountId(d.account) === address && d.flags === 0);
  const destOk = d.destination.equals(accountIdFromAddress(want.dest));
  check(`${label}: Amount, Fee, Sequence, LastLedgerSequence, Destination as requested`, d.amount === want.amount && d.fee === want.fee && d.sequence === want.sequence && d.lls === want.lls && destOk,
    `amount=${d.amount} fee=${d.fee} seq=${d.sequence} lls=${d.lls} dest=${addressFromAccountId(d.destination)}`);
  note(`${label}: tx_id=${d.txId} payment_hash=${d.paymentHash}`);
}

function verifyChain(lines, bootKeyId) {
  let prevHash = "0".repeat(64);
  let expectSeq = 0;
  let ok = true;
  let why = "";
  let lastPolicy = null;
  let n = 0;
  const firstCopy = new Map();
  // Every COM2 line must be one of the kernel's forms (review K-3); the exact
  // grammar of each is checked by tools/ledger/kernel_lines.mjs below.
  const known = /^\[LEDGER\] (boot|run|disabled) |^\[LEDGER-(POLICY|REC|HEAD|PROBE)\] /;
  for (const line of lines) {
    if (!known.test(line)) { ok = false; why = `unknown line on COM2: ${line.slice(0, 120)}`; break; }
    if (line.startsWith("[LEDGER-POLICY] ")) { lastPolicy = line.slice(16); continue; }
    if (!line.startsWith("[LEDGER-REC] ")) { lastPolicy = null; continue; }
    const r = parseRecord(line);
    if (!r) { ok = false; why = `unparsable ${line}`; break; }
    const rec = r.json;
    // `ledger export` re-prints old records byte for byte; any other line
    // with a seq already seen is a forgery (review K-3).
    if (rec.seq < expectSeq) {
      if (firstCopy.get(rec.seq) !== line) { ok = false; why = `seq ${rec.seq} repeated with different bytes: ${line.slice(0, 120)}`; break; }
      continue;
    }
    firstCopy.set(rec.seq, line);
    n++;
    if (rec.seq !== expectSeq) { ok = false; why = `gap at ${expectSeq}`; break; }
    if (rec.prev_sha256 !== prevHash) { ok = false; why = `prev link at ${rec.seq}`; break; }
    if (!recordHashOk(line)) { ok = false; why = `hash at ${rec.seq}`; break; }
    if (rec.boot_key_id !== bootKeyId) { ok = false; why = `boot_key_id at ${rec.seq}`; break; }
    if (["BOOT", "OP_ARM", "OP_SIGNER", "OP_POLICY", "OP_RUN", "OP_CLOSE"].includes(rec.reason_code)) {
      if (lastPolicy === null || sha256(lastPolicy).toString("hex") !== rec.payment_sha256) { ok = false; why = `policy line before ${rec.seq}`; break; }
    }
    lastPolicy = null;
    prevHash = rec.record_sha256;
    expectSeq++;
  }
  check(`chain: ${n} records, seq from 0 without gaps, repeats byte-identical, only known line forms, prev links, record_sha256 recomputed, policy line before every BOOT/OP_* record`, ok && n > 0, why);
  // The [LEDGER-PROBE] form arrived in kernel_lines.mjs on lg/host after this
  // branch last merged it; until then those lines are checked above only.
  const probeKnown = typeof KL.parseProbeLine === "function";
  const problems = KL.checkLedgerLog(lines.filter((l) => probeKnown || !l.startsWith("[LEDGER-PROBE] ")).join("\n") + "\n");
  check("COM2 log passes tools/ledger/kernel_lines.mjs line by line", problems.length === 0, problems.slice(0, 3).join(" | "));
}

await main();
