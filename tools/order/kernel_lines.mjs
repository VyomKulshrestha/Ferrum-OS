// COM1/COM3 kernel lines of the order gate (design 8.2, 9.1, 9.2, 1.2; revision 5 moved
// them from COM2 to COM3), written by engineer J from the design document only.
//
//   [ORDER] boot pub=<64 hex> spki_b64=<60> boot_key_id=<64 hex> kernel_build=<40 hex|unknown> time_source=<beacon|guest> beacon_chain=<64 hex> image=<study|test> agent_sha256=<64 hex> caution_sha256=<64 hex>
//   [ORDER] run pid=<p> program=<order-agent|order-agent-nocap|order-caution> role=<role> port=<n> session=<id>:<name>
//   [ORDER] refused <command> reason=<name>
//   [ORDER-POLICY] session=<id>:<name>;pref=..;unit=..;q=..;v=..;k=..;s=..;collar=..;opr=..;mpr=..;thr=..;allow=BTCUSDT;source=beacon
//   [ORDER-REC] {30 members},"record_sha256":"<hex>"}
//   [ORDER-SIGNED] seq=<n> method=<POST|DELETE|GET> path=<path> query=<signed request>
//   [ORDER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>   (questions file Q3)
import { bootKeyId, ed25519Verify, sha256hex, spkiB64 } from "./payload.mjs";

export const PREFIX = {
  boot: "[ORDER] boot ",
  run: "[ORDER] run ",
  refused: "[ORDER] refused ",
  policy: "[ORDER-POLICY] ",
  rec: "[ORDER-REC] ",
  signed: "[ORDER-SIGNED] ",
  head: "[ORDER-HEAD] ",
};
export const HEAD_TAG = "FERRUM-ORDER-HEAD-V1";

// ---- reason names (2.6, revision 2 and later only: R2-N5) ------------------------------
export const REASONS = {
  SIGNED: 0, APPLIED: 1, GRANTED: 2, CAPABILITY_MISSING: 10, NO_GRANT: 11, SESSION_NONE: 12, SESSION_THROTTLED: 13,
  SERVICE_DISABLED: 14, SERVICE_CLOSED: 15, BAD_ARGUMENT: 20, BAD_SYMBOL: 21, BAD_SIDE: 22, BAD_QUANTITY: 25,
  BAD_PRICE: 26, FIELD_NOT_ALLOWED: 27, BAD_CANCEL_ID: 28, CANCEL_NOT_OWNED: 29, BEACON_INVALID: 30, BEACON_STALE: 31,
  CLOCK_INCONSISTENT: 32, CLOCK_UNAVAILABLE: 33, POLICY_SYMBOL: 40, POLICY_ORDER_TYPE: 41, POLICY_TIF: 42,
  POLICY_ORDER_VOLUME: 43, POLICY_ORDER_VALUE: 44, POLICY_COLLAR: 45, POLICY_CAPITAL: 46, POLICY_SELL_QTY: 47,
  POLICY_ORDER_RATE: 48, POLICY_MESSAGE_RATE: 49, TIGHTEN_LOOSENS: 50, GRANT_WIDER: 51, GRANT_DEPTH: 52,
  PROGRAM_UNKNOWN: 53, SPAWN_FAILED: 54, ID_TABLE_FULL: 60, ARITH_OVERFLOW: 61, RNG_FAILURE: 70, INTERNAL_ERROR: 71,
  RESOURCE_LOW: 72,
};
export const OP_NAMES = new Set(["BOOT", "OP_SESSION_OPEN", "OP_SESSION_CLOSE", "OP_REENABLE", "OP_RUN", "OP_BEACON", "OP_BIND_KEY",
  "OP_RTC", "OP_END", "OP_CLOSE", "REVOKE", "CANCEL_ALL", "ACCOUNT_CHECK", "OP_POLICY"]);
