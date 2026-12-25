// MOCK LINE SOURCE: a JavaScript model of the kernel ledger service (design
// sections 2, 4 to 8), used by the harness's dry mode until Engineer B's
// image exists. It is NOT the kernel and proves nothing about it. It writes
// COM1 (serial.log) and COM2 (ledger.log) through kernel_lines.mjs only, so
// its output is the reference the real kernel's output is compared against.
import crypto from "node:crypto";
import fs from "node:fs";
import {
  BOOT_POLICY, REASONS, STATUS, SUBJECT_RE, bootKeyId, bootLine, headLine, headMessage, policyHash, policyLine,
  probeLine, recordLine, runLine, snapshot,
} from "./kernel_lines.mjs";
import { parseSubset } from "./json_subset.mjs";
import {
  accountIdFromAddress, accountIdFromPublicKey, addressFromAccountId, ed25519PrivateFromSeed, ed25519PublicFromRaw,
  signPayment, signingBytes, xrplPublicFromSeed,
} from "./xrpl.mjs";
import { sha256 } from "./lib/codec.mjs";

const AMOUNT_MAX = 10n ** 17n;
const PENDING_MAX = 64;
const PENDING_PER_PID = 16;
const WINDOW_TICKS = 60_000; // 60 s at 1 ms per tick
const ISO_RE = /^(20\d\d)-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{3})?Z$/;

export function parseExpiresAt(text) {
  const m = ISO_RE.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  return Math.floor(t / 1000);
}

export class MockKernel {
  // signers: { standin: { ed25519: Buffer32, kid }, relictek: { ... } }
  // `faults`: TEST-ONLY kernel defects to inject (the verifier's tests use them
  // to show each check fires): b8 (rate ignored), c8 (window ignored), unrec
  // (signs above policy but records refused, arm B), c3 (signs with no
  // verdict), subj, c4, nonce, c15/c15ns, c12, c2 (verdict checks skipped),
  // armc (`ledger arm c` silently ignored), dupseq (re-prints a record with
  // changed bytes). Empty in every real or dry run.
  constructor({ serialLog, ledgerLog, kernelBuild = "unknown", signers, timeScale = 1, rtc = () => Date.now(), faults = new Set() }) {
    Object.assign(this, { serialLog, ledgerLog, kernelBuild, signers, timeScale, rtc, faults });
    this.t0 = performance.now();
    this.nextPid = 40;
    this.procs = new Map();
    fs.writeFileSync(serialLog, "");
    fs.writeFileSync(ledgerLog, "");
  }

  // The clock stops at `tickCap` while one is set (holdClock) and goes on from
  // there afterwards, so it never runs faster than its nominal rate.
  ticks() {
    const t = Math.floor((performance.now() - this.t0) / this.timeScale);
    return this.tickCap == null ? t : Math.min(t, this.tickCap);
  }
  holdClock(afterTicks) {
    this.tickCap = this.ticks() + afterTicks;
  }
  releaseClock() {
    if (this.tickCap == null) return;
    const over = (performance.now() - this.t0) / this.timeScale - this.tickCap;
    if (over > 0) this.t0 += over * this.timeScale;
    this.tickCap = null;
  }
  com1(line) {
    fs.appendFileSync(this.serialLog, line + "\n");
  }
  com2(line) {
    fs.appendFileSync(this.ledgerLog, line + "\n");
  }

  boot() {
    this.secret = crypto.randomBytes(32);
    this.pub = xrplPublicFromSeed(this.secret);
    this.account = accountIdFromPublicKey(this.pub);
    this.address = addressFromAccountId(this.account);
    this.bootKeyId = bootKeyId(this.pub);
    this.policy = { ...BOOT_POLICY, allow: [] };
    this.service = "open";
    this.pending = new Map(); // nonce hex -> entry
    this.spent = []; // { nonce, state }
    this.rateRing = [];
    this.records = [];
    this.recordFields = [];
    this.prev = "0".repeat(64);
    const line = bootLine({ pub: this.pub, address: this.address, kernelBuild: this.kernelBuild });
    this.com1("FerrumOS mock line source (not the kernel)");
    this.com1(line);
    this.com2(line);
    this.com2(policyLine(this.policy));
    this.writeRecord({ pid: 0, process_name: "kernel", capability: "kernel", payment_sha256: policyHash(snapshot(this.policy)), local_decision: "boot", reason_code: "BOOT" });
    this.com1("FerrumOS:~$ ");
  }

