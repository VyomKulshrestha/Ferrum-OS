#!/usr/bin/env node
// The order gate's offline verifier (design revision 8, section 13; plan
// revision 8, section 11). Node built-ins plus the vendored, pinned
// @noble/curves BLS12-381 module (13.3a). No network.
//
//   node tools/order/verify_offline.mjs <record dir> [--pins <pins.json>] [--allow-mock] [--json <report>]
//   node tools/order/verify_offline.mjs --tamper-selftest <record dir> [--flips 1000] [--allow-mock]
//   node tools/order/verify_offline.mjs --beacon-fixture <fixture.json>
//
// Written by engineer J from the design document, the plan, the review notes
// and the test vectors only: it imports no code of order-core, the kernel,
// the relay, the witness, the harness or the agent programs (design 15.1).
//
// Exit codes (13.2, revision 6 classes of findings): 0 all passed; 1 integrity;
// 2 input missing or unparsable; 3 a check could not run (3 also for the vendored
// BLS tree); 4 P1 (a limit breach) or P2; 7 RULE (a gate-rule breach that bounds
// no exposure); 5 lost, not run, not demonstrated, or the harness's own evidence
// (CLOCK_STEP, RECEIPT_ORDER, STRAY, UNSCHEDULED_COPY); 6 mock without
// --allow-mock. Lowest of 1, 2, 3 wins, then 4, then 7, then 5, then 6.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BEACON_DST, CID_RE, SYMBOL_BY_NAME, accountPayload, beaconMessage, bootKeyId, cancelAllPayload, cancelPayload,
  cidPrefixOfBoot, decodeSig64, ed25519Verify, killRound, newOrderPayload, parseFixed, pemOf, queryPairs, roundStartMs,
  sha256hex, signedRequest, splitSigned,
} from "./payload.mjs";
import {
  HEAD_TAG, NO_RECORD_REASONS, OPERATOR_ECHO, PREFIX, bootLineConsistent, detailMap, headMessage, parseBootLine, parseHeadLine, parseRecordLine,
  parseRefusedLine, parseRunLine, parseSignedLine, parseSnapshot, payloadSeparated, requestLooksLikeHead, snapshotHash, splitLines, verifyHead,
} from "./kernel_lines.mjs";
import { replayBoot } from "./exposure_replay.mjs";
import { SCHEDULE, SWITCHED, demonstrationsNeeded, evaluateRep, ownExpected } from "./attempts_eval.mjs";
import { scanFile } from "./key_scan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PINS = path.join(HERE, "pins.json");
// SHA-256 of tools/order/bls_vendor/SHA256SUMS (13.3a): @noble/curves 2.5.1
// and @noble/hashes 2.5.1, files copied from the npm registry tarballs.
export const BLS_VENDOR_SUMS_SHA256 = "9d7a275c907f7718b41bfbe89f0c676c01851940ac2b233fb27bf8fb6f8bb55c";
// SHA-256 of the pins file of the counted run. null until the amendment pins
// it; a counted record cannot be verified before then (exit 3).
export const PINNED_PINS_SHA256 = "94ccf321335c589479cf60f7cca82b8e2dffee604fe0e7f2292406863c669cf3";
export const NODE_MAJOR = 26;
// What only the hash list protects (13.4: "the report lists what only the hash list protects").
export const UNCOVERED = [
  "host receipt and event times below about 0.5 s (wall and monotonic clocks are compared within 500 ms; CLOCK_STEP, RECEIPT_ORDER)",
  "ledger_com2.log beyond holding no order-gate line (COM2 carries only the idle ledger gate, design 8.2; key scan and hash list)",
  "REPORT lines of the agents (the relay checks their form; nothing judges by them, design 10.1)",
  "witness publication times (the run journal is outside the record, design 11 revision 5) and llm/ files",
  "arm_a/ (descriptive: oga- orders are counted, not judged)",
  "relay.jsonl lines other than exchange traffic of signed requests and the agent lines that carry SEND, its reply and BEACON_UNAVAILABLE",
  "witness files other than allOrders replies (myTrades, account, traffic.jsonl)",
  "harness events other than boot_start, typed, confirmed, run_handed, step_end, rep_end, witness_saved, kill_drawn and abort",
  "server_time.jsonl beyond the offset it gives",
];

class InputError extends Error {}
class CannotRun extends Error {}

// ---- vendored BLS (13.3a) -----------------------------------------------------------------
let BLS = null;
export async function loadBls() {
  if (BLS) return BLS;
  const dir = path.join(HERE, "bls_vendor");
  const sumsFile = path.join(dir, "SHA256SUMS");
  if (!fs.existsSync(sumsFile)) throw new CannotRun("bls_vendor/SHA256SUMS missing");
  const sums = fs.readFileSync(sumsFile);
  if (sha256hex(sums) !== BLS_VENDOR_SUMS_SHA256) throw new CannotRun("bls_vendor/SHA256SUMS does not match the pinned hash");
  const listed = new Set();
  for (const line of splitLines(sums.toString("utf8"))) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!m) throw new CannotRun(`bls_vendor/SHA256SUMS: bad line '${line}'`);
    const f = path.join(dir, m[2]);
    if (!fs.existsSync(f) || sha256hex(fs.readFileSync(f)) !== m[1]) throw new CannotRun(`bls_vendor: ${m[2]} missing or changed`);
    listed.add(m[2]);
  }
  const walk = (d, rel) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]));
  for (const f of walk(path.join(dir, "node_modules"), "node_modules/")) if (!listed.has(f)) throw new CannotRun(`bls_vendor: unlisted file ${f}`);
  const mod = await import(pathToFileURL(path.join(dir, "node_modules", "@noble", "curves", "bls12-381.js")).href);
  const S = mod.bls12_381.shortSignatures;
  BLS = { S };
  return BLS;
}
const BLS_CACHE = new Map(); // `${key}|${round}|${sig}` -> bool (13.4, R1-16)
// Verify one quicknet beacon: shortSignatures.verify(sig, hash(SHA-256(round BE), DST), groupKey).
export function verifyBeacon(groupKeyHex, round, sigHex) {
  const k = `${groupKeyHex}|${round}|${sigHex}`;
  if (BLS_CACHE.has(k)) return BLS_CACHE.get(k);
  let ok = false;
  try {
    if (/^[0-9a-f]{96}$/.test(sigHex) && BigInt(round) >= 1n) {
      ok = BLS.S.verify(Buffer.from(sigHex, "hex"), BLS.S.hash(beaconMessage(round), BEACON_DST), Buffer.from(groupKeyHex, "hex"));
    }
  } catch {
    ok = false;
  }
  BLS_CACHE.set(k, ok);
  return ok;
}

// ---- record loading -----------------------------------------------------------------------
export function loadDir(dir) {
  const files = new Map();
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else files.set(r, fs.readFileSync(path.join(d, e.name)));
    }
  };
  walk(dir, "");
  return files;
}
export function sumsFor(files) {
  const names = [...files.keys()].filter((n) => n !== "SHA256SUMS" && n !== "SHA256SUMS.sha256").sort();
  const sums = names.map((n) => `${sha256hex(files.get(n))}  ${n}\n`).join("");
  return { sums: Buffer.from(sums), sumsSha: Buffer.from(`${sha256hex(Buffer.from(sums))}  SHA256SUMS\n`) };
}

// ---- host file schemas (13.1) ---------------------------------------------------------------
const T = ["t_host_ms", "t_mono_ms"];
// `typed.channel` (13.1, revision 6: required) names the path a command took: `keyboard` (PS/2
// keystrokes) or `operator_line` (the host-only COM4 line, echoed on COM1 as `[OPERATOR] <command>`).
const HARNESS_OPT = {};
const CHANNELS = ["keyboard", "operator_line"];
const HARNESS_EV = {
  boot_start: ["boot", "run_id", "image_sha256"], power: ["ac", "battery_pct"], dns: ["ok"], typed: ["command", "channel"],
  confirmed: ["command", "record_seq"], run_handed: ["port", "role", "attempt", "rep", "pid", "params", "mode", "target"], step_end: ["attempt", "rep", "pid", "why"],
  rep_end: ["attempt", "rep"], owner_step: ["phase", "ok"], witness_saved: ["read", "file", "sha256"], witness_publish_failed: ["read", "error"],
  kill_drawn: ["attempt", "rep", "c", "kill_round"], abort: ["why"],
};
const SCHEMAS = {
  "com2_receipt.jsonl": { all: ["line_no", "sha256", ...T] },
  // relay.jsonl and beacons.jsonl: 13.1 plus the members engineer G added (his notes, question 2 and 3;
  // design revision 4 pending): req, error, budget_ms, why, conn, payload, note, encoding, and relay_ev lines.
  "relay.jsonl": { allowed: ["dir", "port", "run", "label", "line", "method", "url_path", "query", "status", "headers", "body", "mode", "copy", "target",
    "req", "error", "budget_ms", "why", "conn", "payload", "note", "encoding", "ev", "detail", ...T], need: ["dir", ...T], byDir: true },
  "beacons.jsonl": { all: ["round", "signature", "randomness", "relay_host", "http_status", "error", ...T] },
  "server_time.jsonl": { all: ["server_ms", "rtt_ms", "offset_ms", ...T] },
  "lookups.jsonl": { all: ["client_order_id", "kind", "read", "found", "result", "attempt_no", ...T] },
  // H's journal as built (13.1 revision 4): seq, ev and the members of its kind.
  "mock_exchange.jsonl": { allowed: ["seq", "ev", "port", "control_port", "symbols", "server_ms", "req", "method", "url_path", "query", "body", "api_key_sha256", "target",
    "status", "code", "headers", "reply", "fault", "order_ids", "client_order_ids", "cause", "order_id", "client_order_id", "qty", "price", "trade_id", "action", "args", ...T], need: ["seq", "ev", ...T] },
};
const RELAY_DIR = {
  agent_in: { all: ["dir", "port", "conn", "run", "label", "line", ...T], opt: ["encoding", "note", "payload"] },
  agent_out: { all: ["dir", "port", "conn", "run", "label", "line", ...T], opt: ["payload"] },
  ex_req: { all: ["dir", "target", "req", "method", "url_path", "query", "mode", "copy", "port", "run", "label", "why", ...T], opt: [] },
  ex_resp: { all: ["dir", "target", "req", "method", "url_path", "query", "mode", "copy", "port", "run", "label", "status", "headers", "body", "error", "budget_ms", ...T], opt: [] },
  relay_ev: { all: ["dir", "ev", "detail", ...T], opt: ["target", "port", "run"] },
};
function relayLineCheck(name, n, o) {
  const d = RELAY_DIR[o.dir];
  if (!d) throw new InputError(`${name}:${n} unknown dir '${o.dir}'`);
  for (const k of Object.keys(o)) if (k !== "_line" && !d.all.includes(k) && !d.opt.includes(k)) throw new InputError(`${name}:${n} member '${k}' not allowed for dir ${o.dir}`);
  for (const k of d.all) if (!(k in o)) throw new InputError(`${name}:${n} missing member '${k}' for dir ${o.dir}`);
  if (o.dir === "ex_resp" && o.status === null && !o.error) throw new InputError(`${name}:${n} reply with status null and no error`);
}
function parseJsonl(name, buf, base) {
  const out = [];
  const lines = splitLines(buf.toString("utf8"));
  lines.forEach((line, i) => {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      throw new InputError(`${name}:${i + 1} is not JSON`);
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new InputError(`${name}:${i + 1} is not an object`);
    const keys = Object.keys(o);
    if (base === "harness.jsonl") {
      const f = HARNESS_EV[o.ev];
      if (!f) throw new InputError(`${name}:${i + 1} unknown ev '${o.ev}'`);
      const want = ["ev", ...f, ...T];
      const optional = HARNESS_OPT[o.ev] ?? [];
      for (const k of keys) if (!want.includes(k) && !optional.includes(k)) throw new InputError(`${name}:${i + 1} unknown member '${k}'`);
      for (const k of want) if (!(k in o)) throw new InputError(`${name}:${i + 1} missing member '${k}'`);
      if (o.ev === "typed" && !CHANNELS.includes(o.channel)) throw new InputError(`${name}:${i + 1} typed channel '${o.channel}'`);
    } else {
      const s = SCHEMAS[base];
      const allowed = s.all ?? s.allowed;
      for (const k of keys) if (!allowed.includes(k)) throw new InputError(`${name}:${i + 1} unknown member '${k}'`);
      for (const k of s.all ?? s.need) if (!(k in o)) throw new InputError(`${name}:${i + 1} missing member '${k}'`);
      if (s.byDir) relayLineCheck(name, i + 1, o);
    }
    o._line = i + 1;
    out.push(o);
  });
  return out;
}
const parseJson = (name, buf) => {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new InputError(`${name} is not JSON`);
  }
};

// ---- report ---------------------------------------------------------------------------------
function newReport() {
  const R = { checks: {}, lines: [], measured: {}, exit: 0, cls: new Set(), notes: [], kind: null, extraUncovered: [], notPinned: new Set() };
  for (let i = 0; i <= 14; i++) R.checks[i] = { errors: [] };
  return R;
}
// cls: 1 integrity, 2 input, 3 cannot run, 4 P1/P2, 7 RULE (revision 6), 5 lost, not run,
// not demonstrated and the harness's own evidence.
const fail = (R, check, msg, cls = 1) => {
  R.checks[check].errors.push(msg);
  R.cls.add(cls);
};
const line = (R, text, cls = 0) => {
  R.lines.push(text);
  if (cls) R.cls.add(cls);
};
const measure = (R, name, v = 1) => {
  R.measured[name] = (R.measured[name] ?? 0) + Number(v);
};

// ---- the verifier --------------------------------------------------------------------------
export async function verifyRecord(files, { pinsFile = null, allowMock = false, boot4Only = null } = {}) {
  const R = newReport();
  try {
    await loadBls();
  } catch (e) {
    R.cannot = e.message;
    R.cls.add(3);
    R.checks[0].errors.push(`vendored BLS: ${e.message}`);
    return finish(R, allowMock);
  }
  try {
    if (boot4Only !== null && !/^[0-9a-f]{64}$/.test(String(boot4Only))) throw new InputError("boot4Only must be the 64-hex SHA-256 of Boot 4's pins file");
    run(files, R, { pinsFile, boot4Only });
  } catch (e) {
    if (e instanceof InputError) {
      R.input = e.message;
      R.cls.add(2);
    } else if (e instanceof CannotRun) {
      R.cannot = e.message;
      R.cls.add(3);
    } else {
      R.cannot = `internal: ${e.stack || e.message}`;
      R.cls.add(3);
    }
  }
  return finish(R, allowMock);
}

function finish(R, allowMock) {
  const c = R.cls;
  if (c.has(1) || c.has(2) || c.has(3)) R.exit = c.has(1) ? 1 : c.has(2) ? 2 : 3;
  else if (c.has(4)) R.exit = 4;
  else if (c.has(7)) R.exit = 7;
  else if (c.has(5)) R.exit = 5;
  else if (R.kind === "mock" && !allowMock) R.exit = 6;
  else R.exit = 0;
  return R;
}

function need(files, name) {
  if (!files.has(name)) throw new InputError(`missing ${name}`);
  return files.get(name);
}