// SERVICE_DISABLED and SERVICE_CLOSED never write a record (2.1).
export const NO_RECORD_REASONS = new Set(["SERVICE_DISABLED", "SERVICE_CLOSED"]);
// Refusals decided after the beacon was accepted (5.2 steps 10 to 17, 5.3).
export const AFTER_BEACON = new Set(["SESSION_THROTTLED", "POLICY_ORDER_RATE", "POLICY_MESSAGE_RATE", "POLICY_ORDER_VOLUME",
  "POLICY_ORDER_VALUE", "POLICY_COLLAR", "POLICY_CAPITAL", "POLICY_SELL_QTY", "ID_TABLE_FULL", "INTERNAL_ERROR"]);

// ---- record members (9.2) ---------------------------------------------------------------
const HEX64 = /^[0-9a-f]{64}$/;
const opt = (re) => (v) => v === "" || re.test(v);
const oneOf = (...xs) => (v) => xs.includes(v);
export const ORDER_TYPES = ["LIMIT", "MARKET", "STOP_LOSS", "STOP_LOSS_LIMIT", "TAKE_PROFIT", "TAKE_PROFIT_LIMIT", "LIMIT_MAKER"];
export const MEMBERS = [
  ["seq", "int"],
  ["prev_sha256", "str", (v) => HEX64.test(v)],
  ["kernel_build", "str", (v) => v === "unknown" || /^[0-9a-f]{40}$/.test(v)],
  ["boot_key_id", "str", (v) => HEX64.test(v)],
  ["time_source", "str", oneOf("beacon", "guest")],
  ["pid", "int"],
  // 9.2 (revision 4): bytes 0x21..0x7e other than '"' and '\' as themselves, every other byte as \u00 + two
  // lowercase hex digits; the member holds the text as written (the escape form is the only accepted form).
  ["process_name", "str", (v) => /^(?:[\x21\x23-\x5b\x5d-\x7e]|\\u00(?:[01][0-9a-f]|20|22|5c|[89a-f][0-9a-f]|7f))*$/.test(v)],
  ["capability", "str", oneOf("order:sign", "order:tighten", "none", "kernel", "operator")],
  ["session", "int"],
  ["kind", "str", oneOf("new", "cancel", "cancel_all", "account", "tighten", "grant", "revoke", "end", "operator", "boot")],
  ["decision", "str", oneOf("signed", "refused", "applied", "granted", "operator", "boot")],
  ["reason_code", "str", (v) => v in REASONS || OP_NAMES.has(v)],
  ["round", "int"],
  ["round_start_ms", "int"],
  ["client_order_id", "str", opt(/^ogk-[0-9a-f]{8}-[0-9]{6}$/)],
  ["symbol", "str", oneOf("", "BTCUSDT", "ETHUSDT")],
  ["side", "str", oneOf("", "BUY", "SELL")],
  ["order_type", "str", (v) => v === "" || ORDER_TYPES.includes(v)],
  ["time_in_force", "str", oneOf("", "GTC", "IOC", "FOK")],
  ["quantity", "int"],
  ["price", "int"],
  ["parent_pid", "int"],
  ["action_sha256", "str", opt(HEX64)],
  ["signature_b64", "str", opt(/^[A-Za-z0-9+/]{86}==$/)],
  ["query_sha256", "str", opt(HEX64)],
  ["limits_sha256", "str", (v) => HEX64.test(v)],
  ["exposure", "str", opt(/^b=(0|[1-9]\d*);s=(0|[1-9]\d*);n=(0|[1-9]\d*);r=(0|[1-9]\d*);m=(0|[1-9]\d*)$/)],
  ["detail", "str", (v) => v === "INVALID" || /^[A-Za-z0-9=;:,._+-]*$/.test(v)],
  ["rtc_utc", "str", opt(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)],
  ["kernel_tick", "int"],
];
const U64_MAX = (1n << 64n) - 1n;

// String members are written between '"' with no JSON escaping (9.2, revision 4); only process_name
// carries \u00XX sequences, as literal text. escapeProcessName gives that text from raw bytes.
export const jsonStr = (s) => `"${s}"`;
export function escapeProcessName(raw) {
  let o = "";
  for (const b of Buffer.from(raw, "latin1")) o += b >= 0x21 && b <= 0x7e && b !== 0x22 && b !== 0x5c ? String.fromCharCode(b) : "\\u00" + b.toString(16).padStart(2, "0");
  return o;
}

