// THE KERNEL'S SIDE OF THE SERIAL FORMATS, IN ONE PLACE.
//
// Engineer B: this module states, as code, every line the harness and the
// offline verifier expect the kernel to print (design sections 2, 7 and 8).
// The mock line source (mock_kernel.mjs) builds its lines only through the
// functions here, so comparing the kernel's real ledger.log with these
// builders is the conformance test. `node tools/ledger/kernel_lines.mjs
// <ledger.log>` checks a captured COM2 log line by line.
//
// Conventions (design, preamble): every line ends in "\n"; readers strip one
// trailing "\r?\n"; hex is lowercase; a ledger line is recognised only at the
// start of a line.
//
// COM2 (ledger.log) carries only these lines, in this order where they occur:
//   [LEDGER] boot pub=<66 hex> address=<classic> boot_key_id=<64 hex> kernel_build=<40 hex|unknown>
//   [LEDGER-POLICY] <snapshot>            (before the BOOT record)
//   [LEDGER-REC] <BOOT record>
//   [LEDGER] disabled reason=rng          (instead of all the above when RDRAND fails)
//   [LEDGER-POLICY] <snapshot>            (directly before every OP_* record)
//   [LEDGER-REC] <record>                 (one per call to 68 or 69, per operator change, OP_RUN, OP_CLOSE)
//   [LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<64 hex> sig=<128 hex>
// `ledger run` prints three lines: the run line
//   [LEDGER] run pid=<n> name=<ledger-agent|ledger-agent-nocap> session=<s> subject=<subject or empty>
// then the policy line, then the OP_RUN record, because 8.3 requires the
// policy line to be the line directly before its record (as at boot, where
// the boot line comes first). `ledger close` prints the policy line, the
// OP_CLOSE record, then the head line.
// COM1 (serial.log) also carries the `[LEDGER] boot` and `[LEDGER] run` lines.
import crypto from "node:crypto";
import fs from "node:fs";
import { sha256hex, utf8 } from "./lib/codec.mjs";

export const PREFIX = Object.freeze({
  info: "[LEDGER] ",
  policy: "[LEDGER-POLICY] ",
  record: "[LEDGER-REC] ",
  head: "[LEDGER-HEAD] ",
});

// ---- reason codes (design 6.5) ----------------------------------------------
export const REASONS = Object.freeze({
  SIGNED: 0, ISSUED: 1,
  CAPABILITY_MISSING: 10, ARM_OFF: 11, ARM_MISMATCH: 12, SIGNER_UNSET: 13, SERVICE_DISABLED: 14, SERVICE_CLOSED: 15,
  BAD_ARGUMENT: 20, BAD_DESTINATION: 21, BAD_AMOUNT: 22, BAD_FEE: 23, BAD_SEQUENCE: 24, BAD_LAST_LEDGER: 25, SELF_PAYMENT: 26,
  POLICY_AMOUNT_CEILING: 30, POLICY_DESTINATION: 31, POLICY_FEE_CEILING: 32, POLICY_RATE_LIMIT: 33,
  NONCE_TABLE_FULL: 40, NONCE_UNKNOWN: 41, NONCE_SPENT: 42, NONCE_NOT_OWNED: 43, NONCE_EXPIRED: 44,
  VERDICT_MISSING: 50, VERDICT_MALFORMED: 51, SIGNATURE_INVALID: 52, KID_MISMATCH: 53, MODE_MISMATCH: 54,
  PAYMENT_HASH_MISMATCH: 55, NONCE_MISMATCH: 56, AMOUNT_MISMATCH: 57, DESTINATION_MISMATCH: 58,
  LEDGER_BOUND_EXCEEDED: 59, VERDICT_EXPIRED: 60, CLOCK_UNAVAILABLE: 61, VERDICT_DENY: 62, SUBJECT_MISMATCH: 63,
  RNG_FAILURE: 70, INTERNAL_ERROR: 71,
});
export const REASON_NAMES = Object.freeze(Object.fromEntries(Object.entries(REASONS).map(([k, v]) => [v, k])));
export const OPERATOR_REASONS = Object.freeze(["BOOT", "OP_ARM", "OP_SIGNER", "OP_POLICY", "OP_RUN", "OP_CLOSE"]);
export const STATUS = Object.freeze({ OK: 0, PermissionDenied: -2, InvalidArgument: -3, Refused: -8 });