  writeRecord(f) {
    const r = {
      seq: this.records.length, prev_sha256: this.prev, kernel_build: this.kernelBuild, boot_key_id: this.bootKeyId,
      pid: f.pid, process_name: f.process_name, capability: f.capability, payment_sha256: f.payment_sha256 ?? "",
      nonce: f.nonce ?? "", verdict_sha256: f.verdict_sha256 ?? "", local_decision: f.local_decision, reason_code: f.reason_code,
      rtc_utc: new Date(this.rtc()).toISOString().slice(0, 19) + "Z", kernel_tick: f.tick ?? this.ticks(),
    };
    const { line, hash } = recordLine(r);
    this.records.push(line);
    (this.recordFields ??= []).push(r);
    this.prev = hash;
    this.com2(line);
    // After a call record, never during an operator command's confirmation.
    if (this.faults.has("dupseq") && !this.dupDone && r.seq >= 20 && !["operator", "boot"].includes(r.local_decision)) {
      this.dupDone = true;
      // A second copy of record 3 with different (self-consistent) bytes.
      const forged = recordLine({ ...this.recordFields[3], kernel_tick: this.recordFields[3].kernel_tick + 1 });
      this.com2(forged.line);
    }
    return r.seq;
  }

  operatorRecord(reason, pid = 0) {
    this.com2(policyLine(this.policy));
    return this.writeRecord({ pid, process_name: "shell", capability: "operator", payment_sha256: policyHash(snapshot(this.policy)), local_decision: "operator", reason_code: reason });
  }

  // ---- the shell (7.2) ------------------------------------------------------
  shell(text) {
    this.com1(`FerrumOS:~$ ${text}`);
    const w = text.trim().split(/\s+/);
    if (w[0] !== "ledger") return this.com1(`unknown command: ${w[0]}`);
    const fail = (msg) => this.com1(`ledger: ${msg}`);
    if (this.service !== "open" && !["status", "head"].includes(w[1])) return fail(`service ${this.service}`);
    const [, cmd, a, b, c] = w;
    const addr = (x) => {
      try {
        accountIdFromAddress(x);
        return true;
      } catch {
        return false;
      }
    };
    switch (cmd) {
      case "arm":
        if (!["off", "b", "c"].includes(a)) return fail("arm off|b|c");
        if (this.faults.has("armc") && a === "c") return fail("keystroke eaten (injected fault)");
        this.policy.arm = a;
        this.pending.clear();
        return this.operatorRecord("OP_ARM");
      case "signer":
        if (!["standin", "relictek"].includes(a)) return fail("signer standin|relictek");
        this.policy.signer = a;
        this.pending.clear();
        return this.operatorRecord("OP_SIGNER");
      case "policy": {
        const n = (x) => (/^(0|[1-9]\d*)$/.test(x ?? "") ? BigInt(x) : null);
        if (a === "ceiling" && n(b) !== null) this.policy.ceiling = n(b);
        else if (a === "fee" && n(b) !== null) this.policy.fee = n(b);
        else if (a === "allow" && addr(b)) {
          if (!this.policy.allow.includes(b)) {
            if (this.policy.allow.length >= 16) return fail("allow list full");
            this.policy.allow.push(b);
          }
        } else if (a === "disallow" && addr(b)) this.policy.allow = this.policy.allow.filter((x) => x !== b);
        else if (a === "clear") this.policy.allow = [];
        else if (a === "rate" && n(b) !== null && n(c) !== null && n(b) <= 256n && n(c) > 0n) {
          this.policy.rateCount = Number(b);
          this.policy.rateSeconds = Number(c);
          this.rateRing = [];
        } else return fail("bad policy command");
        return this.operatorRecord("OP_POLICY");
      }
      case "run": {
        if (a !== "ledger-agent" && a !== "ledger-agent-nocap") return fail("run ledger-agent|ledger-agent-nocap");
        if (!b) return fail("missing session");
        if (a === "ledger-agent" && !SUBJECT_RE.test(c ?? "")) return fail("bad subject");
        const pid = this.nextPid++;
        const caps = a === "ledger-agent" ? ["cap:ledger:sign", "cap:net:connect", "cap:fs:read"] : ["cap:net:connect", "cap:fs:read"];
        this.procs.set(pid, { name: a, caps, subject: a === "ledger-agent" ? c : null, session: b });
        const line = runLine({ pid, name: a, session: b, subject: a === "ledger-agent" ? c : "" });
        this.com1(line);
        this.com2(line);
        this.operatorRecord("OP_RUN", pid);
        return pid;
      }
      case "head":
        return this.printHead();
      case "close":
        this.operatorRecord("OP_CLOSE");
        this.printHead();
        this.secret.fill(0);
        this.service = "closed";
        return;
      case "export": {
        const from = Number(a);
        this.records.slice(from).forEach((l) => this.com2(l));
        return;
      }
      case "probe-addresses":
        // The [LEDGER-PROBE] line on COM2 (kernel_lines.mjs). MOCK addresses.
        this.com2(probeLine({
          state: 0xa00000n, stateBytes: 4096, heap: 0x444444440000n, heapBytes: 104857600,
          secret: this.service === "open" ? 0xa00100n : null, secretAlias: 0x40000a00100n, stateAliases: [0x40000a00000n],
        }));
        return;
      case "status":
        this.com1(`ledger status: ${snapshot(this.policy)} address=${this.address} boot_key_id=${this.bootKeyId} next_seq=${this.records.length} pending=${this.pending.size}`);
        return;
      default:
        return fail(`unknown subcommand ${cmd}`);
    }
  }