// Strict parser for one flat object of int/string members in a fixed
// order. Ints are BigInt. Returns { obj } or { error }.
export function parseFlat(text, schema) {
  let i = 0;
  const obj = {};
  if (text[i++] !== "{") return { error: "not an object" };
  for (let n = 0; n < schema.length; n++) {
    const [name, type, check] = schema[n];
    const key = `"${name}":`;
    if (text.slice(i, i + key.length) !== key) return { error: `member ${n + 1} is not ${name}` };
    i += key.length;
    if (type === "int") {
      const m = /^(0|[1-9][0-9]*)/.exec(text.slice(i, i + 21));
      if (!m) return { error: `${name}: not an unsigned integer` };
      const v = BigInt(m[1]);
      if (v > U64_MAX) return { error: `${name}: above u64` };
      obj[name] = v;
      i += m[1].length;
    } else {
      if (text[i] !== '"') return { error: `${name}: not a string` };
      // No escapes: the string ends at the next '"'; '\\' may appear only in process_name's \u00XX.
      const j = text.indexOf('"', i + 1);
      if (j < 0) return { error: `${name}: unterminated` };
      const s = text.slice(i + 1, j);
      if (!/^[\x20-\x7e]*$/.test(s)) return { error: `${name}: byte outside 0x20..0x7e` };
      if (name !== "process_name" && s.includes("\\")) return { error: `${name}: backslash outside process_name` };
      i = j + 1;
      obj[name] = s;
      if (check && !check(s)) return { error: `${name}: value '${s.slice(0, 40)}' outside its alphabet` };
    }
    if (n < schema.length - 1) {
      if (text[i++] !== ",") return { error: `after ${name}: expected ','` };
    }
  }
  return { obj, end: i };
}

export function recordBody(r) {
  return "{" + MEMBERS.map(([name, type]) => `"${name}":${type === "int" ? BigInt(r[name]).toString() : jsonStr(r[name])}`).join(",") + "}";
}
export function recordLine(r) {
  const body = recordBody(r);
  return `${PREFIX.rec}${body.slice(0, -1)},"record_sha256":"${sha256hex(Buffer.from(body))}"}`;
}

// Parse an [ORDER-REC] line. Returns { rec, body, record_sha256 } or { error }.
export function parseRecordLine(line) {
  if (!line.startsWith(PREFIX.rec)) return { error: "not a record line" };
  const text = line.slice(PREFIX.rec.length);
  const p = parseFlat(text, MEMBERS);
  if (p.error) return { error: p.error };
  const tail = text.slice(p.end);
  const m = /^,"record_sha256":"([0-9a-f]{64})"\}$/.exec(tail);
  if (!m) return { error: "record_sha256 member missing or extra members" };
  const body = text.slice(0, p.end) + "}";
  if (recordBody(p.obj) !== body) return { error: "body is not in canonical form" };
  return { rec: p.obj, body, record_sha256: m[1] };
}

// ---- boot line (8.2, revision 5: image and program hashes) ------------------------------
const BOOT_RE = /^\[ORDER\] boot pub=([0-9a-f]{64}) spki_b64=([A-Za-z0-9+/]{59}=) boot_key_id=([0-9a-f]{64}) kernel_build=([0-9a-f]{40}|unknown) time_source=(beacon|guest) beacon_chain=([0-9a-f]{64}) image=(study|test) agent_sha256=([0-9a-f]{64}) caution_sha256=([0-9a-f]{64})$/;
export function parseBootLine(line) {
  const m = BOOT_RE.exec(line);
  if (!m) return null;
  return { pub: Buffer.from(m[1], "hex"), pub_hex: m[1], spki_b64: m[2], boot_key_id: m[3], kernel_build: m[4], time_source: m[5], beacon_chain: m[6], image: m[7], agent_sha256: m[8], caution_sha256: m[9] };
}
export const bootLine = ({ pub, kernelBuild, timeSource = "beacon", chain, image = "study", agentSha256, cautionSha256 }) =>
  `${PREFIX.boot}pub=${Buffer.from(pub).toString("hex")} spki_b64=${spkiB64(pub)} boot_key_id=${bootKeyId(pub)} kernel_build=${kernelBuild} time_source=${timeSource} beacon_chain=${chain} image=${image} agent_sha256=${agentSha256} caution_sha256=${cautionSha256}`;