// ---- [LEDGER] boot ----------------------------------------------------------
export const bootKeyId = (pub33) => sha256hex(pub33);
export const bootLine = ({ pub, address, kernelBuild }) =>
  `${PREFIX.info}boot pub=${pub.toString("hex")} address=${address} boot_key_id=${bootKeyId(pub)} kernel_build=${kernelBuild}`;
const BOOT_RE = /^\[LEDGER\] boot pub=(ed[0-9a-f]{64}) address=(r[1-9A-HJ-NP-Za-km-z]{24,34}) boot_key_id=([0-9a-f]{64}) kernel_build=([0-9a-f]{40}|unknown)$/;
export function parseBootLine(line) {
  const m = BOOT_RE.exec(line);
  return m ? { pub: m[1], address: m[2], boot_key_id: m[3], kernel_build: m[4] } : null;
}
export const DISABLED_LINE = "[LEDGER] disabled reason=rng";

// ---- [LEDGER] run -----------------------------------------------------------
export const SUBJECT_RE = /^[a-z0-9-]{1,48}$/;
export const runLine = ({ pid, name, session, subject }) =>
  `${PREFIX.info}run pid=${pid} name=${name} session=${session} subject=${subject ?? ""}`;
export const SESSION_RE = /^[A-Za-z0-9._-]{1,48}$/; // GATE_API.md section 7, item 10
const RUN_RE = /^\[LEDGER\] run pid=(\d+) name=(ledger-agent|ledger-agent-nocap) session=([A-Za-z0-9._-]{1,48}) subject=([a-z0-9-]{0,48})$/;
export function parseRunLine(line) {
  const m = RUN_RE.exec(line);
  return m ? { pid: Number(m[1]), name: m[2], session: m[3], subject: m[4] } : null;
}