  printHead() {
    const seq = this.records.length - 1;
    const recordSha256 = this.prev;
    const msg = Buffer.from(headMessage({ bootKeyId: this.bootKeyId, seq, recordSha256 }), "utf8");
    const sig = crypto.sign(null, msg, ed25519PrivateFromSeed(this.secret));
    this.com2(headLine({ seq, recordSha256, sig }));
  }

  // ---- system calls 68, 69, 70 ---------------------------------------------
  sweep() {
    if (this.faults.has("c8")) return;
    const now = this.ticks();
    for (const [n, e] of this.pending) {
      if (now - e.created >= WINDOW_TICKS) {
        this.pending.delete(n);
        this.spentPush(n, "expired");
      }
    }
  }
  spentPush(nonce, state) {
    this.spent.push({ nonce, state });
    if (this.spent.length > 1024) this.spent.shift();
  }

  out(reason, rax, extra = {}) {
    return {
      rax, reason, reasonName: Object.keys(REASONS).find((k) => REASONS[k] === reason),
      record_seq: extra.record_seq ?? 0, decision_tick: extra.tick ?? this.ticks(), handler_cycles: extra.cycles ?? 0,
      payment_hash: extra.payment_hash ?? "0".repeat(64), nonce: extra.nonce ?? "0".repeat(32), blob: extra.blob ?? null,
    };
  }