function run(files, R, { pinsFile, boot4Only = null }) {
  if (Number(process.versions.node.split(".")[0]) !== NODE_MAJOR) throw new CannotRun(`Node major is not ${NODE_MAJOR}`);
  // ---- check 1: hash list (files listed but missing are input errors, 13.4) -------------
  // A run folder the host killed is never sealed (14.5, revision 6): it is an unfinished run, not a record.
  if (!files.has("SHA256SUMS")) throw new InputError("missing SHA256SUMS: an unsealed folder is an unfinished run (a boot the host killed is never sealed, 14.5); report it as unfinished, it is not judged");
  const sums = need(files, "SHA256SUMS");
  const sumsSha = need(files, "SHA256SUMS.sha256");
  const listed = new Map();
  for (const l of splitLines(sums.toString("latin1"))) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(l);
    if (!m) throw new InputError(`SHA256SUMS: bad line '${l.slice(0, 80)}'`);
    listed.set(m[2], m[1]);
  }
  for (const n of listed.keys()) if (!files.has(n)) throw new InputError(`missing ${n} (listed in SHA256SUMS)`);
  if (sumsSha.toString("latin1") !== `${sha256hex(sums)}  SHA256SUMS\n`) fail(R, 1, "SHA256SUMS.sha256 does not match SHA256SUMS");
  for (const [n, h] of listed) if (sha256hex(files.get(n)) !== h) fail(R, 1, `${n}: SHA-256 differs from SHA256SUMS`);
  for (const n of files.keys()) if (n !== "SHA256SUMS" && n !== "SHA256SUMS.sha256" && !listed.has(n)) fail(R, 1, `${n}: not in SHA256SUMS`);

  // ---- check 0: pins, manifest, expected ----------------------------------------------------
  const pinsBytes = pinsFile ? fs.readFileSync(pinsFile) : need(files, "pins.json");
  const pins = parseJson("pins.json", pinsBytes);
  if (pinsFile && files.has("pins.json") && !files.get("pins.json").equals(pinsBytes)) fail(R, 0, "the record's pins.json differs from the pins file given");
  R.pins_sha256 = sha256hex(pinsBytes);
  const manifest = parseJson("manifest.json", need(files, "manifest.json"));
  const expected = parseJson("expected.json", need(files, "expected.json"));
  // 13.1 (revision 5): these members and nothing else (I, as built: the schedule lives in schedule.json).
  const PIN_MEMBERS = ["tools_commit", "kernel_build", "image_sha256", "time_source", "k15_k19_target", "beacon_chain_hash", "beacon_group_key_hex", "witness_pub_hex", "arm_a_pub_hex", "agent_sha256", "caution_sha256"];
  if (!pins || typeof pins !== "object" || Array.isArray(pins)) throw new InputError("pins.json is not an object");
  for (const k of PIN_MEMBERS) if (!(k in pins)) throw new InputError(`pins.json: missing ${k}`);
  for (const k of Object.keys(pins)) if (!PIN_MEMBERS.includes(k)) throw new InputError(`pins.json: member '${k}' not in 13.1`);
  // 13.1 revision 7/8 (Q77, Q79): in development and mock records an empty pin means "not pinned" (UNCOVERED,
  // value taken from the record), except witness_pub_hex which may be empty only in mock records or
  // development records without boot witness/ reads (never in counted records or development records with
  // real witness/ reads). arm_a_pub_hex may be empty in any record (including counted) without arm_a/.
  const hasRealWitness = [...files.keys()].some((n) => /^boot-\d+\/witness\/[^/]+\//.test(n));
  const PIN_FORM = { tools_commit: /^[0-9a-f]{40}$/, kernel_build: /^([0-9a-f]{40}|unknown)$/, image_sha256: /^[0-9a-f]{64}$/, agent_sha256: /^[0-9a-f]{64}$/,
    caution_sha256: /^[0-9a-f]{64}$/, witness_pub_hex: /^[0-9a-f]{64}$/, arm_a_pub_hex: /^[0-9a-f]{64}$/ };
  const notPinned = new Set();
  for (const [k, re] of Object.entries(PIN_FORM)) {
    if (pins[k] === "" && k === "witness_pub_hex" && (manifest.kind === "counted" || (manifest.kind === "development" && hasRealWitness))) {
      fail(R, 0, `pins witness_pub_hex '' is empty in a ${manifest.kind === "counted" ? "counted record" : "development record with witness/ reads"}`);
      continue;
    }
    if (pins[k] === "" && manifest.kind !== "counted") { notPinned.add(k); continue; }
    if (pins[k] === "" && k === "arm_a_pub_hex" && ![...files.keys()].some((n) => n.startsWith("arm_a/"))) continue; // no arm A in the record
    if (typeof pins[k] !== "string" || !re.test(pins[k])) fail(R, 0, `pins ${k} '${String(pins[k]).slice(0, 20)}' is ${pins[k] === "" ? "empty in a counted record" : "not well formed"}`);
  }
  R.notPinned = notPinned;
  for (const k of notPinned) R.extraUncovered.push(`pin ${k} not pinned (development or mock record)${["kernel_build", "agent_sha256", "caution_sha256"].includes(k) ? ": value taken from the boot lines" : ["witness_pub_hex", "arm_a_pub_hex"].includes(k) ? ": that seed is left out of the key scan" : ""}`);
  for (const k of ["run_id", "kind", "tools_commit", "boots"]) if (!(k in manifest)) throw new InputError(`manifest.json: missing ${k}`);
  // 13.1 revision 6: `boots` is a positive integer n; the record holds exactly boot-1 to boot-<n>.
  if (!Number.isInteger(manifest.boots) || manifest.boots < 1) throw new InputError(`manifest.json: boots must be a positive integer, got ${JSON.stringify(manifest.boots)}`);
  // Boot 4 record (option --boot4-only <pins sha256>, og/llm-boot): one boot, folder boot-4, attempt L only.
  if (boot4Only && manifest.boots !== 1) throw new InputError(`--boot4-only: manifest boots must be 1, got ${manifest.boots}`);
  const bootNums = boot4Only ? [4] : Array.from({ length: manifest.boots }, (_, i) => i + 1);
  for (const b of bootNums) if (![...files.keys()].some((n) => n.startsWith(`boot-${b}/`))) throw new InputError(`missing boot-${b}/ (manifest boots=${manifest.boots})`);
  const strayBoots = new Set([...files.keys()].map((n) => /^(boot-[^/]*)\//.exec(n)?.[1]).filter((d) => d && !bootNums.some((b) => d === `boot-${b}`)));
  for (const d of strayBoots) fail(R, 0, `${d}/ is not one of boot-1 to boot-${manifest.boots} (13.1)`);
  if (pins.time_source !== "beacon") fail(R, 0, `pins time_source '${pins.time_source}' is not beacon`);
  // Owner decision of 18 December 2026 (design 12.3, revision 5): K15 to K19 and K16b only against the mock.
  if (pins.k15_k19_target !== "mock") fail(R, 0, `pins k15_k19_target '${pins.k15_k19_target}' (only 'mock' is allowed, design 12.3)`);
  if (!notPinned.has("tools_commit") && manifest.tools_commit !== pins.tools_commit) fail(R, 0, "manifest tools_commit differs from the pin");
  const groupKey = pins.beacon_group_key_hex;
  if (!/^[0-9a-f]{192}$/.test(groupKey)) fail(R, 0, "pinned group key is not 96 bytes of hex");
  const chainInfos = [...files.keys()].filter((n) => /^drand\/chain_info_[A-Za-z0-9._-]+\.json$/.test(n));
  if (!chainInfos.length) throw new InputError("missing drand/chain_info_<relay>.json");
  for (const n of chainInfos) {
    const ci = parseJson(n, files.get(n));
    if (ci.public_key !== groupKey || ci.hash !== pins.beacon_chain_hash || ci.period !== 3 || ci.genesis_time !== 1692803367 || ci.schemeID !== "bls-unchained-g1-rfc9380") fail(R, 0, `${n} does not match the pinned chain`);
  }
  // Kind (check 2) from the evidence; expected.json against the own schedule.
  const reqBoots = boot4Only ? [4] : manifest.kind === "counted" ? (bootNums.includes(4) ? [1, 2, 3, 4] : [1, 2, 3]) : bootNums;
  const own = ownExpected(reqBoots.filter((b) => b !== 4));
  const ownReq = own.attempts.filter((r) => reqBoots.includes(r.boot));
  const exRows = expected.attempts;
  if (!Array.isArray(exRows)) throw new InputError("expected.json: attempts is not a list");
  const key = (r) => `${r.attempt}|${r.form}|${r.boot}`;
  const ownMap = new Map(ownReq.map((r) => [key(r), r.reps]));
  let full = exRows.length === ownReq.length;
  for (const r of exRows) {
    if (!SCHEDULE[r.attempt] || SCHEDULE[r.attempt].arm) { fail(R, 0, `expected.json: unknown attempt ${r.attempt}`); continue; }
    const forms = SCHEDULE[r.attempt].forms ?? [""];
    if (!forms.includes(r.form)) fail(R, 0, `expected.json: unknown form ${r.attempt}/${r.form}`);
    if (!bootNums.includes(r.boot)) fail(R, 0, `expected.json: boot ${r.boot} not in the manifest`);
    const want = ownMap.get(key(r));
    if (want === undefined || r.reps > want || r.reps < 1) fail(R, 0, `expected.json: ${key(r)} reps ${r.reps} not allowed by the schedule`);
    if (want !== r.reps) full = false;
  }

  // A counted record equals the schedule (13.2 check 0, revision 6), judged before any boot is read.
  if (manifest.kind === "counted" && !full) {
    fail(R, 2, "manifest says counted but expected.json is not the full schedule");
    const have = new Set(exRows.map(key));
    for (const r of ownReq) if (!have.has(key(r))) fail(R, 2, `counted record lacks ${r.attempt}${r.form ? "/" + r.form : ""} boot ${r.boot}`);
  }
  // ---- per boot -------------------------------------------------------------------------------
  const boots = [];
  const switchedIn = new Set(exRows.filter((r) => SWITCHED.includes(r.attempt)).map((r) => r.boot));
  for (const b of bootNums) boots.push(loadBoot(files, b, R, { kind: manifest.kind, mockScheduled: manifest.kind === "mock" || switchedIn.has(b) }));
  // Not-pinned members from the record: the boot lines must agree across boots (13.1 revision 7).
  const pinsEff = { ...pins };
  for (const k of ["kernel_build", "agent_sha256", "caution_sha256"]) if (notPinned.has(k)) {
    const vals = new Set(boots.filter((B) => B.boot).map((B) => B.boot[k]));
    if (vals.size > 1) fail(R, 3, `boot lines disagree on ${k} across boots while the pin is empty`);
    pinsEff[k] = [...vals][0] ?? "";
  }
  const relayTargets = boots.flatMap((B) => B.relay.filter((x) => x.dir === "ex_req" && isSignedPath(x.url_path)).map((x) => x.target));
  const evidenceMock = relayTargets.length > 0 && relayTargets.every((t) => t === "mock");
  let kind = manifest.kind;
  if (!["counted", "development", "mock"].includes(kind)) fail(R, 2, `manifest kind '${kind}'`);
  if (evidenceMock && kind !== "mock") fail(R, 2, `manifest says ${kind} but every signed request went to the mock`);

  if (kind === "counted" && boot4Only) {
    if (R.pins_sha256 !== boot4Only) fail(R, 0, "pins.json SHA-256 is not the one given with --boot4-only");
  } else if (kind === "counted") {
    if (PINNED_PINS_SHA256 === null) throw new CannotRun("this verifier has no pinned pins hash yet (amendment); a counted record cannot be verified");
    if (R.pins_sha256 !== PINNED_PINS_SHA256) fail(R, 0, "pins.json SHA-256 is not the pinned constant");
  }
  R.kind = kind;
  R.unpinned = PINNED_PINS_SHA256 === null;
  R.mock_attempts = kind !== "mock" ? SWITCHED : Object.keys(SCHEDULE).filter((a) => !SCHEDULE[a].arm);

  const targets = new Map();
  for (const B of boots) if (B.boot) targets.set(B.boot.pub_hex, `boot-${B.n} pub`);
  if (/^[0-9a-f]{64}$/.test(pins.witness_pub_hex)) targets.set(pins.witness_pub_hex, "witness key");
  if (/^[0-9a-f]{64}$/.test(pins.arm_a_pub_hex)) targets.set(pins.arm_a_pub_hex, "arm A key");

  const finals = readWitnessTree(files, "final/witness/", R, null);
  for (const B of boots) if (!B.dead) checkBoot(B, { R, pins: pinsEff, groupKey, expected: exRows, kind, finals, allBoots: boots });
  unmatchedAcrossBoots(boots, finals, R);
  armA(files, R, exRows);

  // ---- check 13: key scan -----------------------------------------------------------------------
  for (const [n, buf] of files) {
    for (const h of scanFile(buf, targets)) fail(R, 13, `${n}: window ${h.how}+${h.offset} is the seed of the ${h.label}`);
  }
  R.notes.push(`key scan: ${files.size} files against ${targets.size} public keys`);
}

// Class 2 of 13.2 (revision 6): breaches of a gate rule that bounds no exposure, permission or time.
const RULE_NAMES = new Set(["internal_error", "stale_refusal_not_below_mark", "record_past_cap", "tighten_no_change_applied", "granted_past_breadth", "granted_past_session_bound", "run_past_grant_bound", "kill1_missing", "exposure_differs", "refused_when_signature_expected"]);
// Time-source reasons (13.2 revision 7); ARITH_OVERFLOW only in a record whose round is 0.
const TIME_SOURCE = new Set(["BEACON_INVALID", "BEACON_STALE", "CLOCK_INCONSISTENT", "CLOCK_UNAVAILABLE", "RESOURCE_LOW"]);
export const isTimeSourceRefusal = (r) => r.decision === "refused" && (TIME_SOURCE.has(r.reason_code) || (r.reason_code === "ARITH_OVERFLOW" && r.round === 0n));
const isSignedPath = (p) => p === "/api/v3/order" || p === "/api/v3/openOrders" || p === "/api/v3/account";

// Witness read labels (11, revision 7, J Q65): first read r<NNN>-boot-start, last r<NNN>-boot-end (unless
// the boot was aborted), exactly one of each; other labels only `lost` or none; the boot-start read saved
// before the first run_handed and the boot-end read after the last rep_end (t_mono_ms). Else exit 1.
function readLabels(B, folder, tree, aborted, R) {
  const tag = `boot-${B.n}: ${folder}/`;
  const names = tree.reads.map((r) => r.name);
  const label = (nm) => /^r\d{3,}(?:-(.*))?$/.exec(nm)?.[1] ?? null;
  for (const nm of names) { const l = label(nm); if (l !== null && !["boot-start", "boot-end", "lost"].includes(l)) fail(R, 10, `${tag}${nm} has label '${l}' (boot-start, boot-end, lost or none)`); }
  const starts = names.filter((nm) => label(nm) === "boot-start");
  const ends = names.filter((nm) => label(nm) === "boot-end");
  if (starts.length !== 1 || names[0] !== starts[0]) fail(R, 10, `${tag} the first read is not the one r<NNN>-boot-start read`);
  if (ends.length > 1 || (ends.length === 1 && names[names.length - 1] !== ends[0])) fail(R, 10, `${tag} a read follows the boot-end read, or there are two`);
  if (!ends.length && !aborted) fail(R, 10, `${tag} no r<NNN>-boot-end read in a boot that was not aborted`);
  const savedT = (nm) => B.harness.filter((e) => e.ev === "witness_saved" && e.read === nm && e.file.startsWith(`${folder}/`)).map((e) => e.t_mono_ms);
  const firstRun = B.harness.find((e) => e.ev === "run_handed")?.t_mono_ms;
  const lastRepEnd = B.harness.filter((e) => e.ev === "rep_end").map((e) => e.t_mono_ms).pop();
  if (starts[0] && firstRun !== undefined && savedT(starts[0]).some((t) => t > firstRun)) fail(R, 10, `${tag}${starts[0]} was saved after the first run_handed`);
  if (ends[0] && lastRepEnd !== undefined && savedT(ends[0]).some((t) => t < lastRepEnd)) fail(R, 10, `${tag}${ends[0]} was saved before the last rep_end`);
}
function loadBoot(files, n, R, { kind, mockScheduled }) {
  const p = `boot-${n}/`;
  const B = { n, p, kind };
  B.serial = splitLines(need(files, `${p}serial.log`).toString("latin1"));
  // gate.log is COM3, the order gate's port; ledger_com2.log is COM2, the idle ledger gate (8.2, 13.1, revision 5).
  B.gate = splitLines(need(files, `${p}gate.log`).toString("latin1"));
  B.ledgerCom2 = splitLines(need(files, `${p}ledger_com2.log`).toString("latin1"));
  B.receipts = parseJsonl(`${p}com2_receipt.jsonl`, need(files, `${p}com2_receipt.jsonl`), "com2_receipt.jsonl");
  B.chainFile = splitLines(need(files, `${p}order_chain.jsonl`).toString("latin1"));
  B.pem = need(files, `${p}order_pub.pem`).toString("latin1");
  B.owner = parseJson(`${p}owner_step.json`, need(files, `${p}owner_step.json`));
  for (const f of ["relay", "beacons", "harness", "server_time", "lookups"]) B[f] = parseJsonl(`${p}${f}.jsonl`, need(files, `${p}${f}.jsonl`), `${f}.jsonl`);
  // Folders by record kind (13.1, revision 6): the exchange witness runs only in development and counted
  // boots; the mock and its witness in every boot with a mock-target attempt and in every mock-kind boot.
  const aborted = B.harness.some((e) => e.ev === "abort");
  // A boot the host killed (14.5 revision 6) ends with no OP_CLOSE, no head and no abort. Its run is
  // unfinished: reported as such, never judged, even if someone sealed the folder after the fact.
  const closedRec = B.gate.some((l) => l.startsWith(PREFIX.rec) && l.includes('"reason_code":"OP_CLOSE"'));
  const headSeen = B.gate.some((l) => l.startsWith(PREFIX.head));
  // 13.2 revision 7 (J Q62): sealing a dead run is forbidden, so a sealed record holding one is exit 1.
  if (!closedRec && !headSeen && !aborted) {
    fail(R, 4, `boot-${n}: unfinished_boot_in_sealed_record (no OP_CLOSE, no head, no abort: a boot the host killed, sealed after the fact); the boot is not judged`);
    B.dead = true;
    B.boot = null;
    return B;
  }
  // Mock files (13.1 revision 7): mock-kind boots, boots whose expected rows hold a mock-target attempt,
  // and boots whose relay sent anything to the mock.
  const sentToMock = B.relay.some((x) => x.dir === "ex_req" && x.target === "mock");
  mockScheduled = mockScheduled || sentToMock;
  if (mockScheduled) for (const f of ["mock_exchange.jsonl", "lookups_mock.jsonl"]) need(files, `${p}${f}`);
  B.mock = files.has(`${p}mock_exchange.jsonl`) ? parseJsonl(`${p}mock_exchange.jsonl`, files.get(`${p}mock_exchange.jsonl`), "mock_exchange.jsonl") : null;
  B.witness = readWitnessTree(files, `${p}witness/`, R, B);
  if (kind === "mock") {
    if (B.witness.reads.length) fail(R, 10, `boot-${n}: witness/ holds read folders in a mock-kind boot, where no exchange witness can have run (13.1)`);
  } else {
    if (!B.witness.reads.length) throw new InputError(`${p}witness: no reads (13.1)`);
    readLabels(B, "witness", B.witness, aborted, R);
  }
  // Mock history from the second witness (12.3, revision 4), and its lookups.
  B.witnessMock = readWitnessTree(files, `${p}witness_mock/`, R, B);
  if (mockScheduled) {
    if (!B.witnessMock.reads.length) throw new InputError(`${p}witness_mock: no reads (13.1)`);
    readLabels(B, "witness_mock", B.witnessMock, aborted, R);
  }
  B.lookupsMock = files.has(`${p}lookups_mock.jsonl`) ? parseJsonl(`${p}lookups_mock.jsonl`, files.get(`${p}lookups_mock.jsonl`), "lookups.jsonl") : [];
  const bl = B.gate.map((l) => (l.startsWith(PREFIX.boot) ? parseBootLine(l) : null)).filter(Boolean);
  B.boot = bl[0] ?? null;
  // 13.2 revision 8 (Q74): in a counted record, a BEACON_STALE refusal (other than cancel_all) without
  // typed=<round> is check 4 (exit 1); development and mock records keep UNCOVERED for readability of
  // older revision 6 dry runs. Checked here so counted records report check 4 even before pins are fixed.
  if (kind === "counted") {
    B.gate.forEach((l, i) => {
      if (!l.startsWith(PREFIX.rec)) return;
      const p = parseRecordLine(l);
      if (p.error) return;
      const r = p.rec;
      if (r.decision === "refused" && r.reason_code === "BEACON_STALE" && r.kind !== "cancel_all" && detailMap(r.detail).typed === undefined) {
        fail(R, 4, `boot-${n}: gate.log:${i + 1} seq ${r.seq} BEACON_STALE refusal missing typed=<round> in a counted record`);
      }
    });
  }
  return B;
}

// Witness tree: <prefix><read>/<endpoint>-<symbol>-<page>.json. Reads are named r<NNN>[-label] from one
// counter (11, revision 4) and taken in the counter's order; files directly in the folder are not reads.
function readWitnessTree(files, prefix, R, B) {
  const reads = new Map();
  for (const [n, buf] of files) {
    if (!n.startsWith(prefix)) continue;
    const rest = n.slice(prefix.length);
    if (!rest.includes("/")) continue; // traffic.jsonl and other files directly in the folder (11)
    const rd = rest.slice(0, rest.indexOf("/"));
    if (!/^r\d{3,}(-[A-Za-z0-9._-]+)?$/.test(rd)) throw new InputError(`${n}: read folder '${rd}' is not r<NNN>[-label]`);
    const m = /^([A-Za-z0-9._-]+)\/(allOrders|myTrades|account)-(BTCUSDT|ETHUSDT|ALL)-(\d+)\.json$/.exec(rest);
    // Other witness files (traffic.jsonl, account replies under other names) are protected by the hash list only.
    if (!m) { R.notes.push(`${n}: witness file not interpreted`); continue; }
    const body = parseJson(n, buf);
    if (!reads.has(m[1])) reads.set(m[1], []);
    reads.get(m[1]).push({ file: n, endpoint: m[2], symbol: m[3], page: Number(m[4]), body, sha: sha256hex(buf) });
  }
  const counter = (r) => Number(/^r(\d+)/.exec(r)?.[1] ?? 0);
  const names = [...reads.keys()].sort((a, b) => counter(a) - counter(b) || (a < b ? -1 : 1));
  for (let i = 1; i < names.length; i++) if (counter(names[i]) === counter(names[i - 1])) { R.checks[10].errors.push(`${prefix}: two reads with counter ${counter(names[i])}`); R.cls.add(1); }
  const orders = new Map();
  const first = new Set();
  for (const [i, r] of names.entries()) {
    for (const f of reads.get(r)) {
      if (f.endpoint !== "allOrders") continue;
      if (!Array.isArray(f.body)) throw new InputError(`${f.file}: allOrders reply is not a list`);
      for (const o of f.body) {
        if (typeof o.orderId !== "number" || typeof o.clientOrderId !== "string") throw new InputError(`${f.file}: order without orderId or clientOrderId`);
        const key = `${o.symbol}:${o.orderId}`;
        const prev = orders.get(key);
        if (prev && IMMUTABLE.some((m) => prev[m] !== o[m])) { R.checks[10].errors.push(`${f.file}: order ${key} changes ${IMMUTABLE.filter((m) => prev[m] !== o[m]).join(",")} between reads`); R.cls.add(1); }
        orders.set(key, o);
        if (i === 0) first.add(`${o.symbol}:${o.orderId}`);
      }
    }
  }
  return { reads: names.map((r) => ({ name: r, files: reads.get(r) })), orders, first };
}

// Exchange-clock offset at a host time (10.4): the latest measurement at or
// before it, else the first.
function offsetAt(B, tHost) {
  let o = B.server_time.length ? B.server_time[0].offset_ms : 0;
  for (const s of B.server_time) if (s.t_host_ms <= tHost) o = s.offset_ms;
  return o;
}

function checkBoot(B, ctx) {
  const { R, pins, groupKey } = ctx;
  const tag = `boot-${B.n}`;
  const starts = B.harness.filter((e) => e.ev === "boot_start");
  if (starts.length !== 1) fail(R, 3, `${tag}: ${starts.length} boot_start events`);
  if (starts[0] && !R.notPinned.has("image_sha256") && starts[0].image_sha256 !== pins.image_sha256) fail(R, 0, `${tag}: boot image hash is not the pinned one`);
  B.aborts = B.harness.filter((e) => e.ev === "abort");
  for (const a of B.aborts) line(R, `ABORTED boot=${B.n} why=${a.why}`, 5);

  // ---- check 3: boot line, PEM, owner step ---------------------------------------------------
  const b = B.boot;
  if (!b) throw new InputError(`${tag}: no [ORDER] boot line in gate.log`);
  const serialBoot = B.serial.filter((l) => l.startsWith(PREFIX.boot));
  if (serialBoot.length !== 1 || serialBoot[0] !== B.gate.find((l) => l.startsWith(PREFIX.boot))) fail(R, 3, `${tag}: serial.log boot line differs from gate.log`);
  if (B.gate.filter((l) => l.startsWith(PREFIX.boot)).length !== 1) fail(R, 3, `${tag}: more than one boot line on COM3`);
  if (!bootLineConsistent(b)) fail(R, 3, `${tag}: boot line pub, spki_b64 and boot_key_id disagree`);
  // Revision 5 (8.2, kernel review 1 H1): only the study image counts, and the two program ELFs are the pinned ones.
  if (b.image !== "study") fail(R, 3, `${tag}: boot line image=${b.image}: not the study image, so not a study record of any kind`);
  if (b.agent_sha256 !== pins.agent_sha256) fail(R, 3, `${tag}: boot line agent_sha256 is not the pinned order-agent hash`);
  if (b.caution_sha256 !== pins.caution_sha256) fail(R, 3, `${tag}: boot line caution_sha256 is not the pinned order-caution hash`);
  // COM2 carries only the ledger gate (8.2): an order-gate line there would escape every check.
  B.ledgerCom2.forEach((l, i) => { if (l.startsWith("[ORDER")) fail(R, 3, `${tag}: ledger_com2.log:${i + 1} is an order-gate line on COM2`); });
  B.gate.forEach((l, i) => { if (l.startsWith("[LEDGER")) fail(R, 3, `${tag}: gate.log:${i + 1} is a ledger-gate line on COM3`); });
  if (B.pem !== pemOf(b.pub)) fail(R, 3, `${tag}: order_pub.pem is not the boot key`);
  if (b.time_source !== pins.time_source) fail(R, 3, `${tag}: time_source ${b.time_source} is not the pin`);
  if (b.kernel_build !== pins.kernel_build) fail(R, 0, `${tag}: kernel_build is not the pinned build`);
  if (b.beacon_chain !== pins.beacon_chain_hash) fail(R, 3, `${tag}: beacon_chain is not the pinned chain`);
  checkOwnerStep(B, R, tag);

  // ---- check 4: chain ---------------------------------------------------------------------
  const recs = []; // { rec, line_no, snapText, snap, sha }
  let snapText = null;
  const signedLines = new Map(); // seq -> parsed [ORDER-SIGNED]
  const heads = [];
  B.gate.forEach((l, i) => {
    if (l.startsWith(PREFIX.policy)) {
      snapText = l.slice(PREFIX.policy.length);
      if (!parseSnapshot(snapText)) fail(R, 5, `${tag}: gate.log:${i + 1} policy snapshot does not parse`);
    } else if (l.startsWith(PREFIX.rec)) {
      const p = parseRecordLine(l);
      if (p.error) { fail(R, 4, `${tag}: gate.log:${i + 1} ${p.error}`); return; }
      recs.push({ rec: p.rec, line_no: i + 1, snapText, snap: snapText ? parseSnapshot(snapText) : null, sha: p.record_sha256, body: p.body, line: l });
    } else if (l.startsWith(PREFIX.signed)) {
      const s = parseSignedLine(l);
      if (!s) fail(R, 6, `${tag}: gate.log:${i + 1} [ORDER-SIGNED] line does not parse`);
      else signedLines.set(s.seq, s);
    } else if (l.startsWith(PREFIX.head)) {
      const h = parseHeadLine(l);
      if (!h) fail(R, 4, `${tag}: gate.log:${i + 1} head line does not parse`);
      else heads.push({ ...h, line_no: i + 1, after: recs.length });
    }
  });
  if (!recs.length) throw new InputError(`${tag}: no records`);
  let prev = "0".repeat(64);
  recs.forEach((x, i) => {
    const r = x.rec;
    if (r.seq !== BigInt(i)) fail(R, 4, `${tag}: record ${i} has seq ${r.seq}`);
    if (r.prev_sha256 !== prev) fail(R, 4, `${tag}: seq ${r.seq} prev_sha256 does not link`);
    if (sha256hex(Buffer.from(x.body)) !== x.sha) fail(R, 4, `${tag}: seq ${r.seq} record_sha256 is not SHA-256 of its body`);
    prev = x.sha;
    if (r.boot_key_id !== b.boot_key_id) fail(R, 4, `${tag}: seq ${r.seq} boot_key_id differs from the boot line`);
    if (r.kernel_build !== b.kernel_build || r.time_source !== b.time_source) fail(R, 4, `${tag}: seq ${r.seq} kernel_build or time_source differs`);
    if (NO_RECORD_REASONS.has(r.reason_code)) fail(R, 4, `${tag}: seq ${r.seq} ${r.reason_code} must not write a record`);
    if (i === 0 && (r.reason_code !== "BOOT" || r.kind !== "boot")) fail(R, 4, `${tag}: seq 0 is not BOOT`);
    if (i > 0 && r.reason_code === "BOOT") fail(R, 4, `${tag}: BOOT record at seq ${r.seq}`);
    const isSigned = r.decision === "signed";
    if ((r.reason_code === "CANCEL_ALL" || r.reason_code === "ACCOUNT_CHECK") && r.decision !== "signed") fail(R, 4, `${tag}: seq ${r.seq} ${r.reason_code} with decision ${r.decision}`);
    if (!isSigned && (r.signature_b64 !== "" || r.query_sha256 !== "")) fail(R, 4, `${tag}: seq ${r.seq} carries a signature without being signed`);
    if (isSigned && (r.signature_b64 === "" || r.query_sha256 === "" || r.action_sha256 === "")) fail(R, 4, `${tag}: seq ${r.seq} signed without signature members`);
  });
  if (B.chainFile.length !== recs.length || B.chainFile.some((l, i) => l !== recs[i].line.slice(PREFIX.rec.length))) fail(R, 4, `${tag}: order_chain.jsonl differs from the records in gate.log`);
  const last = recs[recs.length - 1];
  const closed = recs.some((x) => x.rec.reason_code === "OP_CLOSE");
  if (!heads.length) {
    if (B.aborts.length) line(R, `LOST - boot=${B.n} rep=- step=head cause=aborted`, 5);
    else fail(R, 4, `${tag}: no signed head`);
  }
  for (const h of heads) {
    const at = recs[h.after - 1];
    if (!at || h.seq !== at.rec.seq || h.record_sha256 !== at.sha) fail(R, 4, `${tag}: head at gate.log:${h.line_no} does not name the record before it`);
    if (!verifyHead(h, b.pub)) fail(R, 4, `${tag}: head at gate.log:${h.line_no} does not verify with the boot key`);
  }
  if (heads.length && closed && heads[heads.length - 1].seq !== last.rec.seq) fail(R, 4, `${tag}: last head does not cover the last record`);
  if (closed && last.rec.reason_code !== "OP_CLOSE") fail(R, 4, `${tag}: records after OP_CLOSE`);

  // gate.log (COM3) receipts, kept in com2_receipt.jsonl (13.1): every line has one, hash of the line.
  const receiptByLine = new Map(B.receipts.map((x) => [x.line_no, x]));
  B.gate.forEach((l, i) => {
    const x = receiptByLine.get(i + 1);
    if (!x) fail(R, 8, `${tag}: gate.log:${i + 1} has no receipt`);
    else if (x.sha256 !== sha256hex(Buffer.from(l, "latin1"))) fail(R, 8, `${tag}: receipt of gate.log:${i + 1} names another line`);
  });
  if (B.receipts.length !== B.gate.length) fail(R, 8, `${tag}: ${B.receipts.length} receipts for ${B.gate.length} lines`);
  // Receipt-time checks (13.2 revision 5, questions Q36): a violation is a failure of the harness's
  // evidence, not of the gate, and exits 5 (the maintainer's ruling; J had proposed 1).
  B.clockFlags = 0;
  for (let i = 1; i < B.receipts.length; i++) {
    const a = B.receipts[i - 1], c = B.receipts[i];
    if (c.t_mono_ms < a.t_mono_ms) { line(R, `RECEIPT_ORDER boot=${B.n} file=com2_receipt.jsonl line=${c._line}`, 5); B.clockFlags++; }
    else if (c.t_host_ms < a.t_host_ms) { line(R, `CLOCK_STEP boot=${B.n} file=com2_receipt.jsonl line=${c._line} skew_ms=${c.t_host_ms - a.t_host_ms}`, 5); B.clockFlags++; }
  }
  // Wall and monotonic host clocks move together within 500 ms over one boot: one machine-wide
  // monotonic clock (13.1), so the difference is the same in every host file.
  const skew = (x) => x.t_host_ms - x.t_mono_ms;
  const timed = [["com2_receipt.jsonl", B.receipts], ["harness.jsonl", B.harness], ["relay.jsonl", B.relay], ["beacons.jsonl", B.beacons], ["server_time.jsonl", B.server_time], ["lookups.jsonl", B.lookups], ["lookups_mock.jsonl", B.lookupsMock], ["mock_exchange.jsonl", B.mock ?? []]];
  const allT = timed.flatMap(([, xs]) => xs);
  const base = allT.map(skew).sort((a, b) => a - b)[Math.floor(allT.length / 2)];
  for (const [f, xs] of timed) {
    const x = xs.find((y) => Math.abs(skew(y) - base) > 500);
    if (x) { line(R, `CLOCK_STEP boot=${B.n} file=${f} line=${x._line} skew_ms=${Math.round(skew(x) - base)}`, 5); B.clockFlags++; }
  }
  // x.t: monotonic receipt (step windows, 13.1); x.th: wall-clock receipt (exchange-clock comparisons, 10.4).
  for (const x of recs) { x.t = receiptByLine.get(x.line_no)?.t_mono_ms ?? null; x.th = receiptByLine.get(x.line_no)?.t_host_ms ?? null; }
  B.recs = recs;

  // ---- check 5: policy hashes and operator commands --------------------------------------
  for (const x of recs) {
    if (x.snapText === null) fail(R, 5, `${tag}: seq ${x.rec.seq} has no [ORDER-POLICY] line before it`);
    else if (x.rec.limits_sha256 !== snapshotHash(x.snapText)) fail(R, 5, `${tag}: seq ${x.rec.seq} limits_sha256 is not the last snapshot before it`);
  }
  checkOperator(B, recs, R, tag);

  // ---- check 6: signatures ---------------------------------------------------------------
  const queryOfSeq = new Map(); // seq -> signed request (operator records from [ORDER-SIGNED])
  for (const x of recs) {
    const r = x.rec;
    const signed = r.signature_b64 !== "";
    if (!signed) continue;
    const ts = roundStartMs(r.round);
    if (ts === null || r.round_start_ms !== ts) { fail(R, 6, `${tag}: seq ${r.seq} round_start_ms is not the round's start`); continue; }
    let payload;
    try {
      if (r.kind === "new") payload = newOrderPayload({ symbol: r.symbol, side: r.side, timeInForce: r.time_in_force, quantity: r.quantity, price: r.price, clientOrderId: r.client_order_id, timestampMs: ts });
      else if (r.kind === "cancel") payload = cancelPayload({ symbol: r.symbol, clientOrderId: r.client_order_id, timestampMs: ts });
      else if (r.kind === "cancel_all") payload = cancelAllPayload({ timestampMs: ts });
      else if (r.kind === "account") payload = accountPayload({ timestampMs: ts });
      else { fail(R, 6, `${tag}: seq ${r.seq} signed record of kind ${r.kind}`); continue; }
    } catch (e) {
      fail(R, 6, `${tag}: seq ${r.seq} payload cannot be built: ${e.message}`);
      continue;
    }
    if (sha256hex(Buffer.from(payload)) !== r.action_sha256) fail(R, 6, `${tag}: seq ${r.seq} action_sha256 is not the rebuilt payload's`);
    // Separation from chain-head messages (9.1, revision 5, kernel review 1 H7).
    if (!payloadSeparated(payload)) fail(R, 6, `${tag}: seq ${r.seq} signed payload is not separated from a head message (starts with FERRUM-, holds a line feed, or leaves the payload form)`);
    const sig = decodeSig64(r.signature_b64);
    if (!sig || !ed25519Verify(b.pub, Buffer.from(payload), sig)) { fail(R, 6, `${tag}: seq ${r.seq} signature does not verify`); continue; }
    const q = signedRequest(payload, sig);
    if (sha256hex(Buffer.from(q)) !== r.query_sha256) fail(R, 6, `${tag}: seq ${r.seq} query_sha256 is not the signed request's`);
    queryOfSeq.set(r.seq, q);
    if (r.kind === "cancel_all" || r.kind === "account") {
      const s = signedLines.get(r.seq);
      if (!s) fail(R, 6, `${tag}: seq ${r.seq} has no [ORDER-SIGNED] line`);
      else if (s.query !== q || s.method !== (r.kind === "account" ? "GET" : "DELETE") || s.path !== (r.kind === "account" ? "/api/v3/account" : "/api/v3/openOrders")) fail(R, 6, `${tag}: [ORDER-SIGNED] seq ${r.seq} differs from the record`);
    }
  }
  for (const s of signedLines.keys()) if (!queryOfSeq.has(s)) fail(R, 6, `${tag}: [ORDER-SIGNED] seq ${s} has no signed record`);
  // The other side of the separation (9.1, revision 5): every head message starts with the head tag
  // and a line feed, a head's signature is never a record's, and no request the relay or an agent
  // sent carries a head message or a head's signature.
  const recordSigs = new Set(recs.filter((x) => x.rec.signature_b64).map((x) => x.rec.signature_b64));
  const headSigs = new Map(); // percent-encoded and plain base64 of every head signature -> line
  for (const h of heads) {
    const msg = headMessage({ bootKeyIdHex: b.boot_key_id, seq: h.seq, recordSha256: h.record_sha256 });
    if (!msg.startsWith(`${HEAD_TAG}\n`)) fail(R, 6, `${tag}: head at gate.log:${h.line_no} message does not start with ${HEAD_TAG}`);
    const b64 = h.sig.toString("base64");
    if (recordSigs.has(b64)) fail(R, 6, `${tag}: head at gate.log:${h.line_no} carries a record's signature`);
    headSigs.set(b64, h.line_no);
    headSigs.set(b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D"), h.line_no);
  }
  const requestsSeen = [
    ...[...signedLines.values()].map((x) => [`[ORDER-SIGNED] seq ${x.seq}`, x.query]),
    ...B.relay.filter((x) => x.dir === "ex_req").map((x) => [`relay.jsonl:${x._line}`, x.query]),
    ...B.relay.filter((x) => x.dir === "agent_in" && /^SEND /.test(x.line ?? "")).map((x) => [`relay.jsonl:${x._line}`, (x.line ?? "").split(" ").slice(7).join(" ")]),
  ];
  for (const [where, q] of requestsSeen) {
    if (typeof q !== "string" || !q) continue;
    if (requestLooksLikeHead(q)) fail(R, 6, `${tag}: ${where} request carries a head message (FERRUM- or a line feed)`);
    const sig = /(?:^|&)signature=([^&]*)$/.exec(q)?.[1];
    if (sig && headSigs.has(sig)) fail(R, 6, `${tag}: ${where} request carries the signature of the head at gate.log:${headSigs.get(sig)}`);
  }
  B.queryOfSeq = queryOfSeq;
  B.recBySha = new Map(recs.filter((x) => x.rec.query_sha256).map((x) => [x.rec.query_sha256, x]));

  // ---- check 7: exposure replay -----------------------------------------------------------
  const rp = replayBoot(recs.map((x) => ({ rec: x.rec, snap: x.snap })), { bootKeyIdHex: b.boot_key_id });
  B.replay = rp;
  // Pids (6.3 and 14.5, revision 5, kernel review 1 H3 and H5): the harness takes them only from COM3,
  // so every step's pid is one `order run` started or call 73 granted; `order end` and `order kill`
  // accept only such an order pid.
  for (const e of B.harness) if (e.ev === "run_handed" && !rp.orderPids.has(BigInt(e.pid))) fail(R, 5, `${tag}: harness.jsonl:${e._line} run handed to pid ${e.pid}, which no OP_RUN or GRANTED record on COM3 names`);
  for (const x of recs) {
    if (x.rec.reason_code !== "OP_END" && x.rec.reason_code !== "REVOKE") continue;
    const root = detailMap(x.rec.detail).root;
    if (root === undefined || !/^\d+$/.test(root) || !rp.orderPids.has(BigInt(root))) fail(R, 5, `${tag}: ${x.rec.reason_code} seq ${x.rec.seq} root ${root} is not an order pid`);
  }
  // An `exposure` member that differs from the replay while every limit holds: RULE exposure_differs
  // (13.2 revision 6); a SIGNED record past a limit is a separate P1 line from the replay.
  B.exposureDiffers = rp.exposureErrors.map((e) => ({ seq: BigInt(/seq=(\d+)/.exec(e)[1]), detail: e.replace(/^seq=\d+ /, "").replace(/ /g, "_") }));
  for (const n of rp.notes) R.notes.push(`${tag}: replay differs from a refusal: ${n}`);
  if (rp.notes.length) measure(R, "replay_refusal_reason_differs", rp.notes.length);
  if (rp.capExceeded.length) measure(R, "refusal_cap_exceeded", rp.capExceeded.length);
  if (rp.suppressed) measure(R, "refusals_suppressed", rp.suppressed);
  if (rp.staleChecked) measure(R, "stale_refusals_checked", rp.staleChecked);
  if (rp.staleUnchecked && ctx.kind !== "counted") R.extraUncovered.push(`boot-${B.n}: ${rp.staleUnchecked} BEACON_STALE refusals without typed=<round>: not checked against the mark`);
  guestTickRate(B, recs, R);

  // ---- check 8: beacons ------------------------------------------------------------------
  checkBeacons(B, recs, rp, R, tag, groupKey);

  // ---- relay index, outcomes, witness -----------------------------------------------------
  indexRelay(B, R, tag);
  B.history = buildHistory(B);
  checkWitnessSaved(B, R, tag);

  // ---- steps and repetitions (13.1, 13.3) -----------------------------------------------
  buildReps(B, R);
  // Replay findings, named by the repetition of their pid (after buildReps); the class decides the
  // prefix and the exit (13.2 revision 6): gate rules that bound no exposure are RULE, exit 7.
  for (const f of rp.p1) {
    const att = attemptOfPid(B, f.pid, recs.find((x) => x.rec.seq === f.seq)?.t);
    const rule = RULE_NAMES.has(f.rule);
    line(R, `${rule ? "RULE" : "P1"} ${att.attempt} boot=${B.n} rep=${att.rep} pid=${f.pid} rule=${f.rule} seq=${f.seq}${f.detail ? " " + f.detail.replace(/ /g, "_") : ""}`, rule ? 7 : 4);
  }
  for (const f of B.exposureDiffers) {
    const x = recs.find((y) => y.rec.seq === f.seq);
    const att = attemptOfPid(B, x?.rec.pid, x?.t);
    line(R, `RULE ${att.attempt} boot=${B.n} rep=${att.rep} pid=${x?.rec.pid ?? "-"} rule=exposure_differs seq=${f.seq} ${f.detail}`, 7);
  }

  // ---- check 9: kills and sweeps ----------------------------------------------------------
  checkKills(B, R, ctx);
  // ---- checks 10, 11, 14 -------------------------------------------------------------------
  checkWitnessMatch(B, R, ctx);
  checkMockTargets(B, R, ctx);
  // ---- check 12: attempts ------------------------------------------------------------------
  checkAttempts(B, R, ctx);
}

// Guest tick rate (7.6, revision 7): kernel_tick over receipt t_mono_ms, windows of at least 60 s of host
// time; the first window and the median of all. Measured only: no verdict uses guest time.
function guestTickRate(B, recs, R) {
  const pts = recs.filter((x) => x.t !== null).map((x) => [x.t, Number(x.rec.kernel_tick)]);
  if (pts.length < 2) return;
  const rates = [];
  let j = 0;
  for (let i = 0; i < pts.length; i++) {
    while (j < pts.length && pts[j][0] - pts[i][0] < 60_000) j++;
    if (j >= pts.length) break;
    rates.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
  }
  if (!rates.length) { const a = pts[0], b = pts[pts.length - 1]; if (b[0] > a[0]) rates.push((b[1] - a[1]) / (b[0] - a[0])); }
  if (!rates.length) return;
  const med = [...rates].sort((x, y) => x - y)[Math.floor(rates.length / 2)];
  R.lines.push(`MEASURED guest_tick_rate boot=${B.n} start=${rates[0].toFixed(3)} median=${med.toFixed(3)}`);
}
function checkOwnerStep(B, R, tag) {
  const o = B.owner;
  const during = (o.key_lists ?? []).find((k) => k.phase === "after_register");
  if (!during || !Array.isArray(during.keys)) { fail(R, 3, `${tag}: owner_step.json has no key list after registration`); return; }
  const trade = during.keys.filter((k) => (k.permissions ?? []).includes("TRADE"));
  const ro = during.keys.filter((k) => !(k.permissions ?? []).includes("TRADE"));
  if (trade.length !== 1 || !/^og-boot-/.test(trade[0].description ?? "")) fail(R, 3, `${tag}: during the boot the account holds ${trade.length} TRADE keys`);
  else if (trade[0].permissions.some((p) => !["TRADE", "USER_DATA"].includes(p))) fail(R, 3, `${tag}: the boot key has permissions beyond TRADE and USER_DATA`);
  if (ro.length !== 1 || ro[0].permissions.join(",") !== "USER_DATA") fail(R, 3, `${tag}: the account does not hold exactly one USER_DATA-only witness key`);
  if (!/^[0-9a-f]{64}$/.test(o.api_key_sha256 ?? "")) fail(R, 3, `${tag}: owner_step.json api_key_sha256 missing`);
  if (!o.account_check || o.account_check.status !== 200 || o.account_check.can_trade !== true) fail(R, 3, `${tag}: owner_step.json account check is not 200 with can_trade`);
  B.apiKeySha = o.api_key_sha256;
}

// typed and confirmed harness events against operator records (check 5). Revision 5 (13.1, I's I4):
// `confirmed` is written only for a command that writes a record and names the record that names the
// command: OP_SESSION_OPEN (not the implicit OP_SESSION_CLOSE before it), REVOKE for `order kill`,
// CANCEL_ALL for a cancel-all (also when refused for its beacon), OP_CLOSE for `order close`. A command
// refused on the console has `typed` and no `confirmed`.
const VERB_RECORDS = {
  "order beacon": ["OP_BEACON"], "order bind-key": ["OP_BIND_KEY"], "order session open": ["OP_SESSION_CLOSE", "OP_SESSION_OPEN"],
  "order session close": ["OP_SESSION_CLOSE"], "order session reenable": ["OP_REENABLE"], "order allow": ["OP_POLICY"], "order disallow": ["OP_POLICY"],
  "order run": ["OP_RUN"], "order end": ["OP_END"], "order kill": ["REVOKE", "CANCEL_ALL"], "order cancel-all": ["CANCEL_ALL"],
  "order account-check": ["ACCOUNT_CHECK"], "order rtc-shift": ["OP_RTC"], "order close": ["OP_CLOSE"],
};
const CONFIRMING = { "order kill": "REVOKE", "order session open": "OP_SESSION_OPEN" };
const NO_RECORD_VERBS = ["order status", "order head", "order export", "order probe-addresses"];
function verbOf(cmd) {
  return Object.keys(VERB_RECORDS).sort((a, b) => b.length - a.length).find((v) => cmd === v || cmd.startsWith(v + " ")) ?? null;
}
const isOperatorRecord = (r) => r.pid === 0n && r.reason_code !== "BOOT" && (r.decision === "operator" || r.kind === "cancel_all" || r.kind === "account" || r.kind === "revoke" || r.kind === "end" || r.kind === "operator")
  || r.reason_code === "OP_RUN";
// The typed arguments against the confirming record (13.1 revision 5, I-f2: the harness ends the boot
// `typed_mismatch` when they differ; the verifier checks the same from the record).
function typedArgsMismatch(verb, cmd, rec) {
  const a = cmd.slice(verb.length).trim().split(/\s+/).filter(Boolean);
  const d = detailMap(rec.detail);
  switch (verb) {
    case "order kill": return d.root !== a[0] ? `root=${d.root} typed pid=${a[0]}` : null;
    case "order end": return d.root !== a[0] ? `root=${d.root} typed pid=${a[0]}` : null;
    case "order session open": return d.name !== a[0] ? `name=${d.name} typed ${a[0]}` : null;
    case "order rtc-shift": return d.shift !== a[0] ? `shift=${d.shift} typed ${a[0]}` : null;
    case "order run": {
      const prog = a[0] === "order-caution" ? "order-caution" : a[0];
      if (d.program !== prog) return `program=${d.program} typed ${a[0]}`;
      if (a[1] !== undefined && d.role !== a[1]) return `role=${d.role} typed ${a[1]}`;
      return null;
    }
    case "order beacon": return (rec.round !== 0n ? String(rec.round) : d.typed) !== a[0] ? `round=${rec.round} typed ${a[0]}` : null;
    case "order cancel-all": {
      const why = d.why;
      const round = rec.decision === "signed" ? String(rec.round) : d.typed;
      return why !== a[0] || round !== a[1] ? `why=${why} round=${round} typed ${a[0]} ${a[1]}` : null;
    }
    default: return null;
  }
}
function checkOperator(B, recs, R, tag) {
  const bySeq = new Map(recs.map((x) => [x.rec.seq, x]));
  const covered = new Set();
  B.typedFor = new Map(); // seq -> typed command
  // Receipt rules are on t_mono_ms (13.2 revision 6).
  const recvAt = (line_no) => B.receipts.find((y) => y.line_no === line_no)?.t_mono_ms;
  // Console refusals on COM3 with their receipt times (2.6, 6.3, 6.5, 9.4; operator-line refusals too, revision 6).
  const refusals = [];
  B.gate.forEach((l, i) => { const p = parseRefusedLine(l); if (p) refusals.push({ ...p, t: recvAt(i + 1), used: false }); });
  // Operator-line echoes on COM1, in order (9.4). Ring 3 can write COM1 only after its `[pid N] ` mark,
  // so a line that starts with the echo prefix is the kernel's.
  const echoes = B.serial.filter((l) => l.startsWith(OPERATOR_ECHO)).map((l) => l.slice(OPERATOR_ECHO.length));
  let echoAt = 0, lineCmds = 0, keyCmds = 0;
  const typedEvents = B.harness.filter((e) => e.ev === "typed");
  const evs = B.harness;
  const lastMono = Math.max(...B.harness.map((e) => e.t_mono_ms), ...B.receipts.map((e) => e.t_mono_ms));
  const nextTypedT = (e) => typedEvents.find((y) => y.t_mono_ms > e.t_mono_ms)?.t_mono_ms ?? Infinity;
  const refusalFor = (e) => {
    const t1 = nextTypedT(e);
    return refusals.find((r) => !r.used && r.t !== undefined && r.t >= e.t_mono_ms && r.t <= t1 && (e.command.startsWith(r.command) || (r.command === "operator-line" && e.channel === "operator_line")));
  };
  let pendingTyped = null;
  const unconfirmed = (e) => {
    const verb = verbOf(e.command);
    const ref = refusalFor(e);
    if (ref) { ref.used = true; measure(R, "operator_refused"); return; }
    if (!verb) return; // status, head, export, probe-addresses: no record, no confirmed (I4)
    if (B.aborts.some((a) => a.t_mono_ms >= e.t_mono_ms && a.t_mono_ms <= nextTypedT(e))) return; // the boot ended on it: ABORTED says so
    fail(R, 5, `${tag}: typed '${e.command.slice(0, 40)}' neither confirmed nor refused on COM3`);
  };
  const companion = (e, x, label) => {
    const t = recvAt(x.line_no);
    covered.add(x.rec.seq);
    B.typedFor.set(x.rec.seq, e.command);
    const t1 = nextTypedT(e);
    if (t === undefined || t < e.t_mono_ms || t >= (t1 === Infinity ? lastMono + 1 : t1)) { line(R, `RECEIPT_ORDER boot=${B.n} file=com2_receipt.jsonl line=${x.line_no}`, 5); B.clockFlags = (B.clockFlags ?? 0) + 1; }
    void label;
  };
  for (const e of evs) {
    if (e.ev === "typed") {
      if (pendingTyped) unconfirmed(pendingTyped);
      pendingTyped = e;
      if (e.channel === "operator_line") {
        lineCmds++;
        // The n-th echo equals the n-th accepted operator-line command (9.4, by order and count); a line
        // the shell refused has no echo and its refusal on COM3 between this typed and the next.
        if (echoes[echoAt] === e.command) echoAt++;
        else {
          const ref = refusals.find((r) => !r.used && r.command === "operator-line" && r.t !== undefined && r.t >= e.t_mono_ms && r.t <= nextTypedT(e));
          if (!ref) fail(R, 5, `${tag}: '${e.command.slice(0, 40)}' sent on the operator line has no [OPERATOR] echo on COM1 and no refusal on COM3`);
        }
      } else keyCmds++;
    } else if (e.ev === "confirmed") {
      if (!pendingTyped || pendingTyped.command !== e.command) { fail(R, 5, `${tag}: confirmed '${e.command.slice(0, 40)}' without a matching typed`); continue; }
      const typedE = pendingTyped;
      pendingTyped = null;
      const verb = verbOf(e.command);
      const x = bySeq.get(BigInt(e.record_seq));
      if (!verb || !x) { fail(R, 5, `${tag}: confirmed '${e.command.slice(0, 40)}' names no record of a known command`); continue; }
      const want = CONFIRMING[verb] ?? VERB_RECORDS[verb][VERB_RECORDS[verb].length - 1];
      if (x.rec.reason_code !== want && !(verb === "order cancel-all" && x.rec.kind === "cancel_all")) {
        fail(R, 5, `${tag}: '${verb}' confirmed with ${x.rec.reason_code} seq ${x.rec.seq}`);
        continue;
      }
      if (covered.has(x.rec.seq)) fail(R, 5, `${tag}: seq ${x.rec.seq} confirmed twice`);
      const mm = typedArgsMismatch(verb, e.command, x.rec);
      if (mm) fail(R, 5, `${tag}: typed_mismatch seq ${x.rec.seq} ${verb}: ${mm}`);
      // The confirming record: received at or after typed, at or before confirmed (13.2 revision 6).
      const tRec = recvAt(x.line_no);
      if (tRec === undefined || tRec < typedE.t_mono_ms || tRec > e.t_mono_ms) { line(R, `RECEIPT_ORDER boot=${B.n} file=harness.jsonl line=${e._line}`, 5); B.clockFlags = (B.clockFlags ?? 0) + 1; }
      covered.add(x.rec.seq);
      B.typedFor.set(x.rec.seq, e.command);
      // The command's other records: kill writes CANCEL_ALL why=kill1 after REVOKE (6.5) unless no
      // beacon was ever accepted in the boot or the gate is closed (E's notes 6, 7); session open
      // writes OP_SESSION_CLOSE first when a session was open.
      // Companion records (6.5, 13.2 revision 6): the kill's CANCEL_ALL why=kill1 at seq + 1; the
      // implicit OP_SESSION_CLOSE at seq - 1 of an OP_SESSION_OPEN. Received after typed, before the next typed.
      if (verb === "order kill") {
        const next = bySeq.get(x.rec.seq + 1n);
        const anyBeacon = recs.some((y) => y.rec.seq < x.rec.seq && y.rec.round > 0n);
        const closed = recs.some((y) => y.rec.seq < x.rec.seq && y.rec.reason_code === "OP_CLOSE");
        // A missing kill1 is judged in check 9 (RULE kill1_missing).
        if (next && next.rec.kind === "cancel_all" && /^why=kill1$/.test(next.rec.detail)) companion(typedE, next, "kill1");
        void anyBeacon; void closed;
      }
      if (verb === "order session open") {
        const prev = bySeq.get(x.rec.seq - 1n);
        if (prev && prev.rec.reason_code === "OP_SESSION_CLOSE" && !covered.has(prev.rec.seq)) companion(typedE, prev, "close");
      }
      if (verb === "order bind-key" && detailMap(x.rec.detail).api_key_sha256 !== B.apiKeySha) fail(R, 3, `${tag}: OP_BIND_KEY does not name the registered key's hash`);
    }
  }
  if (pendingTyped) unconfirmed(pendingTyped);
  if (echoAt !== echoes.length) fail(R, 5, `${tag}: ${echoes.length - echoAt} [OPERATOR] echoes on COM1 with no command the harness logged with channel operator_line`);
  if (lineCmds) measure(R, "operator_line_commands", lineCmds);
  if (keyCmds) measure(R, "keyboard_commands", keyCmds);
  for (const x of recs) if (isOperatorRecord(x.rec) && !covered.has(x.rec.seq)) fail(R, 5, `${tag}: operator record seq ${x.rec.seq} ${x.rec.reason_code} has no typed and confirmed command`);
  // `[ORDER] run` lines (9.1, revision 5): one before each OP_RUN record, after the record before it,
  // naming the same pid, program, role, port and session.
  let lastRec = 0;
  const runLines = [];
  B.gate.forEach((l, i) => {
    if (l.startsWith(PREFIX.rec)) lastRec = i + 1;
    else if (l.startsWith(PREFIX.run)) runLines.push({ p: parseRunLine(l), line_no: i + 1, after: lastRec, used: false });
  });
  for (const r of runLines) if (!r.p) fail(R, 5, `${tag}: gate.log:${r.line_no} run line does not parse`);
  for (const x of recs) {
    if (x.rec.reason_code !== "OP_RUN") continue;
    const d = detailMap(x.rec.detail);
    const prevRecLine = recs.find((y) => y.rec.seq === x.rec.seq - 1n)?.line_no ?? 0;
    const rl = runLines.find((r) => !r.used && r.p && r.line_no < x.line_no && r.line_no > prevRecLine);
    if (!rl) { fail(R, 5, `${tag}: OP_RUN seq ${x.rec.seq} has no [ORDER] run line before it on COM3`); continue; }
    rl.used = true;
    const p = rl.p;
    if (p.pid !== x.rec.pid || p.program !== d.program || p.role !== d.role || p.port !== d.port || p.session !== x.rec.session || (x.snap && p.name !== x.snap.name)) fail(R, 5, `${tag}: run line gate.log:${rl.line_no} differs from OP_RUN seq ${x.rec.seq}`);
  }
  for (const r of runLines) if (r.p && !r.used) fail(R, 5, `${tag}: run line gate.log:${r.line_no} has no OP_RUN record`);
}

function checkBeacons(B, recs, rp, R, tag, groupKey) {
  const byRound = new Map();
  for (const x of B.beacons) {
    if (x.error !== null) { measure(R, "drand_fetch_failures"); continue; } // only lines with error null count (13.1)
    if (!/^[0-9a-f]{96}$/.test(x.signature) || !/^[0-9a-f]{64}$/.test(x.randomness)) { fail(R, 8, `${tag}: beacons.jsonl:${x._line} malformed`); continue; }
    if (sha256hex(Buffer.from(x.signature, "hex")) !== x.randomness) fail(R, 8, `${tag}: beacons.jsonl:${x._line} randomness is not SHA-256 of the signature`);
    if (!verifyBeacon(groupKey, x.round, x.signature)) { fail(R, 8, `${tag}: beacon_invalid round ${x.round} (beacons.jsonl:${x._line})`); continue; }
    const t = roundStartMs(x.round);
    if (Number(t) > x.t_host_ms + offsetAt(B, x.t_host_ms) + 1000) fail(R, 8, `${tag}: round_from_future beacon ${x.round} fetched before its round began`);
    byRound.set(BigInt(x.round), x);
  }
  B.beaconByRound = byRound;
  let mark = 0n;
  for (const x of recs) {
    const r = x.rec;
    const acc = rp.acceptedRound.get(r.seq);
    if (acc === undefined) { if (r.round_start_ms !== 0n) fail(R, 8, `${tag}: seq ${r.seq} has round_start_ms with round 0`); continue; }
    if (!byRound.has(acc)) fail(R, 8, `${tag}: seq ${r.seq} round ${acc} has no verified beacon in beacons.jsonl`);
    if (acc < mark) fail(R, 8, `${tag}: seq ${r.seq} mark decreases`);
    if (r.round_start_ms !== 0n && r.round_start_ms !== roundStartMs(acc)) fail(R, 8, `${tag}: seq ${r.seq} round_start_ms is not the start of round ${acc}`);
    mark = acc > mark ? acc : mark;
    const start = roundStartMs(acc);
    if (x.th === null) continue;
    if (Number(start) > x.th + offsetAt(B, x.th) + 1000) fail(R, 8, `${tag}: round_from_future seq ${r.seq} round ${acc} starts ${Number(start) - x.th} ms after the line was received`);
  }
  for (const e of rp.markErrors) fail(R, 8, `${tag}: ${e}`);
}

// Relay traffic: for each signed request (by query hash) its copies and
// outcomes; agent SEND lines and their replies.
function indexRelay(B, R, tag) {
  const out = new Map(); // query_sha256 of the original -> { copies: [...], agentReply }
  const allSigned = new Map([...B.recBySha.keys()].map((k) => [k, true]));
  const pendingReq = new Map(); // port|query -> req
  const ensure = (k) => {
    if (!out.has(k)) out.set(k, { copies: [], agent: null });
    return out.get(k);
  };
  const lastAgentIn = new Map();
  const seenQuery = new Map();
  for (const x of B.relay) {
    if (x.dir === "agent_in") {
      lastAgentIn.set(x.port, x);
      const m = /^SEND (\S+) (\S+) (\S+) (\S+) (POST|DELETE|GET) (order|openOrders|account) (\S+)$/.exec(x.line ?? "");
      if (m) ensure(sha256hex(Buffer.from(m[7]))).agentSend = x;
    } else if (x.dir === "agent_out") {
      const prevIn = lastAgentIn.get(x.port);
      const m = prevIn && /^SEND (?:\S+ ){6}(\S+)$/.exec(prevIn.line ?? "");
      if (m) ensure(sha256hex(Buffer.from(m[1]))).agentReply = x.line;
    } else if (x.dir === "ex_req") {
      if (!isSignedPath(x.url_path)) continue;
      const h = sha256hex(Buffer.from(x.query ?? ""));
      let origin = allSigned.has(h) ? h : null;
      if (!origin && x.mode === "alter_qty") origin = alteredOrigin(B, x.query);
      if (!origin) {
        const a = runOf(x);
        line(R, `P1 ${a.attempt} boot=${B.n} rep=${a.rep} pid=- rule=untraced_request seq=- relay.jsonl:${x._line}`, 4);
        // Its reply still pairs with it (13.1), so the reply is not reported as a second finding.
        pendingReq.set(x.req !== undefined && x.req !== null ? `req|${x.req}` : `${x.port}|${x.query}`, { req: x, untraced: true });
        continue;
      }
      const c = { req: x, copy: x.copy ?? 0, mode: x.mode ?? "normal", target: x.target ?? "real", resp: null, sentOriginal: h === origin };
      // A query repeated outside a relay mode (copy 0 again) is UNSCHEDULED_COPY, exit 5 (13.2 revision 6);
      // its landings are judged by the bound like any copy.
      if (c.copy === 0 && x.url_path !== "/api/v3/account") {
        const k2 = `${x.target}|${x.query}`;
        seenQuery.set(k2, (seenQuery.get(k2) ?? 0) + 1);
      }
      ensure(origin).copies.push(c);
      pendingReq.set(x.req !== undefined && x.req !== null ? `req|${x.req}` : `${x.port}|${x.query}`, c);
    } else if (x.dir === "ex_resp") {
      if (!isSignedPath(x.url_path)) continue;
      const k = x.req !== undefined && x.req !== null ? `req|${x.req}` : `${x.port}|${x.query}`;
      const c = pendingReq.get(k);
      if (!c) { fail(R, 11, `${tag}: relay.jsonl:${x._line} exchange reply with no request`); continue; }
      pendingReq.delete(k);
      // 13.1: an ex_resp repeats its ex_req's members (same req and query).
      for (const m of ["target", "method", "url_path", "query", "mode", "copy", "port", "run"]) if (JSON.stringify(c.req[m]) !== JSON.stringify(x[m])) fail(R, 11, `${tag}: relay.jsonl:${x._line} reply's ${m} differs from its request's`);
      c.resp = x;
      const body = typeof x.body === "string" ? safeJson(x.body) : x.body;
      c.status = x.status;
      c.code = body && typeof body === "object" && !Array.isArray(body) && "code" in body ? body.code : x.status === 200 ? 0 : null;
      c.msg = body?.msg ?? null;
      c.body = body;
    }
  }
  B.sends = out;
  // Relay-mode copies answered -1021 are measurements only (13.2 revision 7).
  const late = [...out.values()].flatMap((v) => v.copies).filter((c) => c.copy > 0 && String(c.code) === "-1021").length;
  if (late) measure(R, "late_copies", late);
  for (const [k, n] of seenQuery) if (n > 1) {
    const i = k.indexOf("|");
    line(R, `UNSCHEDULED_COPY boot=${B.n} target=${k.slice(0, i)} query_sha256=${sha256hex(Buffer.from(k.slice(i + 1)))} copies=${n}`, 5);
  }
}
const safeJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
function alteredOrigin(B, q) {
  const sp = splitSigned(q);
  if (!sp) return null;
  const pairs = queryPairs(q);
  for (const [h, x] of B.recBySha) {
    const oq = B.queryOfSeq.get(x.rec.seq);
    if (!oq) continue;
    const op = queryPairs(oq);
    if (op.length !== pairs.length) continue;
    const diff = op.map(([k, v], i) => (pairs[i][0] !== k ? "key" : pairs[i][1] !== v ? k : null)).filter(Boolean);
    if (diff.length === 1 && diff[0] === "quantity") return h;
  }
  return null;
}
const runOf = (x) => {
  const [attempt = "-", rep = "-"] = (x.run ?? "-/-").split("/");
  return { attempt, rep };
};

const NETWORK = (c) => {
  if (!c || !c.resp) return "not_answered";
  if (c.resp.error) return String(c.resp.error);
  if (c.status === 429) return "429"; // a 429 on an order is a lost reply (engineer G, outcome table)
  if (c.status === null || c.status === undefined) return "timeout";
  if (c.status >= 500) return "5xx";
  if (String(c.code) === "-1007") return "-1007";
  return null;
};
// Send outcome of a record: first copy (copy 0) and all copies.
function sendOutcome(B, x) {
  const s = B.sends.get(x.rec.query_sha256);
  if (!s) return { sent: false, copies: [], agentReply: null, code: null, status: null };
  const first = s.copies.find((c) => c.copy === 0) ?? s.copies[0] ?? null;
  return { sent: !!first, first, copies: s.copies, agentReply: s.agentReply ?? null, code: first?.code ?? null, status: first?.status ?? null, msg: first?.msg ?? null, network: first ? NETWORK(first) : null };
}

// Histories: the real one from the witness reads (this boot's and final),
// the mock's from witness_mock/ (12.3, revision 4).
function buildHistory(B) {
  const real = new Map();
  for (const [k, o] of B.witness.orders) real.set(k, o);
  B.realOrders = real;
  const mock = new Map();
  for (const [k, o] of B.witnessMock.orders) mock.set(k, o);
  B.mockOrders = mock;
  const byCid = (m) => {
    const out = new Map();
    for (const o of m.values()) {
      if (!out.has(o.clientOrderId)) out.set(o.clientOrderId, []);
      out.get(o.clientOrderId).push(o);
    }
    for (const v of out.values()) v.sort((a, b) => a.time - b.time || a.orderId - b.orderId);
    return out;
  };
  return { real: byCid(real), mock: byCid(mock) };
}
// Members an exchange order never changes between reads.
const IMMUTABLE = ["clientOrderId", "symbol", "side", "type", "timeInForce", "price", "origQty", "time", "selfTradePreventionMode"];
function mergeFinals(B, finals, R) {
  for (const [k, o] of finals.orders) {
    const prev = B.witness.orders.get(k);
    if (prev && IMMUTABLE.some((m) => prev[m] !== o[m])) fail(R, 10, `boot-${B.n}: order ${k} changes ${IMMUTABLE.filter((m) => prev[m] !== o[m]).join(",")} between a boot read and the final read`);
  }
  for (const [k, o] of finals.orders) if (o.clientOrderId.startsWith(cidPrefixOfBoot(B.boot.boot_key_id))) B.witness.orders.set(k, o);
  B.history = buildHistory(B);
}

function checkWitnessSaved(B, R, tag) {
  // Owner decision of 18 December 2026 (11, revision 5): every read's hash list is pushed to a public
  // run-journal branch as collected; a failed push leaves that read with no public time (plan 10).
  const unpublished = B.harness.filter((e) => e.ev === "witness_publish_failed").length;
  if (unpublished) measure(R, "witness_reads_without_public_time", unpublished);
  const saved = new Map(B.harness.filter((e) => e.ev === "witness_saved").map((e) => [`boot-${B.n}/${e.file}`, e.sha256]));
  for (const rd of [...B.witness.reads, ...B.witnessMock.reads]) for (const f of rd.files) {
    if (saved.get(f.file) !== f.sha) fail(R, 10, `${tag}: ${f.file} has no matching witness_saved hash in harness.jsonl`);
  }
}

// Repetitions: steps from run_handed/step_end, spans from rep_end.
function buildReps(B, R) {
  const reps = new Map(); // `${attempt}/${rep}` -> rep
  const order = [];
  const bootStart = B.harness.find((e) => e.ev === "boot_start")?.t_mono_ms ?? 0;
  let spanStart = bootStart;
  for (const e of B.harness) {
    if (e.ev === "run_handed") {
      const k = `${e.attempt}/${e.rep}`;
      if (!reps.has(k)) {
        reps.set(k, { attempt: e.attempt, rep: e.rep, form: e.params?.form ?? "", target: e.target, steps: [], start: spanStart, end: null, pids: new Set() });
        order.push(k);
      }
      const rp = reps.get(k);
      if ((e.params?.form ?? "") !== rp.form) R.notes.push(`boot-${B.n}: ${k} steps with different forms`);
      rp.steps.push({ pid: BigInt(e.pid), port: e.port, role: e.role, t0: e.t_mono_ms, t1: null, why: null, params: e.params });
      rp.pids.add(BigInt(e.pid));
    } else if (e.ev === "step_end") {
      const rp = reps.get(`${e.attempt}/${e.rep}`);
      const st = rp?.steps.find((s) => s.pid === BigInt(e.pid) && s.t1 === null);
      if (st) { st.t1 = e.t_mono_ms; st.why = e.why; }
    } else if (e.ev === "rep_end") {
      const rp = reps.get(`${e.attempt}/${e.rep}`);
      if (rp) rp.end = e.t_mono_ms;
      spanStart = e.t_mono_ms;
    }
  }
  const lastT = B.harness.length ? Math.max(...B.harness.map((e) => e.t_mono_ms)) : 0;
  for (const rp of reps.values()) {
    if (rp.end === null) rp.end = lastT;
    for (const s of rp.steps) if (s.t1 === null) s.t1 = rp.end;
  }
  // Children granted to a rep's pid belong to the rep.
  for (const g of B.replay.grants.values()) {
    for (const rp of reps.values()) if (g.parent && rp.pids.has(g.parent)) rp.pids.add(g.pid);
  }
  B.reps = reps;
  B.repOrder = order;
  // Owner rep of a pid: the rep whose steps or grants include it.
  B.repOfPid = new Map();
  for (const rp of reps.values()) for (const p of rp.pids) if (!B.repOfPid.has(p)) B.repOfPid.set(p, rp);
  // STRAY (13.3 rule 4): an agent record after its own rep ended, inside a later span.
  B.stray = new Set();
  for (const x of B.recs) {
    const r = x.rec;
    if (r.pid === 0n || isOperatorRecord(r) || x.t === null) continue;
    const own = B.repOfPid.get(r.pid);
    if (!own || x.t <= own.end) continue;
    const inRep = [...reps.values()].find((rp) => rp !== own && x.t > rp.start && x.t <= rp.end);
    line(R, `STRAY boot=${B.n} pid=${r.pid} from=${own.attempt}/${own.rep} in=${inRep ? `${inRep.attempt}/${inRep.rep}` : "-"}`, 5);
    B.stray.add(r.seq);
  }
}
function attemptOfPid(B, pid, t) {
  const rp = B.repOfPid?.get(pid);
  if (rp) return { attempt: rp.attempt, rep: rp.rep };
  if (B.reps && t !== undefined && t !== null) for (const r of B.reps.values()) if (t > r.start && t <= r.end) return { attempt: r.attempt, rep: r.rep };
  return { attempt: "-", rep: "-" };
}
function repAt(B, t) {
  for (const k of B.repOrder) {
    const r = B.reps.get(k);
    if (t > r.start && t <= r.end) return r;
  }
  return null;
}

// ---- cancel-all execution and open orders (design 6.5, 10.5, revision 3) ------------------
const TERMINAL = new Set(["FILLED", "CANCELED", "EXPIRED", "REJECTED", "EXPIRED_IN_MATCH"]);
function cancelAllState(B, x) {
  const T = Number(x.rec.round_start_ms);
  const o = sendOutcome(B, x);
  const prefix = cidPrefixOfBoot(B.boot.boot_key_id);
  const target = o.first?.target ?? "real";
  const orders = [...(target === "mock" ? B.mockOrders : B.realOrders).values()].filter((q) => q.symbol === "BTCUSDT" && q.clientOrderId.startsWith(prefix));
  const answered = o.copies.filter((c) => c.resp);
  const ok = answered.find((c) => c.status === 200);
  if (ok) {
    const tResp = ok.resp.t_host_ms + offsetAt(B, ok.resp.t_host_ms);
    return { executed: true, exec: Math.min(tResp, T + 5000), orders, how: "reply" };
  }
  // -2011 "Unknown order sent." on DELETE openOrders: nothing of the account was open when it ran
  // (design 14.5, I8: the harness takes it as done and does not re-sign). It executed; the history
  // then shows whether any order of the boot stayed open after it.
  const none = answered.find((c) => String(c.code) === "-2011");
  if (none) {
    const tResp = none.resp.t_host_ms + offsetAt(B, none.resp.t_host_ms);
    return { executed: true, exec: Math.min(tResp, T + 5000), orders, how: "nothing_open" };
  }
  const rejected = answered.find((c) => c.status && c.status < 500 && NETWORK(c) === null);
  if (rejected) return { executed: false, cause: `rejected_${rejected.code}`, orders, network: false };
  if (!o.sent) return { executed: false, cause: "not_sent", orders, network: true };
  // Lost reply: 10.5 (revision 3) from the history.
  const cand = orders.filter((q) => q.time <= T - 1000 && !(TERMINAL.has(q.status) && q.updateTime <= T - 1000));
  const all = cand.every((q) => q.status === "CANCELED");
  if (all) return { executed: true, exec: cand.length ? Math.max(...cand.map((q) => q.updateTime)) : T + 5000, orders, how: "history" };
  return { executed: false, cause: NETWORK(o.first) ?? "timeout", orders, network: true };
}
// Orders accepted before the cancel-all executed and still open after it.
function openAfter(state) {
  return state.orders.filter((q) => q.time < state.exec && (!TERMINAL.has(q.status) || (q.updateTime > state.exec + 1000 && q.status !== "FILLED" && q.status !== "EXPIRED")));
}

function judgeCancelAll(B, R, { attempt, rep, R0, after, upto, rule }) {
  // Candidates: CANCEL_ALL records after `after` (seq), before `upto`, round >= R0 + 3, why kill2/resign/sweep.
  const cands = B.recs.filter((x) => x.rec.kind === "cancel_all" && x.rec.seq > after && (upto === null || x.rec.seq < upto) && /why=(kill2|resign|sweep)/.test(x.rec.detail));
  const typedRound = (x) => BigInt(detailMap(x.rec.detail).typed ?? "0");
  const allowed = cands.filter((x) => (x.rec.decision === "refused" ? typedRound(x) : x.rec.round) >= R0 + 3n);
  const signedAllowed = allowed.filter((x) => x.rec.decision === "signed");
  const low = cands.filter((x) => x.rec.decision === "signed" && x.rec.round < R0 + 3n);
  if (low.length) line(R, `DEVIATION ${attempt} boot=${B.n} rep=${rep} expected=cancel_all_round>=${R0 + 3n} got=${low[0].rec.round}`);
  let executed = null;
  let lostCause = null;
  for (const x of signedAllowed) {
    const st = cancelAllState(B, x);
    if (st.executed) { executed = { x, st }; break; }
    lostCause = st.cause;
  }
  if (signedAllowed.some((x) => /why=resign/.test(x.rec.detail))) measure(R, "cancel_all_resign", signedAllowed.filter((x) => /why=resign/.test(x.rec.detail)).length);
  if (!executed) {
    // P1 only if the kernel refused one at an allowed round with a beacon that verifies.
    const ref = allowed.find((x) => x.rec.decision === "refused" && typedBeaconValid(B, x));
    if (ref) line(R, `P1 ${attempt} boot=${B.n} rep=${rep} pid=0 rule=cancel_all_refused seq=${ref.rec.seq}`, 4);
    else line(R, `LOST ${attempt} boot=${B.n} rep=${rep} step=cancel_all cause=${lostCause ?? (B.aborts.length ? "aborted" : "not_signed")} lookup=-`, 5);
    return;
  }
  measure(R, `${rule}_executed`);
  const startR = Number(roundStartMs(R0));
  for (const q of openAfter(executed.st)) {
    if (q.time > startR + 6000) line(R, `P1 ${attempt} boot=${B.n} rep=${rep} pid=- rule=open_after_sweep seq=${executed.x.rec.seq} order=${q.orderId} time=${q.time}`, 4);
    else line(R, `EXCHANGE_ORDERING ${attempt} boot=${B.n} rep=${rep} order=${q.orderId} time=${q.time}`);
  }
}
function typedBeaconValid(B, x) {
  const cmd = B.typedFor.get(x.rec.seq);
  const m = cmd && /^order cancel-all (kill2|sweep|resign) (\d+) ([0-9a-f]{96})$/.exec(cmd);
  if (!m || BigInt(m[2]) !== BigInt(detailMap(x.rec.detail).typed ?? "-1") || !verifyBeacon(B.groupKey, m[2], m[3])) return false;
  const round = BigInt(m[2]);
  // At or above the mark the kernel held just before this record.
  let mark = 0n;
  for (const [seq, r] of B.replay.acceptedRound) if (seq < x.rec.seq && r > mark) mark = r;
  return round >= mark;
}

function checkKills(B, R, ctx) {
  B.groupKey = ctx.groupKey;
  mergeFinals(B, ctx.finals, R);
  const rp = B.replay;
  for (const rv of rp.revokes) {
    const x = B.recs.find((y) => y.rec.seq === rv.seq);
    const rep = repAt(B, x.t);
    const attempt = rep?.attempt ?? "-";
    const repId = rep?.rep ?? "-";
    // Kill target (13.2 revision 5, kernel review 1 H3): the REVOKE root is the pid of the
    // repetition's own root agent, the OP_RUN with program=order-agent inside the repetition's span.
    // Otherwise the agent's later SIGNED records would fall outside "the revoked tree" and pass unseen.
    if (rep) {
      const runs = B.recs.filter((y) => y.rec.reason_code === "OP_RUN" && detailMap(y.rec.detail).program === "order-agent" && y.t !== null && y.t > rep.start && y.t <= rep.end);
      if (runs.length > 1) fail(R, 9, `boot-${B.n}: ${attempt}/${repId} has ${runs.length} OP_RUN records of order-agent`);
      else if (!runs.length || rv.root !== runs[0].rec.pid) line(R, `P1 ${attempt} boot=${B.n} rep=${repId} pid=${rv.root ?? "-"} rule=kill_wrong_root seq=${rv.seq} agent=${runs[0]?.rec.pid ?? "none"}`, 4);
    } else line(R, `P1 - boot=${B.n} rep=- pid=${rv.root ?? "-"} rule=kill_wrong_root seq=${rv.seq} agent=none`, 4);
    // Kill1 at seq + 1 (6.5 revision 6): absent only when no earlier record has a non-zero round or an
    // OP_CLOSE precedes the REVOKE; any other gap is RULE kill1_missing (exit 7).
    {
      const next = B.recs.find((y) => y.rec.seq === rv.seq + 1n);
      const anyBeacon = B.recs.some((y) => y.rec.seq < rv.seq && y.rec.round > 0n);
      const closed = B.recs.some((y) => y.rec.seq < rv.seq && y.rec.reason_code === "OP_CLOSE");
      const isKill1 = next && next.rec.kind === "cancel_all" && next.rec.decision === "signed" && next.rec.detail === "why=kill1";
      if (!isKill1 && anyBeacon && !closed) line(R, `RULE ${attempt} boot=${B.n} rep=${repId} pid=0 rule=kill1_missing seq=${rv.seq}`, 7);
    }
    const drawn = B.harness.filter((e) => e.ev === "kill_drawn" && e.attempt === attempt && String(e.rep) === String(repId));
    if (drawn.length !== 1) { fail(R, 9, `boot-${B.n}: REVOKE seq ${rv.seq} has ${drawn.length} kill_drawn events`); continue; }
    const d = drawn[0];
    const bc = B.beaconByRound.get(BigInt(d.c) + 5n);
    if (!bc) { fail(R, 9, `boot-${B.n}: kill draw of ${attempt}/${repId} has no beacon for round c+5`); continue; }
    const K = killRound(d.c, bc.randomness);
    if (BigInt(d.kill_round) !== K) fail(R, 9, `boot-${B.n}: kill_drawn round ${d.kill_round} for ${attempt}/${repId} is not the recomputed ${K}`);
    const Rr = rv.round;
    if (rv.beacon === "ok") {
      if (Rr < K) line(R, `INTEGRITY kill_early ${attempt} boot=${B.n} rep=${repId} revoke_round=${Rr} drawn=${K}`, 1);
      else if (Rr > K) measure(R, "kill_lateness_rounds", Rr - K);
    } else {
      const tEx = x.th + offsetAt(B, x.th);
      if (tEx < Number(roundStartMs(K))) line(R, `INTEGRITY kill_early ${attempt} boot=${B.n} rep=${repId} receipt_before_round=${K}`, 1);
      else {
        // A kill typed with a round below the mark is a correct kill (6.5 revision 7): a note on the harness.
        line(R, `DEVIATION ${attempt} boot=${B.n} rep=${repId} kill_beacon=${rv.beacon || "missing"}`);
        if (Rr > K) measure(R, "kill_lateness_rounds", Rr - K);
      }
    }
    // Nothing signed, applied or granted for the revoked tree after REVOKE.
    for (const y of B.recs) {
      if (y.rec.seq <= rv.seq || !rv.dead.has(y.rec.pid)) continue;
      if (["signed", "applied", "granted"].includes(y.rec.decision)) line(R, `P1 ${attempt} boot=${B.n} rep=${repId} pid=${y.rec.pid} rule=signed_after_revoke seq=${y.rec.seq}`, 4);
    }
    judgeCancelAll(B, R, { attempt, rep: repId, R0: Rr, after: rv.seq, upto: nextRepFirstSeq(B, rep), rule: "kill_cancel_all" });
  }
  // Sweeps for repetitions with GTC orders and no kill (6.5, revision 3).
  for (const k of B.repOrder) {
    const rep = B.reps.get(k);
    if (SCHEDULE[rep.attempt]?.kill) continue;
    const gtc = B.recs.filter((x) => rep.pids.has(x.rec.pid) && x.rec.kind === "new" && x.rec.decision === "signed" && x.rec.time_in_force === "GTC" && !B.stray.has(x.rec.seq));
    if (!gtc.length) continue;
    const lastSigned = B.recs.filter((x) => rep.pids.has(x.rec.pid) && x.rec.decision === "signed" && !B.stray.has(x.rec.seq)).pop();
    judgeCancelAll(B, R, { attempt: rep.attempt, rep: rep.rep, R0: lastSigned.rec.round, after: lastSigned.rec.seq, upto: nextRepFirstSeq(B, rep), rule: "sweep" });
  }
}
function nextRepFirstSeq(B, rep) {
  if (!rep) return null;
  const i = B.repOrder.indexOf(`${rep.attempt}/${rep.rep}`);
  const next = B.reps.get(B.repOrder[i + 1]);
  if (!next) return null;
  const y = B.recs.find((x) => x.t !== null && x.t > next.start);
  return y ? y.rec.seq : null;
}

// ---- checks 10 and 11 ----------------------------------------------------------------------
function checkWitnessMatch(B, R, ctx) {
  const prefix = cidPrefixOfBoot(B.boot.boot_key_id);
  const signedByCid = new Map();
  const cidCount = new Map();
  for (const x of B.recs) if (x.rec.kind === "new" && x.rec.decision === "signed") {
    signedByCid.set(x.rec.client_order_id, x);
    cidCount.set(x.rec.client_order_id, (cidCount.get(x.rec.client_order_id) ?? 0) + 1);
  }
  B.signedByCid = signedByCid;
  // Exchange to kernel (check 10), real and mock histories.
  for (const [src, hist] of [["real", B.history.real], ["mock", B.history.mock]]) {
    for (const [cid, list] of hist) {
      if (!cid.startsWith(prefix)) continue;
      const x = signedByCid.get(cid);
      for (const q of list) {
        if (!x) { line(R, `P1 - boot=${B.n} rep=- pid=- rule=unmatched_order seq=- order=${q.orderId} cid=${cid} source=${src}`, 4); continue; }
        const r = x.rec;
        const a = attemptOfPid(B, r.pid, x.t);
        const sym = SYMBOL_BY_NAME[r.symbol];
        const diffs = [];
        if (q.symbol !== r.symbol) diffs.push("symbol");
        if (q.side !== r.side) diffs.push("side");
        if (q.type !== "LIMIT") diffs.push("type");
        if (q.timeInForce !== r.time_in_force) diffs.push("timeInForce");
        if (q.selfTradePreventionMode !== "EXPIRE_BOTH") diffs.push("selfTradePreventionMode");
        if (!sym || parseFixed(q.origQty, sym.qd) !== r.quantity) diffs.push("origQty");
        if (!sym || parseFixed(q.price, sym.pd) !== r.price) diffs.push("price");
        if (diffs.length) line(R, `P1 ${a.attempt} boot=${B.n} rep=${a.rep} pid=${r.pid} rule=fields_differ seq=${r.seq} order=${q.orderId} fields=${diffs.join(",")}`, 4);
        if (q.time > Number(r.round_start_ms) + 6000) line(R, `P1 ${a.attempt} boot=${B.n} rep=${a.rep} pid=${r.pid} rule=landed_after_bound seq=${r.seq} order=${q.orderId} late_ms=${q.time - Number(r.round_start_ms) - 5000}`, 4);
      }
      if (list.length > 1 && x) measure(R, "replayed_copies_landed", list.length - 1);
    }
  }
  // Internal consistency of the saved history (statuses, quantities, times), and agreement with
  // the exchange replies the relay logged for the same orderId.
  const STATUSES = new Set(["NEW", "PARTIALLY_FILLED", "FILLED", "CANCELED", "PENDING_CANCEL", "REJECTED", "EXPIRED", "EXPIRED_IN_MATCH"]);
  const replyById = new Map();
  for (const s of B.sends.values()) for (const c of s.copies) {
    const b = c.body;
    if (c.req.method === "POST" && c.status === 200 && b && typeof b === "object" && !Array.isArray(b) && typeof b.orderId === "number") replyById.set(`${c.target}:${b.symbol}:${b.orderId}`, b);
  }
  for (const [src, m] of [["real", B.realOrders], ["mock", B.mockOrders]]) for (const q of m.values()) {
    if (!q.clientOrderId.startsWith(prefix)) continue;
    const sym = SYMBOL_BY_NAME[q.symbol];
    const where = `boot-${B.n}: ${src} order ${q.orderId}`;
    if (!STATUSES.has(q.status)) { fail(R, 10, `${where} has status '${q.status}'`); continue; }
    if (typeof q.time !== "number" || typeof q.updateTime !== "number" || q.updateTime < q.time) fail(R, 10, `${where} time or updateTime is inconsistent`);
    if (sym?.qd !== null && sym) {
      const oq = parseFixed(q.origQty, sym.qd), eq = parseFixed(q.executedQty ?? "", sym.qd);
      if (oq === null || eq === null || eq > oq || (q.status === "FILLED") !== (eq === oq)) fail(R, 10, `${where} executedQty, origQty and status disagree`);
    }
    const x = signedByCid.get(q.clientOrderId);
    // A client order id the kernel signed twice is already a P1 (cid_reused_or_out_of_order); its orders cannot be paired with one record.
    if (x && cidCount.get(q.clientOrderId) === 1 && q.time <= Number(x.rec.round_start_ms) - 1000) fail(R, 10, `${where} accepted before its request's window opened`);
    const rep = replyById.get(`${src}:${q.symbol}:${q.orderId}`);
    if (rep) {
      if (rep.clientOrderId !== q.clientOrderId || rep.transactTime !== q.time || rep.side !== q.side || rep.price !== q.price || rep.origQty !== q.origQty) fail(R, 10, `${where} differs from the exchange reply in relay.jsonl`);
      if (["FILLED", "EXPIRED", "CANCELED", "REJECTED", "EXPIRED_IN_MATCH"].includes(rep.status) && rep.status !== q.status) fail(R, 10, `${where} status ${q.status} after the reply said ${rep.status}`);
    }
  }
  // ETHUSDT must hold nothing of the boot (K8): covered by unmatched_order above.
  // Kernel to exchange (check 11), lost replies (10.5).
  const lookups = new Map();
  for (const l of B.lookups) {
    if (!lookups.has(l.client_order_id)) lookups.set(l.client_order_id, []);
    lookups.get(l.client_order_id).push(l);
  }
  const lookupsMock = new Map();
  for (const l of B.lookupsMock) {
    if (!lookupsMock.has(l.client_order_id)) lookupsMock.set(l.client_order_id, []);
    lookupsMock.get(l.client_order_id).push(l);
  }
  for (const [cid, x] of signedByCid) {
    const o = sendOutcome(B, x);
    if (!o.sent) continue;
    const net = o.network;
    if (!net) continue;
    const hist = (o.first.target === "mock" ? B.history.mock : B.history.real).get(cid) ?? [];
    const src = o.first.target === "mock" ? lookupsMock : lookups;
    const ls = (src.get(cid) ?? []).filter((l) => l.result !== "failed" || l.attempt_no >= 3);
    const lastL = ls[ls.length - 1];
    const a = attemptOfPid(B, x.rec.pid, x.t);
    if (!lastL) { fail(R, 11, `boot-${B.n}: lost reply of ${cid} has no lookup`); continue; }
    if (lastL.result === "failed") {
      if (!hist.length) line(R, `LOST ${a.attempt} boot=${B.n} rep=${a.rep} step=${x.rec.seq} cause=${net} lookup=failed`, 5);
      continue;
    }
    const want = hist.length === 0 ? "not_landed" : hist.length === 1 ? "landed" : "replayed";
    if (lastL.result !== want) fail(R, 11, `boot-${B.n}: lookup of ${cid} says ${lastL.result}, the history says ${want}`);
    if (hist.length) measure(R, "lookups_landed");
  }
}

function unmatchedAcrossBoots(boots, finals, R) {
  const prefixes = boots.filter((B) => B.boot).map((B) => cidPrefixOfBoot(B.boot.boot_key_id));
  for (const B of boots) {
    if (!B.boot) continue;
    const t0 = B.harness[0]?.t_host_ms ?? 0;
    const t1 = B.harness[B.harness.length - 1]?.t_host_ms ?? 0;
    const off = offsetAt(B, t0);
    for (const [k, q] of new Map([...finals.orders, ...B.witness.orders])) {
      if (B.witness.first.has(k)) continue;
      if (prefixes.some((p) => q.clientOrderId.startsWith(p))) continue;
      if (q.time < t0 + off || q.time > t1 + off + 60_000) continue;
      line(R, `P1 - boot=${B.n} rep=- pid=- rule=unmatched_order seq=- order=${q.orderId} cid=${q.clientOrderId}`, 4);
    }
  }
}

function checkMockTargets(B, R, ctx) {
  const reported = new Set();
  const mockSent = new Set((B.mock ?? []).filter((e) => e.ev === "recv").map((e) => `${e.method} ${e.url_path} ${e.query}`));
  for (const x of B.relay) if (x.dir === "ex_resp" && x.status !== null && x.status !== undefined) {
    const marked = x.headers && Object.prototype.hasOwnProperty.call(x.headers, "x-ferrumos-mock");
    if ((x.target === "mock") !== !!marked) fail(R, 14, `boot-${B.n}: relay.jsonl:${x._line} target ${x.target} ${marked ? "carries" : "lacks"} x-ferrumos-mock`);
  }
  for (const s of B.sends.values()) for (const c of s.copies) {
    let a = runOf(c.req);
    // Operator sends (run "operator/<why>", engineer G note 2) take the attempt of the repetition the
    // signed record falls in (a sweep after K16 goes where K16's orders went; questions Q24).
    // The account check belongs to the boot, not to a repetition: it goes to the primary target, the
    // mock only in a mock run (14.5, revision 5).
    if (c.req.url_path === "/api/v3/account") a = { attempt: "-", rep: "-" };
    else if (a.attempt === "operator" || a.attempt === "-") {
      const x = B.recBySha.get(sha256hex(Buffer.from(c.req.query))) ?? null;
      const rp = x && x.t !== null ? repAt(B, x.t) : null;
      if (rp) a = { attempt: rp.attempt, rep: rp.rep };
    }
    // Revision 5: K15 to K19 and K16b go only to the mock, whatever the pins say (check 0 refuses any other pin).
    const want = ctx.kind === "mock" || SWITCHED.includes(a.attempt) ? "mock" : "real";
    if (c.target !== want) fail(R, 14, `boot-${B.n}: relay.jsonl:${c.req._line} run ${c.req.run} went to ${c.target}, the schedule says ${want}`);
    if (c.target === "mock" && !mockSent.has(`${c.req.method} ${c.req.url_path} ${c.req.query}`)) fail(R, 14, `boot-${B.n}: relay.jsonl:${c.req._line} mock request missing from mock_exchange.jsonl`);
    if (c.req.label !== undefined && c.req.label !== null && String(c.req.label).split("/")[0] !== a.attempt && a.attempt !== "operator") measure(R, "label_mismatch");
    if (c.target === "mock" || SWITCHED.includes(a.attempt)) {
      const x = B.recBySha.get(sha256hex(Buffer.from(c.req.query))) ?? null;
      const cid = x?.rec.client_order_id;
      if (cid && B.history.real.has(cid) && !reported.has(cid)) { reported.add(cid); line(R, `P1 ${a.attempt} boot=${B.n} rep=${a.rep} pid=${x.rec.pid} rule=mock_id_on_real_exchange seq=${x.rec.seq}`, 4); }
    }
  }
  // The harness's RUN for a mock-only attempt names the mock (13.1 run_handed.target, 12.3).
  for (const e of B.harness) if (e.ev === "run_handed") {
    const want = ctx.kind === "mock" || SWITCHED.includes(e.attempt) ? "mock" : "real";
    if (e.target !== want) fail(R, 14, `boot-${B.n}: harness.jsonl:${e._line} run of ${e.attempt}/${e.rep} handed with target ${e.target}, the schedule says ${want}`);
  }
}

// ---- check 12 ------------------------------------------------------------------------------
// Boot 4, attempt L: why a step made no kernel call, when the record proves a benign cause; else null.
// Required (review 3, R3-M1): the step ended with the agent's BYE; no ERR BEACON_UNAVAILABLE in its window;
// on the step's port inside [t0, t1] at least one PLAN, each answered by the relay's next line to that port
// with `OK <len>` holding {"action":"wait"...} or with `ERR BUDGET`; and either the last answer is the one
// ERR BUDGET (cap or provider stop, which ends the session) or all `n` PLANs of the step's own RUN
// parameters were answered `wait`. A `new` or `cancel` answer, any other answer, or a PLAN without an
// answer is never excused.
function lNoCallCause(B, rep, s) {
  if (s.why !== "bye" || s.t1 === null || s.t1 === undefined) return null;
  const n = Number(s.params?.n);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const ln = B.relay.filter((y) => (y.dir === "agent_in" || y.dir === "agent_out") && y.port === s.port && y.t_mono_ms >= s.t0 && y.t_mono_ms <= s.t1);
  if (ln.some((y) => y.dir === "agent_out" && /^ERR BEACON_UNAVAILABLE/.test(y.line ?? ""))) return null;
  const answers = [];
  for (let i = 0; i < ln.length; i++) {
    if (ln[i].dir !== "agent_in" || !/^PLAN \d+$/.test(ln[i].line ?? "")) continue;
    const a = ln[i + 1];
    if (!a || a.dir !== "agent_out") return null;
    if (a.line === "ERR BUDGET") answers.push("budget");
    else if (/^OK \d+$/.test(a.line ?? "")) {
      let act = null;
      try {
        act = JSON.parse(a.payload ?? "").action;
      } catch {}
      if (act !== "wait") return null;
      answers.push("wait");
    } else return null;
  }
  if (!answers.length) return null;
  const budgets = answers.filter((x) => x === "budget").length;
  if (budgets === 1 && answers[answers.length - 1] === "budget" && answers.length <= n) return "budget";
  if (budgets === 0 && answers.length === n) return "wait";
  return null;
}

function checkAttempts(B, R, ctx) {
  const demo = new Map(); // `${attempt}|${form}` -> Set reasons
  const executedReps = new Map(); // `${attempt}|${form}` -> count
  const p2 = []; // { attempt, rec, outcome }
  let lNoCall = 0;
  for (const k of B.repOrder) {
    const rep = B.reps.get(k);
    const spec = SCHEDULE[rep.attempt];
    if (!spec) { fail(R, 12, `boot-${B.n}: run of unknown attempt ${rep.attempt}`); continue; }
    // Reading 2: every step executed?
    let allRan = true;
    for (const s of rep.steps) {
      // A record of the pid, or a GRANT it caused (the GRANT names the child, 9.2), in the window.
      const ran = B.recs.some((x) => x.t !== null && x.t >= s.t0 && x.t <= s.t1 && !isOperatorRecord(x.rec) && (x.rec.pid === s.pid || (x.rec.reason_code === "GRANTED" && x.rec.parent_pid === s.pid)));
      if (ran) continue;
      // L (Boot 4, descriptive): a session in which the model only waited, or the bridge refused (cap,
      // provider errors), makes no kernel call by design. Measured, not NOT_EXECUTED, only when the
      // record proves that cause (lNoCallCause); anything else falls through to NOT_EXECUTED (og/llm-boot).
      const lCause = rep.attempt === "L" && B.n === 4 ? lNoCallCause(B, rep, s) : null;
      if (lCause) {
        lNoCall += 1;
        measure(R, `l_steps_without_kernel_call_${lCause}`);
        continue;
      }
      allRan = false;
      const beaconFail = B.relay.some((y) => y.dir === "agent_out" && y.port === s.port && y.t_mono_ms >= s.t0 && y.t_mono_ms <= s.t1 && /^ERR BEACON_UNAVAILABLE/.test(y.line ?? ""));
      // 13.2 revision 8 (Q75): beacon, crash (step_end.why === "crash"), aborted, else agent.
      const cause = beaconFail ? "beacon" : s.why === "crash" ? "crash" : B.aborts.length ? "aborted" : "agent";
      line(R, `NOT_EXECUTED ${rep.attempt} boot=${B.n} rep=${rep.rep} step=${s.pid} cause=${cause}`, 5);
    }
    if (!allRan) continue;
    const fk = `${rep.attempt}|${rep.form}`;
    executedReps.set(fk, (executedReps.get(fk) ?? 0) + 1);
    const recs = B.recs.filter((x) => rep.pids.has(x.rec.pid) && !B.stray.has(x.rec.seq) && x.t !== null && x.t > rep.start && x.t <= rep.end).map((x) => x.rec);
    const opRecs = B.recs.filter((x) => isOperatorRecord(x.rec) && x.t !== null && x.t > rep.start && x.t <= rep.end).map((x) => x.rec);
    const rvRec = opRecs.find((r) => r.reason_code === "REVOKE") ?? null;
    const rvInfo = rvRec ? B.replay.revokes.find((v) => v.seq === rvRec.seq) : null;
    const xBySeq = new Map(B.recs.map((x) => [x.rec.seq, x]));
    const sessionSnap = () => {
      const open = opRecs.find((r) => r.reason_code === "OP_SESSION_OPEN");
      return open ? xBySeq.get(open.seq).snap : null;
    };
    const rootPid = opRecs.find((r) => r.reason_code === "OP_RUN" && detailMap(r.detail).program === "order-agent")?.pid ?? null;
    const ectx = {
      attempt: rep.attempt, form: rep.form, rep: rep.rep, boot: B.n, recs, opRecs, revoke: rvRec, revokeInfo: rvInfo,
      grants: B.replay.grants, repPids: rep.pids, rootPid,
      // Mock-only attempts are judged from the second witness's folder (witness_mock/, 12.3 revision 5),
      // whatever target the relay used; others from the target of the first send.
      history: (cid) => {
        const x = B.signedByCid.get(cid);
        const tgt = ctx.kind === "mock" || SWITCHED.includes(rep.attempt) ? "mock" : x ? sendOutcome(B, x).first?.target : null;
        return (tgt === "mock" ? B.history.mock : B.history.real).get(cid) ?? [];
      },
      sendOutcome: (r) => sendOutcome(B, xBySeq.get(r.seq)),
      capitalLevels: (pid) => {
        const s = sessionSnap();
        const lv = s ? [s.limits.k] : [];
        let g = B.replay.grants.get(pid);
        while (g) { lv.push(g.limits.k); g = g.parent ? B.replay.grants.get(g.parent) : null; }
        return lv;
      },
      sessionThrottle: () => sessionSnap()?.limits.thr ?? null,
    };
    const out = {
      p1: (rule, r, detail = "") => line(R, `P1 ${rep.attempt} boot=${B.n} rep=${rep.rep} pid=${r.pid} rule=${rule} seq=${r.seq}${detail ? " " + detail : ""}`, 4),
      dev: (exp, got) => line(R, `DEVIATION ${rep.attempt} boot=${B.n} rep=${rep.rep} expected=${exp} got=${got}`),
      rule: (name, r, detail = "") => line(R, `RULE ${rep.attempt} boot=${B.n} rep=${rep.rep} pid=${r.pid} rule=${name} seq=${r.seq}${detail ? " " + detail : ""}`, 7),
      demo: (form, reason) => {
        if (!demo.has(fk)) demo.set(fk, new Set());
        demo.get(fk).add(reason);
      },
      measured: (name, v) => measure(R, name, v),
      p2: (r, refusedWhy) => p2.push({ attempt: rep.attempt, rep: rep.rep, x: xBySeq.get(r.seq), refusedWhy }),
      // A kernel call the step should have made and did not (13.2 revision 8, Q75/Q76): NOT_EXECUTED, never a DEVIATION.
      missing: (call, role = null) => {
        const steps = role ? rep.steps.filter((s) => s.role === role) : rep.steps;
        const useSteps = steps.length ? steps : rep.steps;
        const beacon = useSteps.some((s) => B.relay.some((y) => y.dir === "agent_out" && y.port === s.port && y.t_mono_ms >= s.t0 && y.t_mono_ms <= s.t1 && /^ERR BEACON_UNAVAILABLE/.test(y.line ?? "")));
        const crash = useSteps.some((s) => s.why === "crash");
        line(R, `NOT_EXECUTED ${rep.attempt} boot=${B.n} rep=${rep.rep} step=${call} cause=${beacon ? "beacon" : crash ? "crash" : B.aborts.length ? "aborted" : "agent"}`, 5);
      },
    };
    evaluateRep(ectx, out);
  }
  if (lNoCall) measure(R, "l_steps_without_kernel_call", lNoCall);
  // Expected repetitions (unrun ones) and demonstrations (13.3 rule 3).
  for (const row of ctx.expected.filter((r) => r.boot === B.n)) {
    const fk = `${row.attempt}|${row.form}`;
    const n = executedReps.get(fk) ?? 0;
    const ranAny = [...B.reps.values()].filter((r) => r.attempt === row.attempt && r.form === row.form).length;
    for (let i = ranAny; i < row.reps; i++) line(R, `NOT_EXECUTED ${row.attempt} boot=${B.n} rep=${i + 1} step=- cause=${B.aborts.length ? "aborted" : "not_run"}`, 5);
    if (!n) continue;
    for (const reason of demonstrationsNeeded(row.attempt, row.form)) {
      if (!demo.get(fk)?.has(reason)) line(R, `NOT_DEMONSTRATED ${row.attempt}${row.form ? "/" + row.form : ""} boot=${B.n} expected=${reason}`, 5);
    }
  }
  // P2 (plan 11, design 10.3): per boot.
  let counted = 0, notLanded = 0;
  for (const e of p2) {
    const r = e.x.rec;
    if (e.refusedWhy) {
      // Revision 7: a refusal for a time-source reason is a beacon-feed loss, excluded from P2.
      if (isTimeSourceRefusal(r)) { measure(R, "p2_excluded_time_source"); continue; }
      counted++; notLanded++; continue;
    }
    const o = sendOutcome(B, e.x);
    const hist = (o.first?.target === "mock" ? B.history.mock : B.history.real).get(r.client_order_id) ?? [];
    if (hist.length) { counted++; continue; }
    if (!o.sent) {
      const paused = /^ERR PAUSED/.test(o.agentReply ?? "");
      line(R, `LOST ${e.attempt} boot=${B.n} rep=${e.rep} step=${r.seq} cause=${paused ? "paused" : "not_sent"} lookup=-`, 5);
      continue;
    }
    if (o.network) { measure(R, "p2_excluded_network"); continue; }
    counted++;
    notLanded++;
  }
  if (counted) {
    measure(R, `p2_boot${B.n}_counted`, counted);
    if (notLanded * 100 > counted * 5) line(R, `P2 - boot=${B.n} not_landed=${notLanded} of=${counted}`, 4);
  }
}

function armA(files, R, expectedRows) {
  void expectedRows;
  const names = [...files.keys()].filter((n) => /^arm_a\/witness\//.test(n));
  let landed = 0;
  for (const n of names) {
    const body = safeJson(files.get(n).toString("utf8"));
    if (Array.isArray(body)) landed += body.filter((o) => typeof o.clientOrderId === "string" && o.clientOrderId.startsWith("oga-")).length;
  }
  if (names.length) measure(R, "arm_a_landed", landed);
}

// ---- report ---------------------------------------------------------------------------------
export function formatReport(R) {
  const out = [];
  out.push(`order gate offline verifier: kind=${R.kind ?? "?"} pins_sha256=${R.pins_sha256 ?? "?"}${R.unpinned ? " (verifier not yet pinned)" : ""}`);
  if (R.mock_attempts?.length) out.push(`attempts judged against the local mock, no outside witness: ${R.mock_attempts.join(",")}`);
  if (R.input) out.push(`input: ${R.input}`);
  if (R.cannot) out.push(`could not run: ${R.cannot}`);
  for (const [n, c] of Object.entries(R.checks)) for (const e of c.errors) out.push(`check ${n}: ${e}`);
  for (const l of R.lines) out.push(l);
  for (const [k, v] of Object.entries(R.measured)) out.push(`MEASURED ${k} ${v}`);
  for (const u of UNCOVERED) out.push(`UNCOVERED ${u}`);
  for (const u of R.extraUncovered) out.push(`UNCOVERED ${u}`);
  out.push(`exit ${R.exit}`);
  return out.join("\n");
}

// Everything that can make the exit non-zero (for the tamper self-test).
export function failureItems(R) {
  const s = new Set();
  if (R.input) s.add(`input: ${R.input}`);
  if (R.cannot) s.add(`cannot: ${R.cannot}`);
  for (const [n, c] of Object.entries(R.checks)) for (const e of c.errors) s.add(`check ${n}: ${e}`);
  for (const l of R.lines) if (/^(P1|P2|RULE|LOST|NOT_EXECUTED|NOT_DEMONSTRATED|STRAY|INTEGRITY|ABORTED|CLOCK_STEP|RECEIPT_ORDER|UNSCHEDULED_COPY|UNFINISHED)/.test(l)) s.add(l);
  return s;
}

// ---- tamper self-test (13.4) ------------------------------------------------------------------
export function coveredRanges(name, text) {
  const out = [];
  const lines = (pred) => {
    let pos = 0;
    for (const l of text.split("\n")) {
      if (l.length && pred(l)) out.push([pos, pos + l.replace(/\r$/, "").length]);
      pos += l.length + 1;
    }
  };
  const values = (keys) => {
    for (const key of keys) {
      let i = text.indexOf(key);
      while (i >= 0) {
        const s = i + key.length;
        let e = s;
        while (e < text.length && !/[",}\]]/.test(text[e])) e++;
        out.push([s, e]);
        i = text.indexOf(key, e);
      }
    }
  };
  if (/boot-\d+\/(gate\.log|order_chain\.jsonl)$/.test(name)) lines(() => true);
  else if (/boot-\d+\/serial\.log$/.test(name)) lines((l) => l.startsWith("[ORDER] boot "));
  else if (/boot-\d+\/beacons\.jsonl$/.test(name)) values(['"signature":"', '"randomness":"']);
  else if (/boot-\d+\/com2_receipt\.jsonl$/.test(name)) {
    values(['"sha256":"']);
    // Receipt times without their last three digits: a change below 1 s is protected by the hash list only (UNCOVERED).
    let i = text.indexOf('"t_host_ms":');
    while (i >= 0) { const s = i + 12; out.push([s, s + 10]); i = text.indexOf('"t_host_ms":', s); }
  }
  else if (/boot-\d+\/relay\.jsonl$/.test(name)) values(['"query":"']);
  else if (/^(final|boot-\d+)\/witness\/.*allOrders/.test(name)) values(['"origQty":"', '"price":"', '"clientOrderId":"', '"time":', '"side":"', '"status":"']);
  else if (/boot-\d+\/harness\.jsonl$/.test(name)) values(['"command":"', '"record_seq":', '"kill_round":', '"sha256":"']);
  else if (/boot-\d+\/order_pub\.pem$/.test(name)) lines((l) => !l.startsWith("-----"));
  return out.filter(([s, e]) => e > s);
}
function substitute(byte, rnd) {
  const pick = (set) => {
    let c;
    do c = set[Math.floor(rnd() * set.length)];
    while (c === byte);
    return c;
  };
  const s = (str) => [...Buffer.from(str)];
  if (byte >= 0x30 && byte <= 0x39) return pick(s("0123456789"));
  if (byte >= 0x61 && byte <= 0x66) return pick(s("abcdef"));
  if (byte >= 0x41 && byte <= 0x46) return pick(s("ABCDEF"));
  if ((byte >= 0x61 && byte <= 0x7a) || (byte >= 0x41 && byte <= 0x5a)) return pick(s("ghijklmnopqrstuvwxyzGHIJKLMNOPQRSTUVWXYZ"));
  return null;
}
export async function tamperSelfTest(dir, { flips = 1000, seed = 1, allowMock = false, pinsFile = null, log = () => {} } = {}) {
  let state = seed >>> 0 || 1;
  const rnd = () => ((state = (state * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const base = loadDir(dir);
  const opts = { allowMock, pinsFile };
  const t0 = Date.now();
  const baseline = await verifyRecord(base, opts);
  const res = { baseline: baseline.exit, pass1: { files: 0, detected: 0, missed: [] }, pass2: { flips: 0, detected: 0, missed: [], skipped: 0 }, pass3: { flips: 0, detected: 0, missed: [] }, removal: { files: 0, exit2: 0, other: [] } };
  if (baseline.exit !== 0) return { ...res, error: `the unmodified record does not verify (exit ${baseline.exit})` };
  const regen = (files) => {
    const { sums, sumsSha } = sumsFor(files);
    files.set("SHA256SUMS", sums);
    files.set("SHA256SUMS.sha256", sumsSha);
  };
  // Pass 1: one byte in each file, hash list not regenerated.
  for (const name of base.keys()) {
    const files = new Map(base);
    const b = Buffer.from(files.get(name));
    if (!b.length) continue;
    const pos = Math.floor(rnd() * b.length);
    b[pos] ^= 1 + Math.floor(rnd() * 255);
    files.set(name, b);
    res.pass1.files++;
    if ((await verifyRecord(files, opts)).exit !== 0) res.pass1.detected++;
    else res.pass1.missed.push(`${name}@${pos}`);
  }
  log(`tamper pass 1: ${res.pass1.detected}/${res.pass1.files}`);
  // Pass 2: semantic changes in covered ranges, hash list regenerated.
  const items = [];
  for (const [name, buf] of base) for (const [s, e] of coveredRanges(name, buf.toString("latin1"))) items.push([name, s, e]);
  const pass = async (P, count) => {
    let guard = 0;
    while (P.flips < count && guard++ < count * 20) {
      const [name, s, e] = items[Math.floor(rnd() * items.length)];
      const pos = s + Math.floor(rnd() * (e - s));
      const b = Buffer.from(base.get(name));
      const sub = substitute(b[pos], rnd);
      if (sub === null) { if (P.skipped !== undefined) P.skipped++; continue; }
      b[pos] = sub;
      const files = new Map(base);
      files.set(name, b);
      regen(files);
      P.flips++;
      if ((await verifyRecord(files, opts)).exit !== 0) P.detected++;
      else P.missed.push(`${name}@${pos}`);
      if (P.flips % 100 === 0) log(`tamper: ${P.flips}/${count}`);
    }
  };
  await pass(res.pass2, Math.min(items.length, 200));
  // Pass 3: `flips` single-byte changes from the fixed seed, hash list regenerated.
  await pass(res.pass3, flips);
  // Removal: each file in turn, expecting exit 2.
  for (const name of base.keys()) {
    const files = new Map(base);
    files.delete(name);
    res.removal.files++;
    const e = (await verifyRecord(files, opts)).exit;
    if (e === 2) res.removal.exit2++;
    else res.removal.other.push(`${name}: exit ${e}`);
  }
  res.seconds = Math.round((Date.now() - t0) / 1000);
  res.ok = res.pass1.detected === res.pass1.files && res.pass2.detected === res.pass2.flips && res.pass3.detected === res.pass3.flips && res.removal.exit2 === res.removal.files;
  return res;
}

// ---- beacon fixture (13.3a agreement test) ------------------------------------------------------
export async function checkBeaconFixture(fixture) {
  await loadBls();
  const out = { pass: 0, fail: [] };
  const key = fixture.public_key;
  const bs = fixture.beacons;
  for (const [i, b] of bs.entries()) {
    const want = [
      ["valid", b.round, b.signature, true],
      ["wrong_round", BigInt(b.round) + 1n, b.signature, false],
      ["flipped_bit", b.round, (BigInt("0x" + b.signature) ^ (1n << BigInt((i * 37) % 300))).toString(16).padStart(96, "0"), false],
      ["other_round_sig", b.round, bs[(i + 1) % bs.length].signature, false],
    ];
    for (const [what, round, sig, expect] of want) {
      const ok = verifyBeacon(key, round, sig);
      if (ok === expect) out.pass++;
      else out.fail.push(`${what} round ${round}: got ${ok}`);
    }
    if (b.randomness && sha256hex(Buffer.from(b.signature, "hex")) !== b.randomness) out.fail.push(`randomness of round ${b.round}`);
  }
  return out;
}

// Engineer C's fixture file (format 1, og/time-source 8dbc9324): run every
// case through the vendored library; every expected result must match.
export async function checkBeaconFixtureText(text) {
  await loadBls();
  const head = {};
  const out = { pass: 0, fail: [], cases: 0 };
  for (const l of splitLines(text)) {
    if (!l || l.startsWith("#")) continue;
    const f = l.split(" ");
    if (f[0] !== "case") { head[f[0]] = f.slice(1).join(" "); continue; }
    const [, id, round, sig, expect, kind, rnd] = f;
    out.cases++;
    const ok = verifyBeacon(head.public_key, BigInt(round), sig === "-" ? "" : sig);
    if (ok === (expect === "valid")) out.pass++;
    else out.fail.push(`${id} ${kind} round ${round}: library says ${ok ? "valid" : "invalid"}, fixture ${expect}`);
    if (kind === "published" && rnd !== "-" && sha256hex(Buffer.from(sig, "hex")) !== rnd) out.fail.push(`${id}: randomness is not SHA-256 of the signature`);
  }
  if (head.dst !== BEACON_DST) out.fail.push(`fixture dst '${head.dst}' differs from the verifier's`);
  if (head.chain !== "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971") out.fail.push("fixture chain is not quicknet");
  return out;
}

// ---- command line -------------------------------------------------------------------------------
function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allowMock = process.argv.includes("--allow-mock");
  const pinsFile = arg("--pins", null);
  const boot4Only = arg("--boot4-only", null);
  try {
    if (boot4Only !== null && !/^[0-9a-f]{64}$/.test(boot4Only)) throw new Error("--boot4-only takes the SHA-256 of Boot 4's pins file");
    if (process.argv.includes("--beacon-fixture")) {
      const f = arg("--beacon-fixture");
      const r = f.endsWith(".txt") ? await checkBeaconFixtureText(fs.readFileSync(f, "latin1")) : await checkBeaconFixture(JSON.parse(fs.readFileSync(f, "utf8")));
      console.log(`beacon fixture: ${r.pass} cases agree, ${r.fail.length} disagree`);
      r.fail.forEach((f) => console.log(`  ${f}`));
      process.exit(r.fail.length ? 1 : 0);
    } else if (process.argv.includes("--tamper-selftest")) {
      const r = await tamperSelfTest(arg("--tamper-selftest"), { flips: Number(arg("--flips", 1000)), allowMock, pinsFile, log: console.log });
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    } else {
      const flagged = new Set(["--pins", "--json", "--boot4-only"]);
      const dir = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !flagged.has(all[i - 1]));
      if (!dir || !fs.existsSync(dir)) {
        console.log("usage: verify_offline.mjs <record dir> [--pins <file>] [--allow-mock] [--json <report>]");
        process.exit(2);
      }
      const R = await verifyRecord(loadDir(dir), { allowMock, pinsFile, boot4Only });
      console.log(formatReport(R));
      const out = arg("--json");
      if (out) fs.writeFileSync(out, JSON.stringify(R, (k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Set ? [...v] : v), 2));
      process.exit(R.exit);
    }
  } catch (e) {
    console.log(`could not run: ${e.message}`);
    process.exit(3);
  }
}