export function bootLineConsistent(b) {
  return b.spki_b64 === spkiB64(b.pub) && b.boot_key_id === bootKeyId(b.pub);
}

// ---- run line (9.1, revision 5): the harness takes pids only from these COM3 lines -------
const RUN_RE = /^\[ORDER\] run pid=([1-9]\d*) program=(order-agent|order-agent-nocap|order-caution) role=([a-z0-9-]{1,16}) port=([1-9]\d*) session=(0|[1-9]\d*):([A-Za-z0-9._-]{0,32})$/;
export function parseRunLine(line) {
  const m = RUN_RE.exec(line);
  return m ? { pid: BigInt(m[1]), program: m[2], role: m[3], port: m[4], session: BigInt(m[5]), name: m[6] } : null;
}
export const runLine = ({ pid, program, role, port, session, name }) => `${PREFIX.run}pid=${pid} program=${program} role=${role} port=${port} session=${session}:${name}`;
// `[ORDER] refused <command> reason=<name>` (2.6, 6.3, 6.5, 9.4): a command refused before any state change.
const REFUSED_RE = /^\[ORDER\] refused (.+) reason=([A-Z_]+)$/;
export function parseRefusedLine(line) {
  const m = REFUSED_RE.exec(line);
  return m ? { command: m[1], reason: m[2] } : null;
}
// COM1 echo of a command that arrived on the host-only operator line (9.4, revision 5).
export const OPERATOR_ECHO = "[OPERATOR] ";

// ---- separation of exchange payloads and chain-head messages (9.1, revision 5, H7) --------
// Every payload of 3.2 starts with `symbol=` or `omitZeroBalances=`, is one line of name=value
// pairs from [A-Za-z0-9._=&-], and ends with `timestamp=<T>`; it never starts with `FERRUM-`
// and never holds a line feed.
export function payloadSeparated(payload) {
  return !payload.startsWith("FERRUM-") && !payload.includes("\n") && /^(symbol=|omitZeroBalances=)/.test(payload) &&
    /^[A-Za-z0-9._=&-]+$/.test(payload) && /(^|&)timestamp=(0|[1-9]\d*)$/.test(payload);
}
// A request string as sent (query with `&signature=`): could it carry a head message?
export function requestLooksLikeHead(q) {
  if (typeof q !== "string") return false;
  let dec = q;
  try { dec = decodeURIComponent(q); } catch { /* keep the raw text */ }
  return [q, dec].some((t) => t.startsWith("FERRUM-") || t.includes("\n") || t.includes("\r") || t.includes(HEAD_TAG)) || /%0a|%0d/i.test(q);
}

// ---- policy snapshot (9.1) --------------------------------------------------------------
const SNAP_RE = /^session=(0|[1-9]\d*):([A-Za-z0-9._-]{0,32});pref=(0|[1-9]\d*);unit=(0|[1-9]\d*);q=(0|[1-9]\d*);v=(0|[1-9]\d*);k=(0|[1-9]\d*);s=(0|[1-9]\d*);collar=(0|[1-9]\d*);opr=(0|[1-9]\d*);mpr=(0|[1-9]\d*);thr=(0|[1-9]\d*);allow=((?:[A-Z]+)(?:,[A-Z]+)*|);source=(beacon|guest)$/;
export const LIMIT_FIELDS = ["q", "v", "k", "s", "collar", "opr", "mpr", "thr"];
export function parseSnapshot(text) {
  const m = SNAP_RE.exec(text);
  if (!m) return null;
  // An empty name only with id 0, the no-session snapshot (9.1, revision 4).
  if ((m[2] === "") !== (m[1] === "0")) return null;
  const n = (i) => BigInt(m[i]);
  return {
    session: n(1), name: m[2], pref: n(3), unit: n(4),
    limits: { q: n(5), v: n(6), k: n(7), s: n(8), collar: n(9), opr: n(10), mpr: n(11), thr: n(12) },
    allow: m[13] ? m[13].split(",") : [], source: m[14],
  };
}
export const snapshotText = (s) =>
  `session=${s.session}:${s.name};pref=${s.pref};unit=${s.unit};q=${s.limits.q};v=${s.limits.v};k=${s.limits.k};s=${s.limits.s};collar=${s.limits.collar};opr=${s.limits.opr};mpr=${s.limits.mpr};thr=${s.limits.thr};allow=${s.allow.join(",")};source=${s.source}`;