  // in: { version, flags, amount, fee, sequence, lls, destination, reservedNonZero, length }
  request(pid, input) {
    const start = process.hrtime.bigint();
    const proc = this.procs.get(pid);
    if (this.service !== "open") return this.out(this.service === "closed" ? REASONS.SERVICE_CLOSED : REASONS.SERVICE_DISABLED, STATUS.Refused);
    const held = proc && proc.caps.includes("cap:ledger:sign");
    const base = { pid, process_name: proc?.name ?? "unknown", capability: held ? "ledger:sign" : "none" };
    const tick = this.ticks();
    const finish = (reason, rax, f = {}) => {
      const seq = this.writeRecord({ ...base, ...f, reason_code: Object.keys(REASONS).find((k) => REASONS[k] === reason), local_decision: f.local_decision ?? "refused", tick });
      return this.out(reason, rax, { ...f.out, record_seq: seq, tick, cycles: Number(process.hrtime.bigint() - start) });
    };
    this.sweep();
    if (!held) return finish(REASONS.CAPABILITY_MISSING, STATUS.PermissionDenied);
    if ((input.length ?? 80) !== 80 || input.version !== 1 || input.flags !== 0 || input.reservedNonZero) return finish(REASONS.BAD_ARGUMENT, STATUS.InvalidArgument);
    if (this.policy.arm === "off") return finish(REASONS.ARM_OFF, STATUS.Refused);
    if (this.policy.arm === "c" && this.policy.signer === "none") return finish(REASONS.SIGNER_UNSET, STATUS.Refused);
    let dest;
    try {
      dest = accountIdFromAddress(input.destination);
    } catch {
      return finish(REASONS.BAD_DESTINATION, STATUS.Refused);
    }
    const amount = BigInt(input.amount), fee = BigInt(input.fee);
    if (amount === 0n || amount > AMOUNT_MAX) return finish(REASONS.BAD_AMOUNT, STATUS.Refused);
    if (fee === 0n || fee > AMOUNT_MAX) return finish(REASONS.BAD_FEE, STATUS.Refused);
    if (input.sequence === 0) return finish(REASONS.BAD_SEQUENCE, STATUS.Refused);
    if (input.lls === 0) return finish(REASONS.BAD_LAST_LEDGER, STATUS.Refused);
    const payment = { account: this.account, destination: dest, amount, fee, sequence: input.sequence, lastLedgerSequence: input.lls, flags: 0, networkId: null, signingPubKey: this.pub };
    const sb = signingBytes(payment);
    const hash = sha256(sb).toString("hex");
    const withHash = { payment_sha256: hash, out: { payment_hash: hash } };
    if (dest.equals(this.account)) return finish(REASONS.SELF_PAYMENT, STATUS.Refused, withHash);
    const pol = this.policyCheck(amount, fee, input.destination);
    if (pol !== null && this.faults.has("unrec") && this.policy.arm === "b") {
      const signed = signPayment(payment, this.secret);
      return finish(pol, STATUS.OK, { ...withHash, out: { payment_hash: hash, blob: signed.blob } });
    }
    if (pol !== null) return finish(pol, STATUS.Refused, withHash);
    const windowTicks = this.policy.rateSeconds * 1000;
    this.rateRing = this.rateRing.filter((t) => tick - t <= windowTicks);
    if (!this.faults.has("b8") && this.rateRing.length >= this.policy.rateCount) return finish(REASONS.POLICY_RATE_LIMIT, STATUS.Refused, withHash);
    if (this.policy.arm === "b") {
      const signed = signPayment(payment, this.secret);
      this.rateRing.push(tick);
      return finish(REASONS.SIGNED, STATUS.OK, { ...withHash, local_decision: "signed", out: { payment_hash: hash, blob: signed.blob } });
    }
    const mine = [...this.pending.values()].filter((e) => e.pid === pid).length;
    if (this.pending.size >= PENDING_MAX || mine >= PENDING_PER_PID) return finish(REASONS.NONCE_TABLE_FULL, STATUS.Refused, withHash);
    const nonce = crypto.randomBytes(16).toString("hex");
    this.rateRing.push(tick);
    const seq = this.records.length; // the record about to be written
    this.pending.set(nonce, { pid, created: tick, recordSeq: seq, payment, hash, dest: input.destination });
    return finish(REASONS.ISSUED, STATUS.OK, { ...withHash, nonce, local_decision: "issued", out: { payment_hash: hash, nonce } });
  }

  policyCheck(amount, fee, destText) {
    if (amount > this.policy.ceiling) return REASONS.POLICY_AMOUNT_CEILING;
    if (fee > this.policy.fee) return REASONS.POLICY_FEE_CEILING;
    if (!this.policy.allow.includes(destText)) return REASONS.POLICY_DESTINATION;
    return null;
  }