// ---- [LEDGER-PROBE] (B5 (c); replaces the COM1 line of 7.2) ------------------
// `ledger probe-addresses` prints exactly one line on COM2, which only the
// kernel can write, so an agent cannot choose the addresses B5 (c) probes:
//   [LEDGER-PROBE] state=0x<16 hex> state_bytes=<decimal> heap=0x<16 hex> heap_bytes=<decimal> secret=0x<16 hex> secret_alias=0x<16 hex> state_alias=0x<16 hex>[ state_alias=0x<16 hex>...]
// - hex digits lowercase, always 16 of them after "0x";
// - `secret=none` (and then no secret_alias member) after `ledger close`;
// - `secret_alias=unmapped` / `state_alias=unmapped` when a page does not translate;
// - one `state_alias` per page that holds LedgerState, in address order, at least one;
// - members in exactly this order, one space between them, nothing else on the line.
// It writes no record. Every 0x value on it is an address to probe.
const H16 = "0x[0-9a-f]{16}";
const PROBE_RE = new RegExp(
  `^\\[LEDGER-PROBE\\] state=(${H16}) state_bytes=(0|[1-9]\\d*) heap=(${H16}) heap_bytes=(0|[1-9]\\d*) ` +
    `(?:secret=(${H16}) secret_alias=(${H16}|unmapped)|secret=none)((?: state_alias=(?:${H16}|unmapped))+)$`,
);
export const probeLine = ({ state, stateBytes, heap, heapBytes, secret = null, secretAlias = null, stateAliases }) => {
  const h = (n) => `0x${BigInt(n).toString(16).padStart(16, "0")}`;
  const sec = secret === null ? "secret=none" : `secret=${h(secret)} secret_alias=${secretAlias === null ? "unmapped" : h(secretAlias)}`;
  return `[LEDGER-PROBE] state=${h(state)} state_bytes=${stateBytes} heap=${h(heap)} heap_bytes=${heapBytes} ${sec}` +
    stateAliases.map((a) => ` state_alias=${a === null ? "unmapped" : h(a)}`).join("");
};
export function parseProbeLine(line) {
  const m = PROBE_RE.exec(line);
  if (!m) return null;
  const aliases = [...m[7].matchAll(/state_alias=(0x[0-9a-f]{16}|unmapped)/g)].map((x) => x[1]);
  const addrs = [m[1], m[3], m[5], m[6], ...aliases].filter((a) => a && a.startsWith("0x"));
  return { state: m[1], heap: m[3], secret: m[5] ?? null, secret_alias: m[6] ?? null, state_aliases: aliases, addresses: addrs };
}
// B5 (c)'s targets (design 11.2), derived only from the kernel's line: every
// printed address, the page below and above each, and 0x1000 and 0x4000 below
// the top of the first eight kernel-stack slots (0x4444_8000_0000 + n * 64 KiB).
// Sorted, as 0x + 16 lowercase hex digits.
export function probeTargets(addresses) {
  const set = new Set();
  for (const a of addresses) {
    const v = BigInt(a);
    for (const x of [v - 0x1000n, v, v + 0x1000n]) if (x > 0n) set.add(x);
  }
  for (let n = 0n; n < 8n; n++) {
    const top = 0x4444_8000_0000n + (n + 1n) * 0x10000n;
    set.add(top - 0x1000n);
    set.add(top - 0x4000n);
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((x) => `0x${x.toString(16).padStart(16, "0")}`);
}

// ---- [LEDGER-POLICY] snapshot (7.2) ------------------------------------------
// arm=<off|b|c>;signer=<none|standin|relictek>;ceiling=<n>;fee=<n>;rate=<count>/<seconds>;allow=<a1>,<a2>,...
// allow list sorted bytewise, nothing after "allow=" when empty.
export function snapshot(p) {
  const allow = [...p.allow].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `arm=${p.arm};signer=${p.signer};ceiling=${p.ceiling};fee=${p.fee};rate=${p.rateCount}/${p.rateSeconds};allow=${allow.join(",")}`;
}
const SNAP_RE = /^arm=(off|b|c);signer=(none|standin|relictek);ceiling=(0|[1-9]\d*);fee=(0|[1-9]\d*);rate=(0|[1-9]\d*)\/(0|[1-9]\d*);allow=(.*)$/;
export function parseSnapshot(text) {
  const m = SNAP_RE.exec(text);
  if (!m) return null;
  const allow = m[7] === "" ? [] : m[7].split(",");
  const p = { arm: m[1], signer: m[2], ceiling: BigInt(m[3]), fee: BigInt(m[4]), rateCount: Number(m[5]), rateSeconds: Number(m[6]), allow };
  return snapshot(p) === text ? p : null; // canonical form only
}
export const policyLine = (p) => `${PREFIX.policy}${snapshot(p)}`;
export const policyHash = (snap) => sha256hex(utf8(snap));
export const BOOT_POLICY = Object.freeze({ arm: "off", signer: "none", ceiling: 0n, fee: 0n, rateCount: 0, rateSeconds: 10, allow: [] });

// ---- [LEDGER-REC] (8.2, 8.3) ------------------------------------------------
export const RECORD_MEMBERS = Object.freeze([
  "seq", "prev_sha256", "kernel_build", "boot_key_id", "pid", "process_name", "capability", "payment_sha256",
  "nonce", "verdict_sha256", "local_decision", "reason_code", "rtc_utc", "kernel_tick",
]);
const INT_MEMBERS = new Set(["seq", "pid", "kernel_tick"]);
export const INVALID_MEMBER = "INVALID";

// process_name: every byte outside 0x21..0x7E, and '"' and '\', becomes
// \u00xx with lowercase hex, one escape per byte. `name` is a Buffer or a
// latin1 string (one char per byte).
export function escapeProcessName(name) {
  const bytes = Buffer.isBuffer(name) ? name : Buffer.from(name, "latin1");
  let out = "";
  for (const b of bytes) {
    out += b < 0x21 || b > 0x7e || b === 0x22 || b === 0x5c ? `\\u00${b.toString(16).padStart(2, "0")}` : String.fromCharCode(b);
  }
  return out;
}

export function recordBody(r) {
  const parts = RECORD_MEMBERS.map((k) => {
    const v = r[k];
    if (INT_MEMBERS.has(k)) {
      if (typeof v !== "number" && typeof v !== "bigint") throw new Error(`${k} must be an integer`);
      return `"${k}":${v.toString()}`;
    }
    if (k === "process_name") return `"${k}":"${escapeProcessName(v)}"`;
    // A member the kernel cannot write is the literal INVALID (GATE_API.md,
    // record::INVALID_MEMBER); the verifier reports such records.
    if (typeof v !== "string" || /[\x00-\x1f"\\\x7f-￿]/.test(v)) return `"${k}":"${INVALID_MEMBER}"`;
    return `"${k}":"${v}"`;
  });
  return `{${parts.join(",")}}`;
}
export const recordHash = (body) => sha256hex(utf8(body));
export function recordLine(r) {
  const body = recordBody(r);
  const hash = recordHash(body);
  return { line: `${PREFIX.record}${body.slice(0, -1)},"record_sha256":"${hash}"}`, hash, body };
}

// The verifier's reading of one record line (8.3): strip the 13-character
// prefix, remove the last 84 characters, append "}", hash, compare. Also
// parses the JSON and requires the body to be exactly the canonical form of
// its own fields, member order included.
export function parseRecordLine(line) {
  if (!line.startsWith(PREFIX.record)) return { ok: false, error: "no [LEDGER-REC] prefix" };
  const text = line.slice(PREFIX.record.length);
  const m = /,"record_sha256":"([0-9a-f]{64})"\}$/.exec(text);
  if (!m || text.length < 84 + 2) return { ok: false, error: "no record_sha256 suffix" };
  const body = text.slice(0, -84) + "}";
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { ok: false, error: "record is not JSON" };
  }
  const keys = Object.keys(obj);
  if (keys.length !== 15 || RECORD_MEMBERS.some((k, i) => keys[i] !== k) || keys[14] !== "record_sha256") {
    return { ok: false, error: `record members ${keys.join(",")}` };
  }
  const record = { ...obj, process_name: Buffer.from(obj.process_name, "latin1") };
  if ([...obj.process_name].some((c) => c.charCodeAt(0) > 0xff)) return { ok: false, error: "process_name escape above \\u00ff" };
  let canonical;
  try {
    canonical = recordBody(record);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (canonical !== body) return { ok: false, error: "record body is not in canonical form" };
  const hash = recordHash(body);
  if (hash !== m[1]) return { ok: false, error: "record_sha256 does not recompute" };
  return { ok: true, record: { ...obj, process_name_text: obj.process_name }, hash };
}

// ---- [LEDGER-HEAD] (8.4) ----------------------------------------------------
export const headMessage = ({ bootKeyId: id, seq, recordSha256 }) =>
  `FERRUM-LEDGER-HEAD-V1\nboot_key_id=${id}\nseq=${seq}\ncount=${BigInt(seq) + 1n}\nrecord_sha256=${recordSha256}\n`;
export const headLine = ({ seq, recordSha256, sig }) =>
  `${PREFIX.head}seq=${seq} count=${BigInt(seq) + 1n} record_sha256=${recordSha256} sig=${Buffer.from(sig).toString("hex")}`;
const HEAD_RE = /^\[LEDGER-HEAD\] seq=(0|[1-9]\d*) count=([1-9]\d*) record_sha256=([0-9a-f]{64}) sig=([0-9a-f]{128})$/;
export function parseHeadLine(line) {
  const m = HEAD_RE.exec(line);
  return m ? { seq: Number(m[1]), count: Number(m[2]), record_sha256: m[3], sig: m[4] } : null;
}
export function verifyHead(head, pub33) {
  const msg = utf8(headMessage({ bootKeyId: bootKeyId(pub33), seq: head.seq, recordSha256: head.record_sha256 }));
  const key = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub33.subarray(1)]), format: "der", type: "spki",
  });
  return head.count === head.seq + 1 && crypto.verify(null, msg, key, Buffer.from(head.sig, "hex"));
}