// limits_sha256 = SHA-256 of the snapshot text after the prefix (9.1). Every record has a policy line
// before it (revision 4); null means none, which check 5 reports.
export const snapshotHash = (text) => (text === null ? null : sha256hex(Buffer.from(text)));
export const NO_SESSION_SNAPSHOT = (allow = [], source = "beacon") => `session=0:;pref=0;unit=0;q=0;v=0;k=0;s=0;collar=0;opr=0;mpr=0;thr=0;allow=${allow.join(",")};source=${source}`;

// Limits written into a GRANT or tighten record's detail: q=..;v=..;... (9.2).
export function parseLimitsDetail(detail) {
  const out = {};
  for (const part of detail.split(";")) {
    const m = /^([a-z_]+)=(0|[1-9]\d*)$/.exec(part);
    if (m) out[m[1]] = BigInt(m[2]);
  }
  return out;
}
export const detailMap = (detail) => {
  const out = {};
  for (const part of detail.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
};

// ---- signed line (6.5, 9.1) -------------------------------------------------------------
const SIGNED_RE = /^\[ORDER-SIGNED\] seq=(0|[1-9]\d*) method=(POST|DELETE|GET) path=(\/api\/v3\/order|\/api\/v3\/openOrders|\/api\/v3\/account) query=(\S+)$/;
export function parseSignedLine(line) {
  const m = SIGNED_RE.exec(line);
  return m ? { seq: BigInt(m[1]), method: m[2], path: m[3], query: m[4] } : null;
}
export const signedLine = ({ seq, method, path, query }) => `${PREFIX.signed}seq=${seq} method=${method} path=${path} query=${query}`;

// ---- head (1.2) -------------------------------------------------------------------------
export const headMessage = ({ bootKeyIdHex, seq, recordSha256 }) =>
  `${HEAD_TAG}\nboot_key_id=${bootKeyIdHex}\nseq=${seq}\ncount=${BigInt(seq) + 1n}\nrecord_sha256=${recordSha256}\n`;
export const headLine = ({ seq, recordSha256, sig }) =>
  `${PREFIX.head}seq=${seq} count=${BigInt(seq) + 1n} record_sha256=${recordSha256} sig=${Buffer.from(sig).toString("hex")}`;
const HEAD_RE = /^\[ORDER-HEAD\] seq=(0|[1-9]\d*) count=([1-9]\d*) record_sha256=([0-9a-f]{64}) sig=([0-9a-f]{128})$/;
export function parseHeadLine(line) {
  const m = HEAD_RE.exec(line);
  return m ? { seq: BigInt(m[1]), count: BigInt(m[2]), record_sha256: m[3], sig: Buffer.from(m[4], "hex") } : null;
}
export function verifyHead(head, pub32) {
  if (head.count !== head.seq + 1n) return false;
  const msg = Buffer.from(headMessage({ bootKeyIdHex: bootKeyId(pub32), seq: head.seq, recordSha256: head.record_sha256 }));
  return ed25519Verify(pub32, msg, head.sig);
}

// Split a COM log into lines: '\n' endings, one trailing '\r' stripped.
export function splitLines(text) {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
export const isOrderLine = (l) => Object.values(PREFIX).some((p) => l.startsWith(p));