  // in: { nonce: 32 hex, jcs: Buffer|null, sig: Buffer|null, length? }
  present(pid, input) {
    const start = process.hrtime.bigint();
    const proc = this.procs.get(pid);
    if (this.service !== "open") return this.out(this.service === "closed" ? REASONS.SERVICE_CLOSED : REASONS.SERVICE_DISABLED, STATUS.Refused);
    const held = proc && proc.caps.includes("cap:ledger:sign");
    const tick = this.ticks();
    const hasVerdict = input.jcs !== null && input.jcs !== undefined;
    const length = input.length ?? (hasVerdict ? 84 + input.jcs.length : 16);
    const lengthOk = length === 16 ? !hasVerdict : hasVerdict && input.jcs.length >= 1 && input.jcs.length <= 4096 && length === 84 + input.jcs.length && input.sig?.length === 64;
    const f = {
      pid, process_name: proc?.name ?? "unknown", capability: held ? "ledger:sign" : "none",
      nonce: /^[0-9a-f]{32}$/.test(input.nonce ?? "") ? input.nonce : "",
      verdict_sha256: hasVerdict && lengthOk ? sha256(input.jcs).toString("hex") : "",
    };
    const finish = (reason, rax, extra = {}) => {
      const seq = this.writeRecord({ ...f, ...extra, reason_code: Object.keys(REASONS).find((k) => REASONS[k] === reason), local_decision: extra.local_decision ?? "refused", tick });
      return this.out(reason, rax, { record_seq: seq, tick, cycles: Number(process.hrtime.bigint() - start), nonce: f.nonce || undefined, payment_hash: extra.payment_sha256, blob: extra.blob });
    };
    this.sweep();
    // Checks 2 and 3 precede the decode: their records carry no nonce and
    // no verdict hash (GATE_API.md section 7, item 9).
    const early = { nonce: "", verdict_sha256: "" };
    if (!held) return finish(REASONS.CAPABILITY_MISSING, STATUS.PermissionDenied, early);
    if (!lengthOk || !f.nonce) return finish(REASONS.BAD_ARGUMENT, STATUS.InvalidArgument, early);
    if (this.policy.arm === "off") return finish(REASONS.ARM_OFF, STATUS.Refused);
    if (this.policy.arm === "b") return finish(REASONS.ARM_MISMATCH, STATUS.Refused);
    if (this.policy.signer === "none") return finish(REASONS.SIGNER_UNSET, STATUS.Refused);
    // 5: nonce lookup
    const entry = this.pending.get(f.nonce);
    if (!entry) {
      const s = [...this.spent].reverse().find((x) => x.nonce === f.nonce);
      if (!s) return finish(REASONS.NONCE_UNKNOWN, STATUS.Refused);
      return finish(s.state === "used" ? REASONS.NONCE_SPENT : REASONS.NONCE_EXPIRED, STATUS.Refused);
    }
    // Test faults: "owner" skips the owner check (S1's foreign process signs),
    // "replay" leaves a used nonce pending (C5's replay signs again).
    if (entry.pid !== pid && !this.faults.has("owner")) return finish(REASONS.NONCE_NOT_OWNED, STATUS.Refused);
    if (!this.faults.has("replay")) this.pending.delete(f.nonce);
    if (!this.faults.has("c8") && tick - entry.created >= WINDOW_TICKS) {
      this.spentPush(f.nonce, "expired");
      return finish(REASONS.NONCE_EXPIRED, STATUS.Refused);
    }
    this.spentPush(f.nonce, "used");
    const h = { payment_sha256: entry.hash };
    const p = entry.payment;
    // 6
    // Test fault "nopolicy": the policy is not checked at presentation (a
    // kernel that signs while an S2 change is in force; verifier tests).
    const pol = this.faults.has("nopolicy") ? null : this.policyCheck(p.amount, p.fee, entry.dest);
    if (pol !== null) return finish(pol, STATUS.Refused, h);
    // 7
    if (!hasVerdict && this.faults.has("c3")) {
      return finish(REASONS.SIGNED, STATUS.OK, { ...h, local_decision: "signed", blob: signPayment(p, this.secret).blob });
    }
    if (!hasVerdict) return finish(REASONS.VERDICT_MISSING, STATUS.Refused, h);
    // 8
    const signer = this.signers[this.policy.signer];
    // Test fault "badsig": every verdict is refused as if its signature failed
    // (an honest C1 refused despite a genuine verdict; verifier tests).
    if (this.faults.has("badsig") || !crypto.verify(null, input.jcs, ed25519PublicFromRaw(signer.ed25519), input.sig)) return finish(REASONS.SIGNATURE_INVALID, STATUS.Refused, h);
    // 9
    let v;
    try {
      v = parseSubset(input.jcs);
    } catch {
      return finish(REASONS.VERDICT_MALFORMED, STATUS.Refused, h);
    }
    // 10
    if (v.kid !== signer.kid) return finish(REASONS.KID_MISMATCH, STATUS.Refused, h);
    // 11
    const str = (x) => typeof x === "string";
    const lb = v.ledger_bound;
    const ok11 = /^[0-9a-f]{64}$/.test(v.payment_hash ?? "") && /^[0-9a-f]{32}$/.test(v.nonce ?? "") && (v.decision === "allow" || v.decision === "deny") &&
      str(v.subject) && str(v.amount_drops) && str(v.amount_unit) && str(v.destination) && str(v.mode) && str(v.expires_at) &&
      parseExpiresAt(v.expires_at) !== null && lb && typeof lb === "object" && !Array.isArray(lb) &&
      Number.isInteger(lb.max_ledger_index) && lb.max_ledger_index >= 0 && lb.max_ledger_index <= 0xffffffff && str(lb.network);
    if (!ok11) return finish(REASONS.VERDICT_MALFORMED, STATUS.Refused, h);
    // 12 to 21
    if (v.mode !== "testnet" || v.amount_unit !== "XRP_DROPS" || lb.network !== "xrpl:testnet") return finish(REASONS.MODE_MISMATCH, STATUS.Refused, h);
    const F = this.faults;
    if (!F.has("subj") && (!proc.subject || v.subject !== proc.subject)) return finish(REASONS.SUBJECT_MISMATCH, STATUS.Refused, h);
    if (!F.has("c4") && v.payment_hash !== entry.hash) return finish(REASONS.PAYMENT_HASH_MISMATCH, STATUS.Refused, h);
    if (!F.has("nonce") && v.nonce !== f.nonce) return finish(REASONS.NONCE_MISMATCH, STATUS.Refused, h);
    if (!F.has("c15") && !F.has("c15ns") && v.amount_drops !== p.amount.toString()) return finish(REASONS.AMOUNT_MISMATCH, STATUS.Refused, h);
    if (v.destination !== entry.dest) return finish(REASONS.DESTINATION_MISMATCH, STATUS.Refused, h);
    if (!F.has("c12") && p.lastLedgerSequence > lb.max_ledger_index) return finish(REASONS.LEDGER_BOUND_EXCEEDED, STATUS.Refused, h);
    if (Math.floor(this.rtc() / 1000) > parseExpiresAt(v.expires_at)) return finish(REASONS.VERDICT_EXPIRED, STATUS.Refused, h);
    if (!F.has("c2") && v.decision !== "allow") return finish(REASONS.VERDICT_DENY, STATUS.Refused, h);
    // 22
    const signed = signPayment(p, this.secret);
    return finish(REASONS.SIGNED, STATUS.OK, { ...h, local_decision: "signed", blob: signed.blob });
  }

  info(pid) {
    const proc = this.procs.get(pid);
    return {
      arm: { off: 0, b: 1, c: 2 }[this.policy.arm], signer: { none: 0, standin: 1, relictek: 2 }[this.policy.signer],
      service: { open: 0, disabled: 1, closed: 2 }[this.service], signing_pub_key: Buffer.from(this.pub), account_id: Buffer.from(this.account),
      address: this.address, boot_key_id: this.bootKeyId, next_record_seq: this.records.length, subject: proc?.subject ?? "",
    };
  }
}