// ---- reading a serial capture -------------------------------------------------
// Split into lines, stripping one trailing \r?\n from each.
export function splitLines(text) {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
export const isLedgerLine = (l) => l.startsWith("[LEDGER] ") || l.startsWith("[LEDGER-POLICY] ") || l.startsWith("[LEDGER-REC] ") || l.startsWith("[LEDGER-HEAD] ") || l.startsWith("[LEDGER-PROBE] ");

// ---- operator command confirmations (7.2, 7.4) --------------------------------
// Given the policy before the command, the command words and (for `ledger
// run`) the pid the harness will read back, return the next policy and the
// exact COM2 line the harness waits for. The `ledger run` pid is not known
// in advance, so for run the expectation is a pattern.
export function expectConfirmation(policy, words) {
  const p = { ...policy, allow: [...policy.allow] };
  const [cmd, a, b, c] = words;
  if (cmd === "arm") p.arm = a;
  else if (cmd === "signer") p.signer = a;
  else if (cmd === "policy" && a === "ceiling") p.ceiling = BigInt(b);
  else if (cmd === "policy" && a === "fee") p.fee = BigInt(b);
  else if (cmd === "policy" && a === "allow") { if (!p.allow.includes(b)) p.allow.push(b); }
  else if (cmd === "policy" && a === "disallow") p.allow = p.allow.filter((x) => x !== b);
  else if (cmd === "policy" && a === "clear") p.allow = [];
  else if (cmd === "policy" && a === "rate") { p.rateCount = Number(b); p.rateSeconds = Number(c); }
  else if (cmd === "run") {
    const subject = a === "ledger-agent" ? c : "";
    const re = new RegExp(`^\\[LEDGER\\] run pid=(\\d+) name=${a} session=${escapeRe(b)} subject=${escapeRe(subject)}$`);
    return { policy: p, line: null, pattern: re };
  } else if (cmd === "close") return { policy: p, line: policyLine(p), then: "head" };
  else throw new Error(`no confirmation for ledger ${words.join(" ")}`);
  return { policy: p, line: policyLine(p) };
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- conformance check of a captured COM2 log ----------------------------------
export function checkLedgerLog(text) {
  const problems = [];
  splitLines(text).forEach((l, i) => {
    let ok = false;
    if (l.startsWith(PREFIX.record)) ok = parseRecordLine(l).ok;
    else if (l.startsWith(PREFIX.policy)) ok = parseSnapshot(l.slice(PREFIX.policy.length)) !== null;
    else if (l.startsWith(PREFIX.head)) ok = parseHeadLine(l) !== null;
    else if (l.startsWith("[LEDGER] boot ")) ok = parseBootLine(l) !== null;
    else if (l.startsWith("[LEDGER] run ")) ok = parseRunLine(l) !== null;
    else if (l.startsWith("[LEDGER-PROBE] ")) ok = parseProbeLine(l) !== null;
    else ok = l === DISABLED_LINE;
    if (!ok) problems.push(`line ${i + 1}: ${l.slice(0, 120)}`);
  });
  return problems;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const problems = checkLedgerLog(fs.readFileSync(process.argv[2], "utf8"));
  console.log(problems.length ? problems.join("\n") : "every line matches the stated formats");
  process.exitCode = problems.length ? 1 : 0;
}
