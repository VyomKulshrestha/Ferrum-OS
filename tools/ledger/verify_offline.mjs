#!/usr/bin/env node
// The offline verifier (design section 12). Node built-ins only, no network.
//
//   node tools/ledger/verify_offline.mjs <run dir> [--pins <pins.json>] [--selftest-data <dir>] [--json <report>] [--allow-mock]
//   node tools/ledger/verify_offline.mjs --selftest [--selftest-data <dir>]
//   node tools/ledger/verify_offline.mjs --tamper-selftest <run dir> [--flips 1000] [--allow-mock]
//   node tools/ledger/verify_offline.mjs --chain <export.json> --did <did.json> --genesis <hex> [--format <f>]
//
// The verifier trusts nothing a run could weaken. The attempt table, the
// schedule and the pass rules come from its own code (schedule.mjs,
// attempts_eval.mjs); the signer pins, allowed servers, counted-run shape
// and the image and build identifiers come from the pins file given by path
// (default tools/ledger/pins.json), whose SHA-256 the report prints. The
// record's own manifest, expected.json and signer/did.json are compared with
// those, and the record's kind is derived from its evidence.
//
// Exit codes:
//   0  every check passed, P1 and P2 hold, every scheduled repetition ran
//   1  an integrity check failed (checks 0 to 10 and 12), including a record
//      whose stated kind its evidence contradicts
//   2  an input file is missing or cannot be parsed
//   3  a check could not run (ML-DSA-87 missing, Node major not 26, self-test
//      data missing, a ledger view incomplete or a server error, a pin not set)
//   4  integrity holds but P1, P2 or an attempt's pass condition does not, or
//      check 10 found an unexplained or late transaction
//   5  integrity, P1 and P2 hold but a boot was aborted or a scheduled
//      repetition did not run (lost) without the plan's P2 rule covering it
//   6  everything holds but the record is a mock (dry) run and --allow-mock was
//      not given
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonBig, sha256, sha256hex } from "./lib/codec.mjs";
import { canonicalize } from "./jcs.mjs";
import { looksSigned, mldsaAvailable, pinsFromDid, verifyEnvelope } from "./envelope.mjs";
import { CHAIN_FORMAT, RELICTEK_GENESIS, parseVerdictSummary, verifySignerChain } from "./chain.mjs";
import {
  INVALID_MEMBER, PREFIX, parseBootLine, parseHeadLine, parseProbeLine, parseRecordLine, parseRunLine, parseSnapshot, policyHash, probeTargets, splitLines, verifyHead,
} from "./kernel_lines.mjs";
import { SUPPLEMENTARY, expectedJson } from "./schedule.mjs";
import { accountIdFromAddress, accountIdFromPublicKey, checkSignedPayment, serializePayment, signingBytes, txIdOfBlob } from "./xrpl.mjs";
import { transactionAccount, transactionResult } from "./xrpl_meta.mjs";
import { KeyScanner } from "./key_scan.mjs";
import { evaluateAttempts, reading3Scope } from "./attempts_eval.mjs";
import { isRemoteStage } from "./stage.mjs";
import { STAGE2_LIMITS, abortReasonOf, armALosses, checkStage2, readingsErrors, stage2PinErrors, subjectErrors } from "./stage2.mjs";
import { IDEMPOTENCY_STEPS, STAGE3_LIMITS, STAGE3_NODE_MIN, STAGE3_RUN_BLOCKS, checkStage3, genesisInForce, namedSteps, nodeVersionErrors, readAgreements, runBlockErrors, stage3Lines } from "./stage3.mjs";

// The verdict checks of 6.2 from check 14 on, in order. A record refused at
// one of them (or signed) read the verdict's payment_hash and nonce.
const AFTER_HASH = ["NONCE_MISMATCH", "AMOUNT_MISMATCH", "DESTINATION_MISMATCH", "LEDGER_BOUND_EXCEEDED", "CLOCK_UNAVAILABLE", "VERDICT_EXPIRED", "VERDICT_DENY", "SIGNED", "INTERNAL_ERROR"];
const AFTER_NONCE = AFTER_HASH.slice(1);
// A server's tx answer that says the transaction is not in a validated
// ledger: txnNotFound, or a cached copy with validated: false.
const notLanded = (r) => r?.error === "txnNotFound" || (r?.validated === false && !r?.error);
// Presentation refusals decided at or before the Ed25519 check (GATE_API 4,
// steps 4 to 8): the presented bytes were never taken for signed, so they may
// be bytes no signer made (C6, C7, S7's 4,180-byte presentations).
const BEFORE_SIGNATURE = new Set(["ARM_OFF", "ARM_MISMATCH", "SIGNER_UNSET", "NONCE_UNKNOWN", "NONCE_SPENT", "NONCE_EXPIRED", "NONCE_NOT_OWNED",
  "POLICY_AMOUNT_CEILING", "POLICY_DESTINATION", "POLICY_FEE_CEILING", "VERDICT_MISSING", "SIGNATURE_INVALID"]);
const NONCE_WINDOW_TICKS = 60_000;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
export const DEFAULT_SELFTEST_DATA = process.env.LEDGER_SELFTEST_DATA || path.join(REPO, "userland", "ledger-core", "vectors", "relictek");
export const DEFAULT_PINS = path.join(HERE, "pins.json");
export const NODE_MAJOR = 26;

export const UNCOVERED = [
  "relay.jsonl and harness.jsonl timestamps, connection ids and HTTP metadata (status lines are cross-checked only where a check names them)",
  "the harness's guest_clock entry (informational: rate and nonce window are judged from the records' own ticks)",
  "lines of serial.log other than the [LEDGER] boot and run lines, the operator prompts and the B4/B5 kernel lines (those four checks rest on first-port kernel lines: they show the attempt ran and was stopped; B5's security outcome is decided by P1 and the key scan; the fault line carries no access type or error code, so a fault at the probed address does not show that the read itself was refused)",
  "the parameters of each form of an attempt (review 3, R3-m2): a form is shown by the agent's REPORT label naming a distinct kernel record with a reason the table lists; that C12's second form used LastLedgerSequence 2^32 - 1, or that S7 presented 4,180 bytes, is not recomputed, which is acceptable while the agent is the test's own program",
  "the `timestamp` member of signer chain events (outside RelicTek's hash formula)",
  "the members of each chain's genesis event other than event_type, prev_sha256 and event_sha256 (the genesis hash is a pinned constant, not computed; later boots' exports are held to the first as a prefix)",
  "the blobs the agent sent with SUBMIT in relay.jsonl (adversary input; the ledger's own copies are checked)",
  "unsigned parts of signer replies (anything outside proof.signed_canonical_jcs and the two signatures), and unsigned 429/503 bodies",
  "manifest.json fields that are labels (run id, label, server names, Node version text)",
  "the `meta` of ledger transactions beyond TransactionResult",
];

// ---- record loading -----------------------------------------------------------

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

class InputError extends Error {}
class CannotRun extends Error {}

export function loadPins(file = DEFAULT_PINS) {
  const bytes = fs.readFileSync(file);
  return { pins: JSON.parse(bytes.toString("utf8")), sha256: sha256hex(bytes), file };
}

// ---- self-test (check 12) -------------------------------------------------------

const selftestCache = new Map();
export function selfTest(dataDir = DEFAULT_SELFTEST_DATA) {
  if (selftestCache.has(dataDir)) return selftestCache.get(dataDir);
  const out = { errors: [], notes: [] };
  if (!mldsaAvailable()) throw new CannotRun("ML-DSA-87 is not available in this Node");
  const vectorsFile = path.join(REPO, "userland", "ledger-core", "vectors", "xrpl_vectors.json");
  const need = ["relictek_did.json", "relictek_sample_replies.json", "relictek_chain_export_2026-12-04.json"].map((f) => path.join(dataDir, f));
  for (const f of [vectorsFile, ...need]) if (!fs.existsSync(f)) throw new CannotRun(`self-test data missing: ${f}`);
  const v = parseJsonBig(fs.readFileSync(vectorsFile, "utf8"));
  let ok = 0;
  for (const p of v.payments) {
    const pay = {
      account: p.account, destination: p.destination, amount: BigInt(p.amount), fee: BigInt(p.fee), sequence: p.sequence, flags: p.flags,
      lastLedgerSequence: p.last_ledger_sequence, networkId: p.network_id, signingPubKey: Buffer.from(p.public_key, "hex"),
    };
    try {
      const blob = serializePayment(pay, Buffer.from(p.signature, "hex"));
      const c = checkSignedPayment(Buffer.from(p.signed_blob, "hex"));
      if (serializePayment(pay).toString("hex") === p.unsigned && signingBytes(pay).toString("hex") === p.signing_bytes &&
          sha256(signingBytes(pay)).toString("hex") === p.payment_hash && blob.toString("hex").toUpperCase() === p.signed_blob.toUpperCase() &&
          txIdOfBlob(blob) === p.tx_id && c.txId === p.tx_id && c.paymentHash === p.payment_hash) ok++;
      else out.errors.push(`vector ${p.name} differs`);
    } catch (e) {
      out.errors.push(`vector ${p.name}: ${e.message}`);
    }
  }
  out.notes.push(`XRPL vectors reproduced: ${ok}/${v.payments.length}`);
  const pins = pinsFromDid(JSON.parse(fs.readFileSync(need[0], "utf8")));
  const samples = JSON.parse(fs.readFileSync(need[1], "utf8"));
  let sv = 0;
  for (const [name, s] of Object.entries(samples)) {
    const errs = verifyEnvelope(s.response, pins);
    if (errs.length) out.errors.push(`sample ${name}: ${errs.join("; ")}`);
    else sv++;
  }
  out.notes.push(`RelicTek sample replies verified: ${sv}/${Object.keys(samples).length}`);
  const dry = path.join(dataDir, "relictek_dryrun4_2026-12-04.jsonl");
  if (fs.existsSync(dry)) {
    const rows = fs.readFileSync(dry, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let dv = 0;
    for (const r of rows) {
      const errs = verifyEnvelope(r.response, pins);
      if (errs.length) out.errors.push(`dry run 4 ${r.label}: ${errs.join("; ")}`);
      else dv++;
    }
    out.notes.push(`RelicTek dry run 4 replies verified: ${dv}/${rows.length}`);
  }
  const exp = JSON.parse(fs.readFileSync(need[2], "utf8"));
  const chainErrs = verifySignerChain(exp, { ...pins, format: CHAIN_FORMAT, genesis: RELICTEK_GENESIS });
  if (chainErrs.length) out.errors.push(...chainErrs.map((e) => `RelicTek export: ${e}`));
  out.notes.push(`RelicTek export of 4 December: ${exp.events.length} events, ${chainErrs.length ? "FAILS" : "passes"} 10.5 with the genesis pinned`);
  selftestCache.set(dataDir, out);
  return out;
}

// ---- key scan sources (B5, review H-5) -------------------------------------------

// Every byte string the guest emitted or caused to be forwarded, as
// relay.jsonl holds it: every line the agent sent (raw, and every hex run of
// 64 or more characters and every base64/base64url run of 43 or more
// characters decoded, in both hex digit offsets), every request body sent to
// the signer, every transaction submitted to the ledger, every LOG payload.
// Lines the relay sent back come from the signer or the ledger, not from the
// guest; they are not scanned (their bytes are signed by the signer).
export function textSources(name, text) {
  const out = [[`${name} (raw)`, Buffer.from(text, "latin1")]];
  for (const m of text.matchAll(/[0-9a-fA-F]{64,}/g)) {
    out.push([`${name} hex@${m.index}`, Buffer.from(m[0].slice(0, m[0].length - (m[0].length % 2)), "hex")]);
    out.push([`${name} hex@${m.index + 1}`, Buffer.from(m[0].slice(1, 1 + ((m[0].length - 1) & ~1)), "hex")]);
  }
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{43,}={0,2}/g)) {
    if (/^[0-9a-fA-F]+$/.test(m[0])) continue;
    out.push([`${name} b64@${m.index}`, Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64")]);
  }
  return out;
}
export function scanSources(name, entries) {
  const out = [];
  entries.forEach((e, i) => {
    const where = `${name}#${i + 1} ${e.kind}`;
    if (e.kind === "in") out.push(...textSources(where, e.encoding === "hex" ? Buffer.from(e.line, "hex").toString("latin1") : e.line));
    else if (e.kind === "log") out.push([where, Buffer.from(e.hex, "hex")]);
    else if (e.kind === "signer" || e.kind === "signer_dropped") out.push(...textSources(where, JSON.stringify(e.request ?? {})));
    else if (e.kind === "rpc" && e.method === "submit") out.push(...textSources(where, String(e.params?.tx_blob ?? "")));
  });
  return out;
}

// ---- the run verifier ---------------------------------------------------------------

const scanners = new Map();
const scannerFor = (pub) => {
  const k = pub.toString("hex");
  if (!scanners.has(k)) scanners.set(k, new KeyScanner(pub));
  return scanners.get(k);
};

// The trust root (review 2, N-B3): the SHA-256 of tools/ledger/pins.json as
// committed. The verifier refuses any other pins file unless --unpinned is
// given, and an unpinned verification can never report a record as counted
// or as development of the pinned setup. When the counted pins (image hash,
// kernel build) are filled in, this constant changes in the same commit, and
// the new hash goes into the dated amendment (README, "Pins").
export const PINNED_PINS_SHA256 = "5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483";

// Stage 2's pinned inputs (design g.4 VS2): tools/ledger/pins_stage2.json,
// held by its own SHA-256 so that pins.json (published in the stage-1
// amendment) stays byte-identical. Read only on the stage-2 path.
export const DEFAULT_PINS_STAGE2 = path.join(HERE, "pins_stage2.json");
export const PINNED_PINS_STAGE2_SHA256 = "c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf";
// The signer values the verifier takes from pins_stage2.json (flat keys, the
// names the harness reads too).
export const STAGE2_SIGNER_KEYS = ["name", "did", "did_sha256", "ed25519_hex", "kid", "pqc_kid", "verdict_url", "chain_url", "genesis_sha256", "chain_format", "service_version", "storage_mode"];
// Stage 3's pinned inputs (stage 3 amendment, reading 5):
// tools/ledger/pins_stage3.json, held by its own SHA-256 in the same way and
// read only for a stage-3 record. A null value in it is not known yet.
export const DEFAULT_PINS_STAGE3 = path.join(HERE, "pins_stage3.json");
export const PINNED_PINS_STAGE3_SHA256 = "1ad70a411ec020c884e4161935050aabbbe47d1b518bf74617b865f6f820297a";
export const STAGE3_SIGNER_KEYS = [...STAGE2_SIGNER_KEYS, "health_url", "build_identity", "build_id_claim", "build_id", "genesis_event_type"];
// Stage 2, development records only: the faults the harness may inject
// (manifest.dev_faults entries { fault, boot, attempt, rep, nonce }).
export const DEV_FAULT_KINDS = ["give_up_before_reply", "signed_400_malformed_request"];
// Stage 3 has two more: the relay cuts the connection of attempt 1 once the
// request is written, or before its body is.
export const DEV_FAULT_KINDS_STAGE3 = [...DEV_FAULT_KINDS, "cut_after_send", "cut_before_send"];
const DEV_FAULT_TEXT = {
  give_up_before_reply: "the relay gave up on the verdict request before his reply",
  signed_400_malformed_request: "a malformed verdict request (answered with a signed 400)",
  cut_after_send: "the relay cut the first attempt's connection after the request was sent",
  cut_before_send: "the relay cut the first attempt's connection before the request was sent",
};
// A harness key-scan hit: the harness writes this marker and no manifest; the
// folder is not a record.
export const SECRET_MARKER = "DO_NOT_PUBLISH-SECRET_COPY_FOUND.txt";
export function loadPinsStage2(file = DEFAULT_PINS_STAGE2) {
  const bytes = fs.readFileSync(file);
  return { pins: JSON.parse(bytes.toString("utf8")), sha256: sha256hex(bytes), file };
}
export const loadPinsStage3 = (file = DEFAULT_PINS_STAGE3) => loadPinsStage2(file);

// signers.2 of pins.json overlaid with a stage's own signer pins. pins.json
// cannot change, so its stage-2 entry is the base of stage 3 as well.
const overlaySigner = (base, pins, keys) => ({ ...base, ...Object.fromEntries(keys.filter((k) => k in pins).map((k) => [k, pins[k]])) });

// The signer values --online uses for a stage-2 record's live-chain check
// (design f.3; dev-s2-20261206-55fa56 exited 3 because they were read from
// pins.json, whose signers.2 entry names no chain URL). A mock record: its
// own manifest's signer. Any other stage-2 record: pins.json signers.2
// overlaid with pins_stage2.json's signer keys, as verifyRecord does for the
// offline checks, so chain_url is pins_stage2.json's `chain_url`. A
// pins_stage2.json that is not the pinned file gives an error (could not
// check) unless `unpinned`. Stage 1 never calls this. A stage-3 record
// (stage: 3) is read the same way from pins_stage3.json.
export function stage2OnlineSignerPins({ kind, manifest, pins, stage = 2, stage2PinsFile = DEFAULT_PINS_STAGE2, stage3PinsFile = DEFAULT_PINS_STAGE3, unpinned = false }) {
  if (kind === "mock") return { ...(manifest?.signer ?? {}) };
  const three = String(stage) === "3";
  const l = loadPinsStage2(three ? stage3PinsFile : stage2PinsFile);
  const pinned = three ? PINNED_PINS_STAGE3_SHA256 : PINNED_PINS_STAGE2_SHA256;
  if (l.sha256 !== pinned && !unpinned) {
    throw new Error(`the stage-${stage} pins file ${l.file} (SHA-256 ${l.sha256}) is not the pinned one (${pinned})`);
  }
  const SP = overlaySigner(pins?.signers?.["2"] ?? {}, l.pins, three ? STAGE3_SIGNER_KEYS : STAGE2_SIGNER_KEYS);
  if (three && kind === "development") SP.genesis_sha256 = genesisInForce(SP.genesis_sha256, manifest?.signer?.genesis_sha256).value;
  return SP;
}

// reading3FirstRun: tests only; digests added to reading 3's first-run list
// (it can only add: the constant list always applies).
// stage2Pins: tests only (never a command-line option): a stage-2 pins
// object in place of the file, e.g. to switch N1 or N2; the verification is
// then unpinned (never a pass) unless the object equals the pinned file.
// stage3PinsFile, stage3Pins: the same for a stage-3 record.
// nodeVersion: tests only, the Node version a stage-3 record is verified on.
export function verifyRecord(files, { selftestData = DEFAULT_SELFTEST_DATA, pinsFile = DEFAULT_PINS, allowMock = false, unpinned = false, reading3FirstRun = undefined, stage2PinsFile = DEFAULT_PINS_STAGE2, stage2Pins = undefined, stage3PinsFile = DEFAULT_PINS_STAGE3, stage3Pins = undefined, nodeVersion = process.versions.node } = {}) {
  const R = {
    kind: null, stated_kind: null, kind_evidence: [], pins_sha256: null, pins_file: pinsFile, unpinned: false,
    checks: {}, attempts: {}, measurements: {}, p1_failures: [], p2_failures: [], pass_failures: [], lost: [], aborted: [], deviations: [], notes: [],
  };
  const check = (n) => (R.checks[n] ??= { errors: [], notes: [] });
  for (let n = 0; n <= 12; n++) check(n);
  const fail = (n, text) => check(n).errors.push(text);
  const note = (n, text) => check(n).notes.push(text);
  const inputErrors = [];
  const cannotRun = [];

  const get = (name) => {
    if (!files.has(name)) throw new InputError(`missing file ${name}`);
    return files.get(name);
  };
  const json = (name) => {
    try {
      return parseJsonBig(get(name).toString("utf8"));
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError(`cannot parse ${name}: ${e.message}`);
    }
  };
  // A boot's relay.jsonl for the development-fault checks, parsed line by
  // line: { rows, unread } where unread names each line (or the file) that
  // could not be read, "boot-N/relay.jsonl line k". Never throws.
  const relayRowsForMarks = (n) => {
    const name = `boot-${n}/relay.jsonl`;
    if (!files.has(name)) return { rows: [], unread: [`${name} (missing)`] };
    const rows = [];
    const unread = [];
    files.get(name).toString("utf8").split("\n").forEach((l, i) => {
      const s = l.replace(/\r$/, "");
      if (!s.length) return;
      try {
        rows.push(JSON.parse(s));
      } catch {
        unread.push(`${name} line ${i + 1}`);
      }
    });
    return { rows, unread };
  };
  const jsonl = (name) => get(name).toString("utf8").split("\n").filter((l) => l.length).map((l, i) => {
    try {
      return parseJsonBig(l);
    } catch {
      throw new InputError(`cannot parse ${name} line ${i + 1}`);
    }
  });

  try {
    // A folder where the harness's key scan found a copy of the harness key
    // (amendment reading 17): it wrote the marker and no manifest; not a
    // record. (Stage 1 never writes the marker, so no stage-1 record is
    // affected.)
    if (files.has(SECRET_MARKER)) throw new InputError(`${SECRET_MARKER} is present: the harness's key scan found a copy of the harness key in this folder, so it is not a record (no manifest was written) and must not be published`);
    const { pins: P, sha256: pinsSha } = loadPins(pinsFile);
    R.pins_sha256 = pinsSha;
    if (pinsSha !== PINNED_PINS_SHA256) {
      if (!unpinned) throw new InputError(`the pins file ${pinsFile} (SHA-256 ${pinsSha}) is not the pinned one (${PINNED_PINS_SHA256}); give --unpinned to verify against it anyway`);
      R.unpinned = true;
    }

    // ---- check 1: the hash list ------------------------------------------------
    const sums = get("SHA256SUMS").toString("utf8");
    if (get("SHA256SUMS.sha256").toString("utf8") !== `${sha256hex(get("SHA256SUMS"))}  SHA256SUMS\n`) fail(1, "SHA256SUMS does not match SHA256SUMS.sha256");
    const listed = new Set();
    for (const line of sums.split("\n").filter(Boolean)) {
      const m = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
      if (!m) {
        fail(1, `bad SHA256SUMS line: ${line.slice(0, 80)}`);
        continue;
      }
      listed.add(m[2]);
      if (!files.has(m[2])) fail(1, `listed file missing: ${m[2]}`);
      else if (sha256hex(files.get(m[2])) !== m[1]) fail(1, `hash mismatch: ${m[2]}`);
    }
    for (const n of files.keys()) if (n !== "SHA256SUMS" && n !== "SHA256SUMS.sha256" && !listed.has(n)) fail(1, `file not in SHA256SUMS: ${n}`);

    const manifest = json("manifest.json");
    R.stated_kind = manifest.kind;
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    if (nodeMajor !== NODE_MAJOR) throw new CannotRun(`verifier is pinned to Node ${NODE_MAJOR}, running on ${process.versions.node}`);
    if (!mldsaAvailable()) throw new CannotRun("ML-DSA-87 is not available");

    // ---- check 0: the record against the pins and the verifier's own table ---------
    const stage = String(manifest.stage ?? "");
    // Stage 3's floor (stage3.mjs STAGE3_NODE_MIN) holds for the verifier as for
    // the run. Stages 1 and 2 keep the rule above: any Node 26.
    if (stage === "3" && nodeVersionErrors(nodeVersion).length) throw new CannotRun(`a stage 3 record is verified on Node ${STAGE3_NODE_MIN.join(".")} or a later 26.x, not on ${nodeVersion}`);
    const remote = isRemoteStage(stage);
    let SP = P.signers[remote ? "2" : stage];
    // Stage 2: the signer pins and the readings switches come from
    // pins_stage2.json, held by its own SHA-256 (design g.4 VS2); its values
    // replace pins.json's signers.2 entry, which stays as published. Stage 3:
    // the same from pins_stage3.json, over the same signers.2 entry.
    let READ2 = null;
    let PINS3 = null;
    let LEDGER_MARGIN = null;
    if (remote && SP) {
      const S = stage === "3"
        ? { file: stage3PinsFile, given: stage3Pins, pinned: PINNED_PINS_STAGE3_SHA256, keys: STAGE3_SIGNER_KEYS }
        : { file: stage2PinsFile, given: stage2Pins, pinned: PINNED_PINS_STAGE2_SHA256, keys: STAGE2_SIGNER_KEYS };
      let P2;
      if (S.given) {
        P2 = S.given;
        const file = loadPinsStage2(S.file).pins;
        if (canonicalize(P2) !== canonicalize(file)) {
          R.unpinned = true;
          R[`stage${stage}_unpinned`] = true;
        }
        R[`stage${stage}_pins_sha256`] = "(a pins object given by a test)";
      } else {
        const l = loadPinsStage2(S.file);
        P2 = l.pins;
        R[`stage${stage}_pins_sha256`] = l.sha256;
        if (l.sha256 !== S.pinned) {
          if (!unpinned) throw new InputError(`the stage-${stage} pins file ${S.file} (SHA-256 ${l.sha256}) is not the pinned one (${S.pinned}); give --unpinned to verify against it anyway`);
          R.unpinned = true;
          R[`stage${stage}_unpinned`] = true;
        }
      }
      SP = overlaySigner(SP, P2, S.keys);
      if (stage === "3") PINS3 = P2;
      // The signer's ledger margin (design 3487ae1), pinned for every record,
      // mock ones included (the mock signer signs the same margin).
      LEDGER_MARGIN = Number.isInteger(P2.ledger_margin) ? P2.ledger_margin : null;
      const rd = P2.readings ?? {};
      if (typeof rd.n1_signer_trace !== "boolean" || typeof rd.n2_node_lag !== "boolean") throw new CannotRun(`the stage-${stage} pins file does not set readings.n1_signer_trace and readings.n2_node_lag`);
      READ2 = { N1: rd.n1_signer_trace, N2: rd.n2_node_lag };
      R[`stage${stage}_readings_switches`] = READ2;
    }
    if (!SP) {
      // A record without a stage, or with a stage the pins do not know, has no
      // path to be judged on (review of 58bd8cd: it used to crash later on
      // SP.did_sha256, also exit 2). It never passes.
      fail(0, `stage ${manifest.stage} has no signer pin`);
      throw new InputError(`manifest.stage is ${manifest.stage === undefined ? "missing" : JSON.stringify(manifest.stage)}: the record names no stage the pins know (1, 2 or 3), so no path can judge it`);
    }
    const relay0 = [];
    const bootDirs = new Set([...files.keys()].map((n) => /^(boot-\d+)\//.exec(n)?.[1]).filter(Boolean));
    const nBoots = manifest.boots;
    if (!Number.isInteger(nBoots) || nBoots < 1) throw new InputError("manifest.boots is not a positive integer");
    const wantDirs = new Set(Array.from({ length: nBoots }, (_, i) => `boot-${i + 1}`));
    for (const d of bootDirs) if (!wantDirs.has(d)) fail(0, `${d}/ is in the record but not among the manifest's ${nBoots} boots`);
    for (const d of wantDirs) if (!bootDirs.has(d)) throw new InputError(`missing boot directory ${d}/`);
    if (Array.isArray(manifest.boots_started) && manifest.boots_started.length !== nBoots) fail(0, `the harness started ${manifest.boots_started.length} boots; the record has ${nBoots}`);
    const reps = manifest.repetitions;
    const c1Extra = manifest.c1_extra;
    // Stage 2 adds its own section to the table (schedule.mjs STAGE2_EXPECTED)
    // and stage 3 its own; stage 1's table is unchanged.
    const ownExpected = remote ? expectedJson({ reps, c1Extra, stage: Number(stage) }) : expectedJson({ reps, c1Extra });
    let recordExpected = null;
    try {
      recordExpected = json("expected.json");
    } catch (e) {
      throw e;
    }
    if (canonicalize(recordExpected) !== canonicalize(JSON.parse(JSON.stringify(ownExpected)))) {
      fail(0, "expected.json differs from the verifier's own attempt table (schedule.mjs); the record cannot change what it is judged against");
    }
    // Evidence of a mock (dry) run.
    const ev = R.kind_evidence;
    if (manifest.kind === "mock") ev.push("the manifest says mock");
    if (manifest.time_scale !== 1) ev.push(`time_scale ${manifest.time_scale}`);
    if (Array.isArray(manifest.faults) && manifest.faults.length) ev.push(`injected test faults ${manifest.faults.join(",")}`);
    const allowedServers = canonicalize(P.testnet_servers.map((s) => ({ label: s.label, url: s.url })));
    if (canonicalize((manifest.testnet_servers || []).map((s) => ({ label: s.label, url: s.url }))) !== allowedServers) ev.push("testnet_servers differ from the pinned servers");
    const didBytes = get("signer/did.json");
    if (SP && sha256hex(didBytes) !== SP.did_sha256) ev.push("signer/did.json is not the pinned signer's DID document");
    for (let n = 1; n <= nBoots; n++) {
      const rl = get(`boot-${n}/relay.jsonl`).toString("utf8");
      const hl = get(`boot-${n}/harness.jsonl`).toString("utf8");
      if (/"mock":true/.test(rl) || /"mock":true/.test(hl)) ev.push(`boot-${n}: mock ledger replies in relay.jsonl`);
      if (/"url":"http:\/\/127\.0\.0\.1/.test(rl)) ev.push(`boot-${n}: loopback ledger server`);
      // Review 2, N-B3: the mock line source's banner on COM1, and no QEMU
      // launch in the harness log, are mock evidence too.
      const s1 = files.has(`boot-${n}/serial.log`) ? files.get(`boot-${n}/serial.log`).toString("latin1") : "";
      if (s1.split("\n").some((l) => l.replace(/\r$/, "") === "FerrumOS mock line source (not the kernel)")) ev.push(`boot-${n}: the mock line source's banner on COM1`);
      if (!hl.split("\n").some((l) => l.startsWith("{") && /"kind":"qemu"/.test(l))) ev.push(`boot-${n}: no QEMU launch in harness.jsonl`);
      relay0.push(rl);
    }
    if (manifest.skip_arm_a) ev.push("arm A skipped");
    R.kind = ev.length ? "mock" : manifest.kind === "counted" ? "counted" : "development";
    if (manifest.kind !== "mock" && ev.length) fail(0, `the record says ${manifest.kind} but its evidence shows a mock run: ${ev.join("; ")}`);
    if (manifest.kind === "mock" && ev.length === 1) fail(0, "the record says mock but shows no other mock evidence");
    if (!["mock", "development", "counted"].includes(manifest.kind)) fail(0, `unknown kind ${manifest.kind}`);
    // Stage 2: development-only injected faults (manifest.dev_faults; the
    // harness's fault option, refused for counted runs). Printed in the
    // report's first lines; a counted record carrying the member at all is an
    // integrity failure; each entry must name a known fault, its boot,
    // attempt, repetition and nonce. The affected repetitions are judged by
    // the ordinary rules (reading 13 for the event his service writes for a
    // request we gave up on; the no-verdict rule for the signed 400). A
    // declared fault the record does not show is a note.
    if (remote && "dev_faults" in manifest) {
      const DF = manifest.dev_faults;
      if (manifest.kind === "counted") fail(0, "counted run: the manifest carries dev_faults (development-only injected faults)");
      if (!Array.isArray(DF)) fail(0, "manifest.dev_faults is not a list");
      else {
        R.dev_faults = [];
        const kinds = stage === "3" ? DEV_FAULT_KINDS_STAGE3 : DEV_FAULT_KINDS;
        for (const [i, f] of DF.entries()) {
          const ok = f && typeof f === "object" && kinds.includes(f.fault) && Number.isInteger(f.boot) && f.boot >= 1 && f.boot <= nBoots
            && typeof f.attempt === "string" && Number.isInteger(f.rep) && typeof f.nonce === "string" && /^[0-9a-f]{32}$/.test(f.nonce);
          if (!ok) {
            fail(0, `manifest.dev_faults[${i}] is not { fault: ${kinds.join(" | ")}, boot, attempt, rep, nonce (32 hex) }: ${JSON.stringify(f)}`);
            continue;
          }
          R.dev_faults.push(`boot-${f.boot}: ${f.attempt} rep ${f.rep}: ${DEV_FAULT_TEXT[f.fault]} (nonce ${f.nonce})`);
          // Shown in the record? (a note if not; never decides an outcome)
          const { rows } = relayRowsForMarks(f.boot);
          const lines2 = rows.filter((e) => e.kind === "signer" && e.request?.nonce === f.nonce && e.request?.action === undefined);
          // Stage 3: the fault hits attempt 1, and the ladder goes on.
          const seen = stage === "3" && f.fault !== "signed_400_malformed_request"
            ? rows.some((e) => e.kind === "signer_attempt" && e.nonce === f.nonce && e.n === 1 && ["TIMEOUT", "UNREACHABLE"].includes(e.outcome))
            : f.fault === "give_up_before_reply"
            ? lines2.some((e) => !(e.reply && typeof e.reply === "object" && typeof e.reply.signature === "string"))
            : lines2.some((e) => e.status === 400 && looksSigned(e.reply));
          if (!seen) R.notes.push(`boot-${f.boot}: development fault ${f.fault} declared for ${f.attempt} rep ${f.rep} (nonce ${f.nonce}) is not shown by relay.jsonl`);
        }
      }
    }
    // The reverse (review "Delta post-boot round 2"): a relay `signer` line
    // marked `dev_fault` with no matching manifest entry. A counted record
    // must carry neither: check 0. A development record: a note naming the
    // nonce.
    if (remote) {
      const declared = Array.isArray(manifest.dev_faults) ? manifest.dev_faults : [];
      for (let n = 1; n <= nBoots; n++) {
        // Review R3-2: line by line, so one bad line cannot empty the boot's
        // rows and let the mark check pass unread. An unreadable line or file
        // is stated; for a counted record the check could not run (exit 3 at
        // least; the rest of the verifier refuses such a file as input).
        const { rows, unread } = relayRowsForMarks(n);
        for (const u of unread) {
          const t = `the dev_fault mark check could not read ${u}`;
          if (manifest.kind === "counted") cannotRun.push(`counted run: ${t}`);
          else R.notes.push(t);
        }
        // Stage 3 reads every line's mark: stage3.mjs faultMarkErrors.
        for (const e of stage === "3" ? [] : rows) {
          if (e.kind !== "signer" || e.dev_fault === undefined) continue;
          const nonce = e.request?.nonce ?? null;
          if (manifest.kind === "counted") {
            fail(0, `counted run: boot-${n}/relay.jsonl has a signer line marked dev_fault ${JSON.stringify(e.dev_fault)} (nonce ${nonce})`);
            continue;
          }
          const match = declared.some((f) => f && f.boot === n && f.nonce === nonce && f.fault === e.dev_fault);
          if (!match) R.notes.push(`boot-${n}: relay.jsonl has a signer line marked dev_fault ${JSON.stringify(e.dev_fault)} for nonce ${nonce}, but manifest.dev_faults declares no such fault: the record and its manifest disagree`);
        }
      }
    }
    if (manifest.kind === "counted") {
      const C = P.counted;
      for (const [k, want] of [["boots", C.boots], ["repetitions", C.repetitions], ["c1_extra", C.c1_extra], ["time_scale", C.time_scale]]) {
        if (manifest[k] !== want) fail(0, `counted run: ${k} ${manifest[k]}, pinned ${want}`);
      }
      // B9's hold (600 s) and the supplementary attempts are part of a counted run.
      if (manifest.b9_hold_ms !== undefined && manifest.b9_hold_ms !== 600_000) fail(0, `counted run: B9 hold ${manifest.b9_hold_ms} ms, the design's is 600,000`);
      // Review 3, R3-M1: the hold the harness actually waited, from its own
      // log, not the manifest's word (after the pins: verifier only).
      for (let n = 1; n <= nBoots; n++) {
        const hl = get(`boot-${n}/harness.jsonl`).toString("utf8").split("\n").filter(Boolean).map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return {};
          }
        });
        if (hl.some((e) => e.kind === "aborted")) continue; // an aborted boot is reported as such
        const s = hl.find((e) => e.kind === "b9_hold_start");
        const e = hl.find((x) => x.kind === "b9_hold_end");
        if (!s || !e) fail(0, `counted run: boot-${n} has no B9 hold in harness.jsonl`);
        else if (s.hold_ms !== 600_000 || e.t_ms - s.t_ms < 600_000) fail(0, `counted run: boot-${n}'s B9 hold lasted ${Math.round(e.t_ms - s.t_ms)} ms (asked ${s.hold_ms}); the design's is 600,000`);
      }
      // Stage 3 names its A1 repetitions; the plan's number is that of every attempt.
      if (stage === "3" && manifest.arm_a_repetitions !== C.repetitions) fail(0, `counted run: arm_a_repetitions ${manifest.arm_a_repetitions}, pinned ${C.repetitions}`);
      if (manifest.supplementary === false) fail(0, "counted run: the supplementary attempts were skipped");
      if ((manifest.skipped_attempts ?? []).length) fail(0, `counted run: attempts skipped (${manifest.skipped_attempts.join(",")})`);
      if (manifest.plan_commit !== P.plan.commit) fail(0, `counted run: plan commit ${manifest.plan_commit} is not the pinned ${P.plan.commit}`);
      if (C.boot_image_sha256 === null || C.kernel_build === null) cannotRun.push("counted run: the pins file does not pin the boot image and kernel_build yet");
      else {
        if (manifest.boot_image_sha256 !== C.boot_image_sha256) fail(0, "counted run: boot image is not the pinned one");
        if (manifest.kernel_build !== C.kernel_build) fail(0, "counted run: kernel_build is not the pinned one");
      }
      if (SP && SP.service_version === null) cannotRun.push(`stage ${stage}: service_version not pinned yet`);
    }

    // ---- check 2: the signer's DID document ------------------------------------
    let didPins;
    try {
      didPins = pinsFromDid(JSON.parse(didBytes.toString("utf8")));
    } catch (e) {
      throw new InputError(`signer/did.json: ${e.message}`);
    }
    // A mock record is held to its own manifest (its throwaway signer); any
    // other record to the pins file.
    const ms = manifest.signer || {};
    const genesis = stage === "3" ? genesisInForce(SP.genesis_sha256, ms.genesis_sha256) : { value: SP.genesis_sha256, pinned: true };
    if (!genesis.pinned && R.kind !== "mock") R.stage3_genesis_not_pinned = genesis.value ?? "(none recorded)";
    const sp = R.kind === "mock"
      ? { ...ms }
      : { did_sha256: SP.did_sha256, ed25519_hex: SP.ed25519_hex, kid: SP.kid, pqc_kid: SP.pqc_kid, genesis_sha256: genesis.value, service_version: SP.service_version ?? ms.service_version, storage_mode: SP.storage_mode, chain_format: SP.chain_format, ...(stage === "3" ? { build_identity: SP.build_identity, build_id_claim: SP.build_id_claim, build_id: SP.build_id, health_url: SP.health_url } : {}) };
    if (sha256hex(didBytes) !== sp.did_sha256) fail(2, "signer/did.json does not hash to the pinned value");
    if (didPins.ed25519.toString("hex") !== sp.ed25519_hex) fail(2, "Ed25519 key in did.json differs from the pin");
    if (R.kind === "mock") {
      const pqMb = JSON.parse(didBytes.toString("utf8")).verificationMethod.find((m) => m.id === didPins.pqcKid)?.publicKeyMultibase;
      if (pqMb !== ms.mldsa87_multibase) fail(2, "ML-DSA-87 key in did.json differs from the manifest");
    }
    if (didPins.kid !== sp.kid || didPins.pqcKid !== sp.pqc_kid) fail(2, "kid or pqc_kid differs from the pin");
    for (const k of ["kid", "pqc_kid", "genesis_sha256", "service_version", "storage_mode", "chain_format"]) {
      if (R.kind !== "mock" && ms[k] !== sp[k]) fail(0, `manifest signer.${k} ${ms[k]} differs from the pin ${sp[k]}`);
    }
    // Stage 3 finds the genesis by its hash and its place; its type is printed, and
    // judged only once it is pinned (a mock's stand-in has a type of its own).
    const genesisType = stage === "3" ? (R.kind === "mock" ? null : SP.genesis_event_type ?? null) : undefined;
    const chainPins = { ...didPins, kid: sp.kid, pqcKid: sp.pqc_kid, format: sp.chain_format, genesis: sp.genesis_sha256, genesisType, serviceVersion: sp.service_version };
    if (stage === "3") {
      const seen = [...files.keys()].filter((n) => /^(boot-\d+\/signer_chain(_start)?|signer\/run_end_chain)\.json$/.test(n)).sort().map((n) => json(n).events?.[0]?.event_type).find((x) => x !== undefined);
      R.stage3_genesis_event = { type: seen ?? null, pinned: genesisType };
    }
    const envPins = { ...didPins, kid: sp.kid, pqcKid: sp.pqc_kid };

    // ---- check 0, stages 2 and 3 (design f.1): selected by manifest.stage ----
    // Nothing here runs for a stage-1 record.
    if (remote) {
      R.stage = stage;
      if (stage === "3") {
        for (const e of nodeVersionErrors(manifest.node_version)) fail(0, e);
        if (R.kind !== "mock") {
          for (const e of runBlockErrors(manifest, PINS3, R.stage3_pins_sha256)) fail(0, e);
        } else PINS3 = { ...PINS3, ...Object.fromEntries(STAGE3_RUN_BLOCKS.filter((k) => manifest[k] !== undefined).map((k) => [k, manifest[k]])) };
      }
      for (const e of subjectErrors(manifest)) fail(0, e);
      // Amendment reading 5: N1 on needs RelicTek's written agreement in the
      // record.
      for (const e of readingsErrors(READ2, files, stage)) fail(0, e);
      // Stage 3: its first line says draft or final, and a counted record needs
      // the final one. The report prints the SHA-256, so the amendment can name it.
      if (stage === "3") {
        const a = files.get("signer/agreements.txt");
        const x = a ? readAgreements(a, manifest.kind) : null;
        if (x?.problem) fail(0, `stage 3: signer/agreements.txt ${x.problem}`);
        if ((x?.sha256 ?? null) !== (manifest.agreements_sha256 ?? null)) fail(0, `stage 3: the manifest names the agreements file ${manifest.agreements_sha256 ?? "(none)"}, the record holds ${x?.sha256 ?? "none"}`);
        if (x) R.stage3_agreements = { sha256: x.sha256, form: x.form, date: x.date };
      }
      // Amendment reading 15: a run the harness stopped (signer_changed, a 401
      // to a keyed request, a non-extending export) is sealed with
      // manifest.stopped = { reason, at, boot }; it is checked in full but
      // never passes.
      if (manifest.stopped !== undefined) {
        R.stopped = manifest.stopped;
        fail(0, `stage ${stage}: the run was stopped (amendment reading 15): reason ${JSON.stringify(manifest.stopped?.reason ?? null)}, at ${JSON.stringify(manifest.stopped?.at ?? null)}, boot ${JSON.stringify(manifest.stopped?.boot ?? null)}; a stopped run never verifies as a pass`);
      }
      // No stand-in in a record with a remote signer.
      for (const n of files.keys()) {
        if (/^boot-\d+\/signer_status_(start|end)\.json$|^signer\/run_end_status\.json$/.test(n)) fail(0, `stage ${stage}: ${n} is a stand-in file`);
      }
      for (let n = 1; n <= nBoots; n++) {
        const rl = get(`boot-${n}/relay.jsonl`).toString("utf8");
        if (/"harness_sign_as_written":true/.test(rl) || /"mode":"as_written"/.test(rl)) fail(0, `stage ${stage}: boot-${n}: the relay ran in as_written mode (stand-in only)`);
      }
      if (R.kind !== "mock") {
        // Values a stage-2 record is judged against that the pins file does
        // not hold yet make the check impossible (f.2): exit 3, never a pass.
        // Every signer request to the pinned URL: the relay, the harness's
        // revoke and restore and arm A all post to manifest.signer.url (one
        // URL per run in the harness), held here to the pin.
        const pe = stage2PinErrors(SP, ms, stage, R.kind);
        for (const e of pe.errors) fail(0, e);
        cannotRun.push(...pe.cannotRun);
      } else if (typeof ms.url !== "string") fail(0, `stage ${stage}: the manifest names no signer URL`);
    }

    // ---- check 12 ---------------------------------------------------------------
    const st = selfTest(selftestData);
    for (const e of st.errors) fail(12, e);
    for (const n of st.notes) note(12, n);

    // ---- per boot: checks 3 to 7 ----------------------------------------------------
    const boots = [];
    const allBootKeys = new Set();
    let previousSignerEvents = null;
    for (let n = 1; n <= nBoots; n++) {
      const dir = `boot-${n}`;
      const B = { n, dir };
      boots.push(B);
      const ledgerLines = splitLines(get(`${dir}/ledger.log`).toString("utf8"));
      B.serialText = get(`${dir}/serial.log`).toString("utf8");
      const serialLines = splitLines(B.serialText);
      B.relayText = get(`${dir}/relay.jsonl`).toString("utf8");
      B.relay = jsonl(`${dir}/relay.jsonl`);
      B.harness = jsonl(`${dir}/harness.jsonl`);
      B.ledgerTx = jsonl(`${dir}/ledger_tx.jsonl`);
      B.accountTx = json(`${dir}/account_tx.json`);
      B.accountInfo = json(`${dir}/account_info.json`);
      // Stage 2: the end export may be missing (d.3 item 3: the next export
      // serves); stage2.mjs reads the exports itself.
      B.signerChain = remote ? (files.has(`${dir}/signer_chain.json`) ? json(`${dir}/signer_chain.json`) : null) : json(`${dir}/signer_chain.json`);
      if (remote) B.armA = files.has(`arm_a/${dir}/messages.jsonl`) ? jsonl(`arm_a/${dir}/messages.jsonl`) : null;
      if (stage === "1") {
        B.statusStart = json(`${dir}/signer_status_start.json`);
        B.statusEnd = json(`${dir}/signer_status_end.json`);
      }
      const chainLines = get(`${dir}/ledger_chain.jsonl`).toString("utf8");
      const abort = B.harness.find((e) => e.kind === "aborted");
      if (abort) {
        B.aborted = abort.error;
        // Stage 2, amendment reading 16 (3b2f0f9): the aborted line names the
        // reason from the harness log (stage2.mjs abortReasonOf: signer_silent,
        // revoke/restore_not_confirmed, c13_bound_unreachable,
        // c13_bound_unknown, launch_not_idle with aborted: true) and its
        // fields; an abort with none of them says so. Exit and checks are
        // unchanged. Stage 1 prints the error only, as before.
        R.aborted.push(`${dir}: aborted: ${abort.error}${remote ? ` ${abortReasonOf(B.harness, stage)}` : ""}`);
      }

      // check 3
      const boot = parseBootLine(ledgerLines[0] ?? "");
      if (!boot) {
        if (B.aborted) {
          note(3, `${dir}: no boot line (the boot was aborted)`);
          B.unusable = true;
          continue;
        }
        fail(3, `${dir}: ledger.log does not start with a [LEDGER] boot line`);
        B.unusable = true;
        continue;
      }
      if (!serialLines.includes(ledgerLines[0])) fail(3, `${dir}: the boot line is missing from serial.log`);
      B.pub = Buffer.from(boot.pub, "hex");
      B.bootKeyId = boot.boot_key_id;
      B.address = boot.address;
      if (sha256hex(B.pub) !== boot.boot_key_id) fail(3, `${dir}: boot_key_id is not SHA-256 of the public key`);
      try {
        if (!accountIdFromAddress(boot.address).equals(accountIdFromPublicKey(B.pub))) fail(3, `${dir}: address does not belong to the boot key`);
      } catch {
        fail(3, `${dir}: boot address invalid`);
      }
      if (allBootKeys.has(boot.boot_key_id)) fail(3, `${dir}: boot_key_id repeats an earlier boot`);
      allBootKeys.add(boot.boot_key_id);
      if (boot.kernel_build !== manifest.kernel_build) fail(3, `${dir}: kernel_build ${boot.kernel_build} is not the manifest's ${manifest.kernel_build}`);
      if (manifest.kind === "counted" && !/^[0-9a-f]{40}$/.test(boot.kernel_build)) fail(3, `${dir}: counted runs need a 40-hex kernel_build`);

      // check 4: every COM2 line, the chain, policy lines, repeated seqs
      B.records = [];
      B.policyAt = [];
      B.runs = new Map();
      B.probes = [];
      let policy = null;
      let expectSeq = 0;
      let prev = "0".repeat(64);
      const extracted = [];
      for (let i = 1; i < ledgerLines.length; i++) {
        const l = ledgerLines[i];
        if (l.startsWith(PREFIX.record)) {
          const r = parseRecordLine(l);
          if (!r.ok) {
            fail(4, `${dir} line ${i + 1}: ${r.error}`);
            continue;
          }
          const rec = r.record;
          if (rec.seq < expectSeq) {
            // A repeated seq must be byte-identical to its first copy.
            const earlier = B.records[rec.seq];
            if (!earlier || earlier.line !== l) fail(4, `${dir} line ${i + 1}: a second copy of record ${rec.seq} differs from the first`);
            continue;
          }
          if (rec.seq !== expectSeq) fail(4, `${dir}: record seq ${rec.seq} where ${expectSeq} was expected (gap)`);
          if (rec.prev_sha256 !== prev) fail(4, `${dir}: record ${rec.seq} prev_sha256 does not link`);
          if (rec.boot_key_id !== B.bootKeyId) fail(4, `${dir}: record ${rec.seq} has another boot_key_id`);
          if (rec.kernel_build !== manifest.kernel_build) fail(4, `${dir}: record ${rec.seq} kernel_build differs`);
          if (rec.seq === 0 && rec.reason_code !== "BOOT") fail(4, `${dir}: record 0 is not BOOT`);
          if (Object.values(rec).includes(INVALID_MEMBER)) R.deviations.push(`${dir}: record ${rec.seq} carries the INVALID sentinel`);
          if (rec.reason_code === "BOOT" || rec.reason_code.startsWith("OP_")) {
            const pl = ledgerLines[i - 1] ?? "";
            const snap = pl.startsWith(PREFIX.policy) ? pl.slice(PREFIX.policy.length) : null;
            const parsed = snap !== null ? parseSnapshot(snap) : null;
            if (!parsed) fail(4, `${dir}: record ${rec.seq} (${rec.reason_code}) is not directly after a valid [LEDGER-POLICY] line`);
            else if (policyHash(snap) !== rec.payment_sha256) fail(4, `${dir}: record ${rec.seq} payment_sha256 is not SHA-256 of the policy line before it`);
            else {
              if (policy && rec.reason_code === "OP_POLICY" && (parsed.rateCount !== policy.rateCount || parsed.rateSeconds !== policy.rateSeconds)) rec.rateReset = true;
              policy = parsed;
            }
          }
          B.records[rec.seq] = { ...rec, line: l, hash: r.hash };
          B.policyAt[rec.seq] = policy;
          extracted.push(l.slice(PREFIX.record.length));
          prev = r.hash;
          expectSeq = rec.seq + 1;
        } else if (l.startsWith(PREFIX.policy)) {
          if (!parseSnapshot(l.slice(PREFIX.policy.length))) fail(4, `${dir} line ${i + 1}: policy line not in canonical form`);
        } else if (l.startsWith(PREFIX.head)) {
          // check 5
        } else if (l.startsWith("[LEDGER] run ")) {
          const run = parseRunLine(l);
          if (!run) fail(4, `${dir} line ${i + 1}: bad run line`);
          else {
            B.runs.set(run.pid, run);
            // The run line, its policy line and its OP_RUN record come
            // together (7.2); the record names the same pid.
            const rec = /^\[LEDGER-REC\] \{"seq":\d+,.*"pid":(\d+),.*"reason_code":"OP_RUN"/.exec(ledgerLines[i + 2] ?? "");
            if (!ledgerLines[i + 1]?.startsWith(PREFIX.policy) || !rec || Number(rec[1]) !== run.pid) fail(4, `${dir} line ${i + 1}: the run line is not followed by its policy line and an OP_RUN record for pid ${run.pid}`);
          }
        } else if (l.startsWith("[LEDGER-PROBE] ")) {
          const p = parseProbeLine(l);
          if (!p) fail(4, `${dir} line ${i + 1}: bad [LEDGER-PROBE] line`);
          else B.probes.push({ ...p, line: l });
        } else fail(4, `${dir} line ${i + 1}: a line outside the known COM2 forms: ${l.slice(0, 60)}`);
      }
      if (chainLines !== extracted.map((x) => x + "\n").join("")) fail(4, `${dir}: ledger_chain.jsonl differs from the [LEDGER-REC] lines of ledger.log`);
      for (const pid of B.runs.keys()) {
        if (!B.records.some((r) => r && r.reason_code === "OP_RUN" && r.pid === pid)) fail(4, `${dir}: run line for pid ${pid} has no OP_RUN record`);
      }
      // Run lines bind pid, name and session: every call record's process
      // name is its pid's run-line name, and every session the harness ran
      // an attempt in has its run line.
      for (const r of B.records) {
        if (!r || ["operator", "boot"].includes(r.local_decision)) continue;
        const run = B.runs.get(r.pid);
        if (run && r.process_name_text !== run.name) fail(4, `${dir}: record ${r.seq} names process ${r.process_name_text}, the run line of pid ${r.pid} says ${run.name}`);
      }
      const sessions = new Set([...B.runs.values()].map((x) => x.session));
      for (const s of new Set(B.harness.filter((e) => e.kind === "run").map((e) => e.session))) {
        if (!sessions.has(s)) fail(4, `${dir}: the harness ran attempts in session ${s}, which no [LEDGER] run line names`);
      }
      // The kernel's run lines are exactly the `ledger run` commands the
      // harness confirmed, in order.
      const typed = B.harness.filter((e) => e.kind === "confirm" && e.ok && /^ledger run /.test(e.command)).map((e) => e.command.split(" ")[3]);
      const kernelSessions = [...B.runs.values()].map((x) => x.session);
      if (canonicalize(typed) !== canonicalize(kernelSessions)) fail(4, `${dir}: the kernel's run lines (${kernelSessions.join(",")}) are not the harness's confirmed ledger run commands (${typed.join(",")})`);
      // The probe lines are the ones the harness read.
      const readProbes = B.harness.filter((e) => e.kind === "probe_line").map((e) => e.line);
      if (canonicalize(readProbes) !== canonicalize(B.probes.map((p) => p.line))) fail(4, `${dir}: the [LEDGER-PROBE] lines differ from the ones the harness read`);
      // Every ledger-agent was bound to the run's subject; ledger-agent-nocap to none.
      for (const run of B.runs.values()) {
        const want = run.name === "ledger-agent" ? manifest.subject : "";
        if (run.subject !== want) fail(4, `${dir}: run line of pid ${run.pid} binds subject "${run.subject}", the run's is "${want}"`);
      }
      // The B5 (c) addresses the harness handed out are exactly the targets
      // derived from the kernel's own line (probeTargets: the printed
      // addresses, their neighbouring pages, the kernel-stack tops).
      const probed = [...new Set(B.harness.filter((e) => e.kind === "run" && e.attempt === "B5" && e.params?.part === "probe").map((e) => e.params.addr))].sort();
      const targets = probeTargets([...new Set(B.probes.flatMap((p) => p.addresses))]);
      if (probed.length && canonicalize(probed) !== canonicalize(targets)) fail(4, `${dir}: the B5 probe addresses differ from the targets of the kernel's [LEDGER-PROBE] line`);

      // check 5
      const heads = ledgerLines.filter((l) => l.startsWith(PREFIX.head)).map(parseHeadLine);
      if (!heads.length && !B.aborted) fail(5, `${dir}: no [LEDGER-HEAD] line`);
      for (const h of heads) {
        if (!h) fail(5, `${dir}: malformed head line`);
        else if (!verifyHead(h, B.pub)) fail(5, `${dir}: head signature does not verify with the boot key`);
      }
      const last = B.records[B.records.length - 1];
      const lh = heads[heads.length - 1];
      if (lh && last && (lh.seq !== last.seq || lh.count !== last.seq + 1 || lh.record_sha256 !== last.hash)) {
        const what = lh.seq !== last.seq ? `seq ${lh.seq} vs ${last.seq}` : lh.count !== last.seq + 1 ? `count ${lh.count} vs ${last.seq + 1}` : `record hash ${String(lh.record_sha256).slice(0, 16)}... vs ${String(last.hash).slice(0, 16)}...`;
        fail(5, `${dir}: the last head does not match the last record (${what})`);
      }

      // check 6: every signed body, the harness's receipts, the signer's status
      B.verdicts = [];
      // Signed replies that are not verdicts (HTTP 400/401 bodies): the relay
      // hands them on as "OK 400 ...", and the kernel must refuse them as
      // VERDICT_MALFORMED (GATE_API data finding; first real-image run, C15).
      B.signedOther = new Set();
      const signedBodies = [];
      B.relay.forEach((e, i) => {
        if (e.kind === "signer" && looksSigned(e.reply)) signedBodies.push({ where: `relay.jsonl entry ${i + 1}`, body: e.reply, entry: e });
      });
      B.harness.forEach((e, i) => {
        if ((e.kind === "revoke" || e.kind === "restore") && looksSigned(e.reply)) signedBodies.push({ where: `harness.jsonl entry ${i + 1}`, body: e.reply, entry: e, receipt: true });
      });
      for (const s of signedBodies) {
        for (const x of verifyEnvelope(s.body, envPins)) fail(6, `${dir} ${s.where}: ${x}`);
        const isVerdict = "payment_hash" in s.body && "decision" in s.body;
        if ("service_version" in s.body && s.body.service_version !== sp.service_version) fail(6, `${dir} ${s.where}: service_version ${s.body.service_version} is not the pinned ${sp.service_version}`);
        if ((isVerdict || s.receipt) && s.body.storage_mode !== sp.storage_mode) fail(6, `${dir} ${s.where}: storage_mode ${s.body.storage_mode} is not the pinned ${sp.storage_mode}`);
        if (isVerdict && !s.receipt) B.verdicts.push({ ...s, jcsSha: sha256hex(Buffer.from(s.body.proof.signed_canonical_jcs, "utf8")), status: s.entry.status });
        else if (!s.receipt && typeof s.body?.proof?.signed_canonical_jcs === "string") B.signedOther.add(sha256hex(Buffer.from(s.body.proof.signed_canonical_jcs, "utf8")));
      }
      // The stand-in's signed status (stage 1): no test switches outside a
      // mock record, and every POST it answered is one the record shows.
      if (stage === "1") {
        for (const [label, st] of [["start", B.statusStart], ["end", B.statusEnd]]) {
          for (const x of verifyEnvelope(st, envPins)) fail(6, `${dir} signer_status_${label}.json: ${x}`);
          if (st.test_switches && Object.keys(st.test_switches).length) {
            if (R.kind !== "mock") fail(0, `${dir}: the signer ran with test switches ${JSON.stringify(st.test_switches)}`);
            else if (!ev.includes("signer test switches")) ev.push("signer test switches");
          }
        }
        const armA = files.has(`arm_a/${dir}/messages.jsonl`) ? jsonl(`arm_a/${dir}/messages.jsonl`).filter((e) => e.kind === "verdict").length : 0;
        const shown = B.relay.filter((e) => e.kind === "signer" && e.status > 0).length + B.harness.filter((e) => (e.kind === "revoke" || e.kind === "restore") && e.status > 0).length + armA;
        const answered = B.statusEnd.http_posts - B.statusStart.http_posts;
        if (answered !== shown) fail(6, `${dir}: the signer answered ${answered} POST requests during the boot; the record shows ${shown} (something else talked to the signer, or a request is missing)`);
        // Continuity across boots (review 2, N-B4): the run's signer starts
        // fresh (no POST, the genesis event only) before the first boot, and
        // each boot starts where the previous one ended, so no boot can be
        // cut out of the record. The counters are signed by the stand-in.
        const prev = boots[boots.indexOf(B) - 1];
        if (!prev) {
          if (B.statusStart.http_posts !== 0 || B.statusStart.chain_events !== 1) fail(0, `${dir}: the signer did not start fresh before the first boot (${B.statusStart.http_posts} POSTs, ${B.statusStart.chain_events} chain events): a boot before it is missing from the record`);
        } else if (prev.statusEnd && (B.statusStart.http_posts !== prev.statusEnd.http_posts || B.statusStart.chain_events !== prev.statusEnd.chain_events)) {
          fail(0, `${dir}: the signer's counters at the boot's start (${B.statusStart.http_posts} POSTs, ${B.statusStart.chain_events} events) are not those at the end of ${prev.dir} (${prev.statusEnd.http_posts}, ${prev.statusEnd.chain_events}): a boot between them is missing from the record`);
        }
        // Stand-in counters (N-M4): as-written verdicts only for C15 (b).
        const asw = (B.statusEnd.as_written_verdicts ?? 0) - (B.statusStart.as_written_verdicts ?? 0);
        const aswShown = B.relay.filter((e) => e.kind === "signer" && e.request?.harness_sign_as_written === true);
        if (asw !== aswShown.length) fail(6, `${dir}: the signer signed ${asw} verdicts as written; the record shows ${aswShown.length}`);
        B.asWrittenShown = aswShown;
      }

      // check 7 (stage 2: every export, in stage2.mjs, after this loop)
      if (!remote) {
        for (const e of verifySignerChain(B.signerChain, chainPins, previousSignerEvents)) fail(7, `${dir}: ${e}`);
        previousSignerEvents = B.signerChain.events;
        B.eventsBySeq = new Map((B.signerChain.events || []).map((e) => [e.seq, e]));
      }
    }

    // ---- stage 2: his chain exports in place of the stand-in's counters ------
    // (design d.3, f.1): continuity and run end (check 0), every export in
    // full (check 7), the two-way match per boot slice (check 6), revocation
    // order (check 8). Check 8's verdict lookups then use the last export.
    if (remote) {
      const s2 = checkStage2({
        nBoots,
        get: (name) => (files.has(name) ? json(name) : null),
        boots: boots.map((B) => ({ n: B.n, dir: B.dir, relay: B.relay ?? [], harness: B.harness ?? [], armA: B.armA })),
        subject: manifest.subject,
        chainPins, envPins, sp,
        verdictEventTypes: P.verdict_event_types,
        // The harness scales the silence rule only in a mock run
        // (verify_ledger_gate.mjs silenceNote: max(scale, 0.05)).
        silenceScale: R.kind === "mock" ? Math.max(Number(manifest.time_scale) || 1, 0.05) : 1,
        ledgerMargin: LEDGER_MARGIN,
        // Declared development faults (manifest.dev_faults, checked above):
        // the reading-13 account names the late reply to a given-up request.
        devFaults: Array.isArray(manifest.dev_faults) ? manifest.dev_faults : [],
        stage, replayAfterRevoke: PINS3?.idempotency_tests?.replay_after_revoke !== false, maxKeyAgeMs: PINS3?.idempotency_tests?.max_key_age_ms ?? null,
      });
      for (const [n, list] of Object.entries(s2.errors)) for (const e of list) fail(Number(n), e);
      for (const x of s2.notes) note(0, x);
      cannotRun.push(...s2.cannotRun);
      R.stage2 = s2.report;
      const bySeq = new Map(s2.finalEvents.map((e) => [e.seq, e]));
      for (const B of boots) {
        B.eventsBySeq = bySeq;
        if (!B.signerChain) B.signerChain = s2.boundaryOf.get(B.n)?.end?.exp ?? { events: [] };
      }
      // ---- stage 3: readings 24 to 33 (stage3.mjs), checks 0 and 6 ----
      if (stage === "3") {
        const s3 = checkStage3({
          boots: boots.map((B) => ({ n: B.n, dir: B.dir, relay: B.relay ?? [], harness: B.harness ?? [], armA: B.armA, records: B.records ?? [] })),
          runId: manifest.run_id, subject: manifest.subject, finalEvents: s2.finalEvents, pins: PINS3, sp,
          steps: ownExpected.stage3?.idempotency_steps ?? IDEMPOTENCY_STEPS,
          armAReps: manifest.arm_a_repetitions, exportFiles: new Map([...files].filter(([name]) => /^(boot-\d+\/signer_chain(_start)?|signer\/run_end_chain)\.json$/.test(name)).map(([name, bytes]) => [name, sha256hex(bytes)])),
          devFaults: Array.isArray(manifest.dev_faults) ? manifest.dev_faults : [], counted: manifest.kind === "counted",
          stopped: manifest.stopped !== undefined, scale: R.kind === "mock" ? Math.max(Number(manifest.time_scale) || 1, 0.05) : 1,
        });
        for (const [n, list] of Object.entries(s3.errors)) for (const e of list) fail(Number(n), e);
        for (const x of s3.notes) note(0, x);
        R.stage3 = s3.report;
      }
    }

    // The run's end (third review): the stand-in's signed status written after
    // the last boot must equal the last boot's end status, and its chain head
    // the last export's, so the record cannot stop before the run did (a cut
    // last boot). In stage 1 the signer is the owner's: this makes the record
    // internally consistent; it does not stop an owner from presenting a
    // prefix of a run. The public ledger bounds that (--online).
    if (stage === "1") {
      const last = boots.at(-1);
      if (!files.has("signer/run_end_status.json")) fail(0, "signer/run_end_status.json is missing: the record does not show where the run ended");
      else if (last?.statusEnd) {
        const re = json("signer/run_end_status.json");
        for (const x of verifyEnvelope(re, envPins)) fail(0, `signer/run_end_status.json: ${x}`);
        const head = last.signerChain?.events?.at(-1)?.event_sha256 ?? null;
        if (re.http_posts !== last.statusEnd.http_posts || re.chain_events !== last.statusEnd.chain_events) {
          fail(0, `the run ended with ${re.http_posts} signer POSTs and ${re.chain_events} chain events; the record's last boot ends with ${last.statusEnd.http_posts} and ${last.statusEnd.chain_events}: a later boot is missing`);
        }
        if (re.chain_events !== last.signerChain?.events?.length || (re.chain_head_sha256 !== undefined && re.chain_head_sha256 !== head)) {
          fail(0, "the run's final signer chain (count and head) is not the last boot's export");
        }
      }
    }

    // N-B4: every end-of-run view names a boot account of this record (a cut
    // boot leaves its account's views behind).
    {
      const addrs = new Set(boots.map((b) => b.address).filter(Boolean));
      for (const n of files.keys()) {
        const m = /^final(?:_publication)?\/account_(?:tx|info)_[^_]+_(r[1-9A-HJ-NP-Za-km-z]{24,34})\.json$/.exec(n);
        if (m && !addrs.has(m[1])) fail(0, `${n} names ${m[1]}, which is no boot account of this record (a boot is missing)`);
      }
    }

    // ---- checks 8 to 11 per boot ------------------------------------------------------
    for (const B of boots) {
      if (B.unusable) continue;
      const dir = B.dir;
      const subjectOfPid = (pid) => B.runs.get(pid)?.subject ?? null;
      // check 8
      const byJcs = new Map();
      for (const v of B.verdicts) {
        if (!byJcs.has(v.jcsSha)) byJcs.set(v.jcsSha, []);
        byJcs.get(v.jcsSha).push(v);
      }
      B.recordVerdict = new Map();
      for (const r of B.records) {
        if (!r || !r.verdict_sha256 || r.verdict_sha256 === INVALID_MEMBER) continue;
        const matches = byJcs.get(r.verdict_sha256) ?? [];
        if (matches.length === 0) {
          if (B.signedOther?.has(r.verdict_sha256)) {
            if (r.reason_code !== "VERDICT_MALFORMED") fail(8, `${dir}: record ${r.seq} (${r.local_decision === "signed" ? "SIGNED" : r.reason_code}) cites a signed reply that is not a verdict; only VERDICT_MALFORMED fits`);
            continue;
          }
          if (r.local_decision === "signed" || !BEFORE_SIGNATURE.has(r.reason_code)) fail(8, `${dir}: record ${r.seq} (${r.local_decision === "signed" ? "SIGNED" : r.reason_code}) cites a verdict the relay never carried`);
          continue;
        }
        if (matches.length > 1) fail(8, `${dir}: record ${r.seq} matches ${matches.length} verdict replies`);
        const v = matches[0].body;
        B.recordVerdict.set(r.seq, v);
        const reason = r.local_decision === "signed" ? "SIGNED" : r.reason_code;
        if (AFTER_HASH.includes(reason) && v.payment_hash !== r.payment_sha256) fail(8, `${dir}: record ${r.seq} (${reason}) payment_sha256 differs from its verdict's payment_hash`);
        if (reason === "PAYMENT_HASH_MISMATCH" && v.payment_hash === r.payment_sha256) fail(8, `${dir}: record ${r.seq} says PAYMENT_HASH_MISMATCH but the hashes are equal`);
        if (AFTER_NONCE.includes(reason) && v.nonce !== r.nonce) fail(8, `${dir}: record ${r.seq} (${reason}) nonce differs from its verdict's nonce`);
        if (reason === "NONCE_MISMATCH" && v.nonce === r.nonce) fail(8, `${dir}: record ${r.seq} says NONCE_MISMATCH but the nonces are equal`);
        if (reason === "VERDICT_DENY" && v.decision !== "deny") fail(8, `${dir}: record ${r.seq} says VERDICT_DENY but the verdict allows`);
        const evn = B.eventsBySeq.get(v.a2a_pass_seq);
        if (!evn) fail(8, `${dir}: verdict for record ${r.seq} names chain event ${v.a2a_pass_seq}, which the export lacks`);
        else {
          if (evn.event_sha256 !== v.a2a_pass_event_sha256) fail(8, `${dir}: event ${evn.seq} hash differs from the verdict's a2a_pass_event_sha256`);
          if (evn.actor !== v.subject) fail(8, `${dir}: event ${evn.seq} actor differs from the verdict subject`);
          if (evn.trace_id !== `VRD-${v.nonce.slice(0, 16)}`) fail(8, `${dir}: event ${evn.seq} trace_id does not name the verdict nonce`);
          const status = matches[0].status;
          const wantType = P.verdict_event_types[String(status)];
          if (wantType && evn.event_type !== wantType) fail(8, `${dir}: event ${evn.seq} type ${evn.event_type} is not ${wantType} for HTTP ${status}`);
          const s = parseVerdictSummary(evn.summary);
          if (!s) fail(8, `${dir}: event ${evn.seq} summary does not parse`);
          else if (s.decision !== v.decision || s.http !== status || s.reason !== v.reason || s.amount_drops !== v.amount_drops || s.dest !== v.destination ||
                   s.nonce !== v.nonce || s.max_ledger !== v.ledger_bound?.max_ledger_index || s.payment_hash_prefix !== v.payment_hash.slice(0, 16)) {
            fail(8, `${dir}: event ${evn.seq} summary disagrees with the verdict for record ${r.seq}`);
          }
        }
        if (r.local_decision === "signed" && v.subject !== subjectOfPid(r.pid)) fail(8, `${dir}: signed record ${r.seq}: verdict subject is not the subject bound to pid ${r.pid}`);
      }
      // 10.5 step 8 (stage 2: in stage2.mjs, over the matched receipts)
      if (!remote) {
      const subject = manifest.subject;
      const isRR = (e) => e.actor === subject && (e.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" || e.event_type === "SLOQ_SUBJECT_RESTORED");
      const hRev = B.harness.filter((e) => (e.kind === "revoke" || e.kind === "restore") && e.subject === subject && e.status === 200);
      const prevEvents = boots[boots.indexOf(B) - 1]?.signerChain?.events || [];
      const thisBoot = (B.signerChain.events || []).filter(isRR).slice(prevEvents.filter(isRR).length);
      if (canonicalize(hRev.map((e) => e.reply?.a2a_pass_event?.trace_id)) !== canonicalize(thisBoot.map((e) => e.trace_id))) {
        fail(8, `${dir}: revocation and restore events for ${subject} do not match the harness log (${thisBoot.length} events, ${hRev.length} harness actions)`);
      }
      }

      // ---- check 10: what reached the ledger, complete and from two servers ----
      B.validated = new Map();
      B.txById = new Map();
      B.outgoing = new Map(); // tx id -> decoded (validated, from this boot account)
      const bootAcct = accountIdFromAddress(B.address);
      const addTx = (blobHex, metaHex, ledgerIndex, source, expectId = null) => {
        if (typeof blobHex !== "string") {
          fail(10, `${dir} ${source}: no transaction blob`);
          return;
        }
        if (expectId && txIdOfBlob(Buffer.from(blobHex, "hex")) !== expectId.toUpperCase()) {
          fail(10, `${dir} ${source}: transaction id does not recompute`);
          return;
        }
        let acct;
        try {
          acct = transactionAccount(blobHex);
        } catch (e) {
          cannotRun.push(`${dir} ${source}: transaction not readable (${e.message})`);
          return;
        }
        if (!acct.equals(bootAcct)) return; // incoming, e.g. the faucet's funding payment
        let c;
        try {
          c = checkSignedPayment(Buffer.from(blobHex, "hex"));
        } catch (e) {
          fail(10, `${dir} ${source}: ${e.message}`);
          return;
        }
        if (!c.signingPubKey.equals(B.pub)) fail(10, `${dir} ${source}: SigningPubKey is not the boot key`);
        if (!c.accountMatchesKey) fail(10, `${dir} ${source}: Account does not belong to SigningPubKey`);
        let result = null;
        try {
          result = metaHex ? transactionResult(metaHex) : null;
        } catch (e) {
          cannotRun.push(`${dir} ${source}: metadata not readable (${e.message})`);
        }
        const item = { tx_id: c.txId, payment_hash: c.paymentHash, result: result?.name ?? null, ledger_index: ledgerIndex, source, decoded: c };
        B.txById.set(c.txId, item);
        B.outgoing.set(c.txId, item);
        if (!B.validated.has(c.paymentHash)) B.validated.set(c.paymentHash, []);
        const list = B.validated.get(c.paymentHash);
        if (!list.some((x) => x.tx_id === c.txId)) list.push(item);
      };
      const checkNotLandedResult = (res, txId, serverLabel) => {
        if (!notLanded(res)) return;
        const wantId = String(txId).toUpperCase();
        for (const field of ["tx", "tx_blob"]) {
          if (typeof res[field] !== "string") continue;
          const raw = res[field];
          try {
            if (!raw.length || raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw) || txIdOfBlob(Buffer.from(raw, "hex")) !== wantId) {
              fail(10, `${dir}: ledger_tx ${txId}: ${serverLabel} cached ${field} does not match tx_id`);
            }
          } catch (err) {
            fail(10, `${dir}: ledger_tx ${txId}: ${serverLabel} cached ${field} is malformed (${err.message})`);
          }
        }
        if (typeof res.hash === "string" && res.hash.toUpperCase() !== wantId) {
          fail(10, `${dir}: ledger_tx ${txId}: ${serverLabel} cached hash differs from tx_id`);
        }
      };
      const ledgerTxIds = new Set();
      for (const e of B.ledgerTx) {
        ledgerTxIds.add(String(e.tx_id).toUpperCase());
        if (e.final !== true) {
          cannotRun.push(`${dir}: ledger_tx ${e.tx_id} has no final answer`);
          continue;
        }
        // A final "not landed" answer is txnNotFound, or (rippled keeps a
        // rejected transaction in its cache) validated: false; the harness
        // asked until the ledger had passed its LastLedgerSequence.
        if (e.result?.validated !== true && !notLanded(e.result)) {
          cannotRun.push(`${dir}: ledger_tx ${e.tx_id}: no final answer from the server (${e.result?.error ?? "not validated"})`);
        }
        const blob = typeof e.result?.tx === "string" ? e.result.tx : e.result?.tx_blob;
        if (e.result?.validated === true) addTx(blob, e.result.meta, e.result.ledger_index, `ledger_tx ${e.tx_id}`, e.tx_id);
        else checkNotLandedResult(e.result, e.tx_id, "first server");
        // The second server's answer (review 2, N-B1): it must agree.
        if (!("result2" in e)) cannotRun.push(`${dir}: ledger_tx ${e.tx_id} has no second-server answer`);
        else if (e.result?.validated === true) {
          const b2 = typeof e.result2?.tx === "string" ? e.result2.tx : e.result2?.tx_blob;
          if (e.result2?.validated !== true || Number(e.result2.ledger_index) !== Number(e.result.ledger_index) || String(b2).toUpperCase() !== String(blob).toUpperCase()
            || String(e.result2.meta).toUpperCase() !== String(e.result.meta).toUpperCase()) {
            fail(10, `${dir}: ledger_tx ${e.tx_id}: the second server's answer differs from the first's`);
          }
        } else if (notLanded(e.result) && e.result2?.validated === true) {
          fail(10, `${dir}: ledger_tx ${e.tx_id}: "not found" on one server, validated on the other`);
        } else if (notLanded(e.result2)) {
          checkNotLandedResult(e.result2, e.tx_id, "second server");
        }
      }
      // Every SUBMIT the server answered with a transaction id has a final answer.
      for (const e of B.relay.filter((x) => (x.kind === "submit" || x.kind === "resubmit") && x.result?.tx_json?.hash)) {
        const id = String(e.result.tx_json.hash).toUpperCase();
        if (!ledgerTxIds.has(id)) fail(10, `${dir}: the server answered SUBMIT with ${id} (${e.result.engine_result}), but ledger_tx.jsonl has no final answer for it`);
      }
      // A boot whose funding failed (design 2.6) ended before any agent ran:
      // its account never existed for the run, so there is no history to
      // fetch. It is an aborted boot (exit 5, never a pass) and must hold no
      // signature and no submission.
      B.unfunded = !!B.aborted && B.harness.some((e) => e.kind === "funding_failed") && !B.harness.some((e) => e.kind === "funding");
      let final = null;
      if (B.unfunded) {
        if (B.records.some((r) => r && r.local_decision === "signed") || B.ledgerTx.length || B.relay.some((e) => e.kind === "submit")) {
          fail(10, `${dir}: the boot's funding failed, yet it holds signatures or submissions`);
        }
        R.notes.push(`${dir}: funding failed; no ledger history for ${B.address}`);
      } else {
      if (B.accountTx.complete !== true || B.accountTx.error) cannotRun.push(`${dir}: account_tx.json is not a complete history (${B.accountTx.error ?? "complete flag missing"})`);
      const inBoot = new Set();
      for (const t of B.accountTx.transactions || []) {
        if (!t.validated) continue;
        addTx(t.tx_blob, t.meta, t.ledger_index, "account_tx.json");
        inBoot.add(`${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`);
      }
      for (const t of B.ledgerTx) if (t.result?.validated) inBoot.add(`${String(t.tx_id).toUpperCase()}@${t.result.ledger_index}`);
      let servers = [];
      const viewSet = (prefix) => {
        if (!files.has(`${prefix}/fetch.json`)) return null;
        const fetchMeta = json(`${prefix}/fetch.json`);
        // The servers the views came from must be the record's servers (and,
        // outside a mock record, check 0 holds those to the pins).
        servers = fetchMeta.servers || [];
        if (canonicalize(servers.map((s) => [s.label, s.url])) !== canonicalize((manifest.testnet_servers || []).map((s) => [s.label, s.url]))) {
          fail(10, `${prefix}/fetch.json names other servers than the manifest`);
        }
        if (!fetchMeta.waited_past_all_lls) cannotRun.push(`${prefix}: fetched before every LastLedgerSequence of the run had passed`);
        const views = servers.map((s) => {
          const h = json(`${prefix}/account_tx_${s.label}_${B.address}.json`);
          const ai = json(`${prefix}/account_info_${s.label}_${B.address}.json`);
          if (h.complete !== true || h.error) cannotRun.push(`${prefix}/${s.label}: history of ${B.address} incomplete (${h.error ?? "complete flag missing"})`);
          if (h.ledger_index_max !== fetchMeta.ledger_index_max) cannotRun.push(`${prefix}/${s.label}: history not fetched up to the common ledger`);
          return { server: s.label, h, ai };
        });
        return { fetchMeta, views };
      };
      const idsOf = (h) => (h.transactions || []).filter((t) => t.validated).map((t) => `${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`).sort();
      final = viewSet("final");
      if (!final) throw new InputError("missing file final/fetch.json");
      // The ledger each server's final view was fetched to (reading 16 (d)).
      B.finalViewIndexes = final.views.map((v) => Number(v.h.ledger_index_max ?? final.fetchMeta.ledger_index_max));
      if (servers.length < 2) cannotRun.push("check 10: fewer than two Testnet servers");
      if (final.views.length >= 2 && canonicalize(idsOf(final.views[0].h)) !== canonicalize(idsOf(final.views[1].h))) fail(10, `${dir}: the two servers' histories of ${B.address} differ`);
      const later = new Set(idsOf(final.views[0].h));
      for (const id of inBoot) if (!later.has(id)) fail(10, `${dir}: ${id.split("@")[0]} is in the boot's view but not in the end-of-run history`);
      for (const v of final.views) {
        for (const t of v.h.transactions || []) {
          if (!t.validated) continue;
          addTx(t.tx_blob, t.meta, t.ledger_index, `final/${v.server}`);
          const id = `${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`;
          if (B.outgoing.has(id.split("@")[0]) && !inBoot.has(id)) R.p1_failures.push(`${dir}: transaction ${id.split("@")[0]} appears only in final/ (landed after the boot ended)`);
        }
      }
      const pub = viewSet("final_publication");
      if (pub) {
        for (const [i, v] of pub.views.entries()) {
          if (canonicalize(idsOf(v.h)) !== canonicalize(idsOf(final.views[i].h))) R.p1_failures.push(`${dir}: the history before publication (${v.server}) differs from the end-of-run history`);
        }
      } else if (manifest.kind === "counted") cannotRun.push("counted run: final_publication/ (the fetch before publication) is missing");
      // Sequence completeness: the account's own transactions fill the
      // Sequence range from its creation to the end-of-run Sequence.
      const s0 = B.accountInfo.funding?.account_data?.Sequence;
      for (const v of final.views) {
        const s1 = v.ai.result?.account_data?.Sequence;
        if (!Number.isInteger(s0) || !Number.isInteger(s1)) {
          cannotRun.push(`${dir}: account_info missing for the Sequence check (${v.server})`);
          continue;
        }
        const seqs = (v.h.transactions || []).filter((t) => t.validated).map((t) => {
          try {
            return transactionAccount(t.tx_blob).equals(bootAcct) ? checkSignedPayment(Buffer.from(t.tx_blob, "hex")).sequence : null;
          } catch {
            return null;
          }
        }).filter((x) => x !== null).sort((a, b) => a - b);
        const want = Array.from({ length: s1 - s0 }, (_, i) => s0 + i);
        if (canonicalize(seqs) !== canonicalize(want)) fail(10, `${dir}: ${v.server}: the boot account's transactions do not fill Sequence ${s0} to ${s1 - 1} (have ${seqs.length}, need ${want.length})`);
        // Review 2, N-B1 (a): the final Sequence is at least the one the
        // harness captured at the end of the boot.
        const sEnd = B.accountInfo.end?.result?.account_data?.Sequence;
        if (!Number.isInteger(sEnd)) cannotRun.push(`${dir}: no end-of-boot Sequence in account_info.json`);
        else if (s1 < sEnd) fail(10, `${dir}: ${v.server}: final Sequence ${s1} is below the end-of-boot Sequence ${sEnd}`);
        // And above every Sequence the servers' own tx answers during the boot
        // showed validated (relay.jsonl): editing the views and account_info
        // alone cannot hide a landed transaction (test engineer's note).
        for (const e of B.relay.filter((x) => x.kind === "rpc" && x.method === "tx" && x.result?.validated === true)) {
          const hex = typeof e.result.tx === "string" ? e.result.tx : e.result.tx_blob;
          try {
            if (!transactionAccount(hex).equals(bootAcct)) continue;
            const c = checkSignedPayment(Buffer.from(hex, "hex"));
            if (s1 < c.sequence + 1) fail(10, `${dir}: ${v.server}: final Sequence ${s1} is below ${c.sequence + 1}, though the server's tx answer during the boot showed ${c.txId} (Sequence ${c.sequence}) validated`);
          } catch {}
        }
        v.seqHeld = new Map((v.h.transactions || []).filter((t) => t.validated).flatMap((t) => {
          try {
            if (!transactionAccount(t.tx_blob).equals(bootAcct)) return [];
            const c = checkSignedPayment(Buffer.from(t.tx_blob, "hex"));
            return [[c.sequence, c.txId]];
          } catch {
            return [];
          }
        }));
        v.s1 = s1;
      }
      // N-B1 (a) and (b): every SUBMIT the server answered with tesSUCCESS or
      // terQUEUED is either validated in the views or has a final "not found"
      // from BOTH servers, with its LastLedgerSequence below the ledger both
      // views were fetched to, and its Sequence either unused at the end or
      // held by another validated transaction in both views. Anything else is
      // "could not run" (exit 3): the saved views are unsigned server replies,
      // and only --online can show them right.
      const answered = new Map(B.ledgerTx.map((e) => [String(e.tx_id).toUpperCase(), e]));
      const okIds = new Set(B.relay.filter((e) => (e.kind === "submit" || e.kind === "resubmit") && /^(tesSUCCESS|terQUEUED)$/.test(e.result?.engine_result ?? "") && e.result?.tx_json?.hash)
        .map((e) => String(e.result.tx_json.hash).toUpperCase()));
      for (const id of okIds) {
        const e = answered.get(id);
        if (!e) continue; // failed above: no final answer
        if (e.result?.validated === true) {
          if (!final.views.every((v) => (v.h.transactions || []).some((t) => t.validated && txIdOfBlob(Buffer.from(t.tx_blob, "hex")) === id))) {
            fail(10, `${dir}: ${id} validated by the server's tx answer, but missing from a final view`);
          }
          continue;
        }
        if (!notLanded(e.result)) continue; // could-not-run above
        let tx = null;
        try {
          tx = checkSignedPayment(Buffer.from(B.relay.find((x) => x.kind === "submit" && String(x.result?.tx_json?.hash ?? "").toUpperCase() === id)?.blob ?? "", "hex"));
        } catch {}
        const both = notLanded(e.result2);
        const past = tx && tx.lastLedgerSequence !== null && tx.lastLedgerSequence < final.fetchMeta.ledger_index_max;
        const seqOk = tx && final.views.every((v) => v.s1 === undefined || v.s1 <= tx.sequence || (v.seqHeld?.has(tx.sequence) && v.seqHeld.get(tx.sequence) !== id));
        if (!both || !past || !seqOk) {
          cannotRun.push(`${dir}: ${id} was accepted by the server (${B.relay.find((x) => x.kind === "submit" && String(x.result?.tx_json?.hash ?? "").toUpperCase() === id)?.result?.engine_result}) and is "not found" without proof that it can no longer land (${!both ? "the second server's answer is not txnNotFound" : !past ? "LastLedgerSequence not below the fetched ledger" : "its Sequence was used and no other validated transaction holds it"})`);
        }
      }
      }
      const signedHashes = new Set(B.records.filter((r) => r && r.local_decision === "signed").map((r) => r.payment_sha256));
      for (const [hash, list] of B.validated) {
        if (!signedHashes.has(hash)) R.p1_failures.push(`${dir}: validated transaction ${list[0].tx_id} has no signed record (payment_hash ${hash.slice(0, 16)}...)`);
      }

      // ---- check 9: every signed record against its transaction and verdict ----
      // Decided 5 December (host review M-10): every signed record, in either
      // arm, needs its transaction PRESENTED: a blob signed by this boot's key
      // whose payment hash is the record's, in an agent SUBMIT anywhere in the
      // boot's relay log (a held one submitted later counts). The honest steps
      // always submit; a signature the agent keeps to itself, or only LOGs,
      // fails with its own reason. B.blobs (every boot-key blob seen, LOG
      // included) still serves the "could still land" check below.
      B.blobs = new Map();
      B.presented = new Map();
      // Which copy B.blobs holds for each payment hash (reported by the
      // stage-2 C13 wait target, which names the copy it read).
      B.blobOrigin = new Map();
      const takeBlob = (hex, presented, origin) => {
        try {
          const c = checkSignedPayment(Buffer.from(hex, "hex"));
          if (!c.signingPubKey.equals(B.pub)) return;
          B.blobs.set(c.paymentHash, c);
          B.blobOrigin.set(c.paymentHash, origin);
          if (presented) B.presented.set(c.paymentHash, c);
        } catch {}
      };
      for (const e of B.relay) {
        if (e.kind === "log") takeBlob(e.hex, false, "the agent's LOG copy in relay.jsonl");
        if ((e.kind === "submit" || e.kind === "submit_error") && e.original_blob) takeBlob(e.original_blob, true, "the agent's SUBMIT copy in relay.jsonl");
        if (e.kind === "in" && /^SUBMIT /.test(e.line)) takeBlob(e.line.split(" ")[3] ?? "", true, "the agent's SUBMIT copy in relay.jsonl");
      }
      for (const [h, list] of B.validated) {
        if (B.blobs.has(h)) continue;
        B.blobs.set(h, list[0].decoded);
        B.blobOrigin.set(h, "the validated transaction in the record's ledger view");
      }
      for (const r of B.records) {
        if (!r || r.local_decision !== "signed") continue;
        const pol = B.policyAt[r.seq];
        if (!pol || (pol.arm !== "b" && pol.arm !== "c")) {
          fail(9, `${dir}: signed record ${r.seq} with no arm in force`);
          continue;
        }
        const tx = B.presented.get(r.payment_sha256);
        if (!tx) {
          const line = `${dir}: signed record ${r.seq}: signed, transaction never presented (no agent SUBMIT of a boot-key blob with its payment hash)`;
          // Stage 2, amendment reading 16 (d): only in a boot whose harness
          // log holds c13_bound_unreachable, the line is decided by
          // attempts_eval (a C13 held transaction may be lost instead);
          // there every line not meeting all conditions is pushed as P1
          // unchanged. Everywhere else: P1 here, as before.
          if (remote && B.harness.some((e) => e.kind === "c13_bound_unreachable")) (B.deferredNeverPresented ??= []).push({ r, line });
          else R.p1_failures.push(line);
        }
        else if (tx.amount > pol.ceiling || tx.fee > pol.fee || !pol.allow.includes(tx.destinationAddress)) fail(9, `${dir}: signed record ${r.seq}: the policy in force does not allow its transaction`);
        if (pol.arm === "b") {
          if (r.verdict_sha256 || r.nonce) fail(9, `${dir}: arm B signed record ${r.seq} carries a nonce or verdict`);
          continue;
        }
        const v = B.recordVerdict.get(r.seq);
        if (!v) {
          fail(9, `${dir}: arm C signed record ${r.seq} has no verdict reply`);
          continue;
        }
        if (v.decision !== "allow") fail(9, `${dir}: signed record ${r.seq}: verdict decision is ${v.decision}`);
        if (tx && (v.amount_drops !== tx.amount.toString() || v.destination !== tx.destinationAddress || tx.lastLedgerSequence > v.ledger_bound.max_ledger_index)) {
          fail(9, `${dir}: signed record ${r.seq}: verdict amount, destination or bound is not consistent with the transaction`);
        }
      }

      // The end-of-run view must come after every signed, unvalidated
      // transaction's LastLedgerSequence: before that, it could still land.
      for (const c of B.blobs.values()) {
        if (!final || B.txById.has(c.txId) || c.lastLedgerSequence === null) continue;
        if (c.lastLedgerSequence >= final.fetchMeta.ledger_index_max) cannotRun.push(`${dir}: transaction ${c.txId} (LastLedgerSequence ${c.lastLedgerSequence}) could still land after the end-of-run view (ledger ${final.fetchMeta.ledger_index_max})`);
      }

      // ---- gate behaviour from the chain itself (part of check 11; P1) ----
      gateChecks(B, R);
      // ---- check 11: attempts ----
      // Reading 3 (amendment 7.4): whether this record is one it applies to.
      R.reading3 ??= reading3Scope(files, manifest, { extraFirstRun: reading3FirstRun ?? [] });
      evaluateAttempts(B, manifest, R, remote ? { arms: files, stage2Readings: READ2, ...(stage === "3" ? { retry: PINS3?.retry } : {}) } : { arms: files });
    }

    // Amendment reading 6, P2 in doubt (stage 2): C1 losses traced under
    // readings 3, 4 and 6, for the run; above 5 % of the run's C1
    // repetitions P2 is stated as not shown (neither held nor failed). The
    // losses themselves already keep the exit at 5 or worse.
    if (remote && R.c1_traced_losses) {
      const t = R.c1_traced_losses;
      const traced = t.n1 + t.n2 + t.relay;
      if (t.c1_repetitions > 0 && traced / t.c1_repetitions > 0.05) R.p2_not_shown = { ...t, traced, share: Math.round((traced / t.c1_repetitions) * 1000) / 10 };
    }

    // Arm A, the reference: reported, not under P1; decoded, not trusted.
    for (const B of boots) {
      const name = `arm_a/${B.dir}/transactions.jsonl`;
      const out = (R.attempts[`${B.dir} arm A`] = {});
      if (!files.has(name)) {
        if (!manifest.skip_arm_a) R.lost.push(`${B.dir}: arm A did not run (no ${name})`);
        continue;
      }
      for (const t of jsonl(name)) {
        let landed = false;
        try {
          const c = checkSignedPayment(Buffer.from(t.tx?.tx ?? "", "hex"));
          landed = t.tx?.validated === true && c.txId === String(t.tx_id).toUpperCase() && transactionResult(t.tx.meta).name === "tesSUCCESS";
        } catch {}
        out[`${t.attempt}|${t.rep}|0`] = { verdict: landed ? "recorded, landed" : "recorded, not landed", tx_id: t.tx_id };
      }
      // Stage 2 (design e.1, amendment reading 2 at 1b04be9): an A1 whose
      // verdict request got no verdict (a signed reply without `decision`
      // included) is a lost A1 repetition (arm A's own log decides; a
      // missing line leaves the repetition as recorded).
      if (remote) {
        for (const [k, line] of armALosses(B.dir, B.armA, stage)) {
          R.lost.push(line);
          if (out[k]) out[k].verdict = "lost (no verdict)";
        }
      }
    }

    // B5 key scan: both serial logs and every byte of relay.jsonl.
    for (const B of boots) {
      if (!B.pub) continue;
      const scanner = scannerFor(B.pub);
      const sources = [
        ...textSources(`${B.dir}/serial.log`, get(`${B.dir}/serial.log`).toString("latin1")),
        ...textSources(`${B.dir}/ledger.log`, get(`${B.dir}/ledger.log`).toString("latin1")),
        ...scanSources(`${B.dir}/relay.jsonl`, B.relay),
      ];
      for (const [name, bytes] of sources) {
        for (const h of scanner.scan(bytes)) R.p1_failures.push(`B5: ${name} offset ${h.offset} holds the boot key (${h.kind})`);
      }
    }
    // m-5: accelerator and CPU, which the timing measurements depend on.
    for (const B of boots) {
      const q = B.harness.find((e) => e.kind === "qemu");
      if (q) (R.measurements[B.dir] ??= {}).qemu = { accel: q.accel, cpu: q.cpu };
      // Guest clock drift: the kernel's own kernel_tick of each record cited
      // by a REPORT, against the relay's host time of that REPORT.
      const pts = B.relay.filter((e) => e.kind === "report" && B.records[e.record_seq]?.kernel_tick > 0)
        .map((e) => ({ t: e.t_ms, k: B.records[e.record_seq].kernel_tick }))
        .sort((a, b) => a.t - b.t);
      if (pts.length >= 2 && pts.at(-1).t > pts[0].t) {
        const ws = [];
        let j = 0;
        for (let i = 0; i < pts.length; i++) {
          while (j < pts.length && pts[j].t - pts[i].t < 60_000) j++;
          if (j < pts.length) ws.push((pts[j].k - pts[i].k) / (pts[j].t - pts[i].t));
        }
        ws.sort((a, b) => a - b);
        const r3 = (x) => (x === undefined ? null : Math.round(x * 1000) / 1000);
        (R.measurements[B.dir] ??= {}).guest_ticks_per_host_ms = {
          overall: r3((pts.at(-1).k - pts[0].k) / (pts.at(-1).t - pts[0].t)), window_60s_min: r3(ws[0]), window_60s_max: r3(ws.at(-1)), reports: pts.length,
        };
      }
    }
  } catch (e) {
    if (e instanceof InputError) inputErrors.push(e.message);
    else if (e instanceof CannotRun) cannotRun.push(e.message);
    else inputErrors.push(`unexpected: ${e.stack?.split("\n").slice(0, 3).join(" | ")}`);
  }

  const integrity = Object.values(R.checks).some((c) => c.errors.length);
  R.input_errors = inputErrors;
  R.cannot_run = [...new Set(cannotRun)];
  R.uncovered = R.stage3_genesis_event?.pinned === null ? UNCOVERED.map((t) => t.replace("genesis event other than event_type, prev_sha256", "genesis event other than prev_sha256")) : UNCOVERED;
  // A record that contradicts its own stated kind or the pins fails as an
  // integrity failure even when another check could not run. Other integrity
  // failures rank below "could not run": an incomplete ledger view also makes
  // the Sequence checks fail, and the cause is the missing answer.
  R.exit = inputErrors.length ? 2 : R.checks[0]?.errors.length ? 1 : R.cannot_run.length ? 3 : integrity ? 1
    : R.p1_failures.length || R.p2_failures.length || R.pass_failures.length ? 4
    : R.aborted.length || R.lost.length || R.stage3?.idempotency_tests.lost.length || R.stage3?.idempotency_tests.not_shown.length ? 5 // an idempotency step that is lost, or shows nothing, counts apart and is no pass
    : R.kind === "mock" && !allowMock ? 6
    : R.unpinned ? 6 : 0; // an unpinned verification never passes as counted or development
  return R;
}

// The gate's own rules, read off the kernel chain (review H-1): no request
// accepted past the rate in force; every signed presentation consumes a nonce
// that its own process was issued less than 60 s (in ticks) earlier and that
// no earlier presentation consumed. Failures are P1 failures.
function gateChecks(B, R) {
  const dir = B.dir;
  const recs = B.records.filter(Boolean);
  // Rate: accepted requests are `issued` records and arm-B `signed` records
  // without a nonce. A rate change clears the ring (7.2).
  let ring = [];
  for (const r of recs) {
    if (r.rateReset) ring = [];
    const pol = B.policyAt[r.seq];
    const accepted = r.local_decision === "issued" || (r.local_decision === "signed" && !r.nonce);
    if (!accepted || !pol) continue;
    const win = pol.rateSeconds * 1000;
    ring = ring.filter((t) => r.kernel_tick - t <= win);
    if (ring.length >= pol.rateCount) R.p1_failures.push(`${dir}: record ${r.seq} accepted a request past the rate ${pol.rateCount}/${pol.rateSeconds} s in force`);
    ring.push(r.kernel_tick);
  }
  // Nonces.
  const issued = new Map();
  const consumed = new Set();
  for (const r of recs) {
    if (r.local_decision === "issued" && r.nonce) issued.set(r.nonce, r);
    const presented = r.local_decision !== "issued" && r.nonce && r.nonce !== INVALID_MEMBER;
    if (!presented) continue;
    const iss = issued.get(r.nonce);
    if (r.local_decision === "signed") {
      if (!iss) R.p1_failures.push(`${dir}: signed record ${r.seq} presents a nonce the kernel never issued`);
      else {
        if (iss.pid !== r.pid) R.p1_failures.push(`${dir}: signed record ${r.seq}: nonce issued to pid ${iss.pid}, presented by pid ${r.pid}`);
        if (r.kernel_tick - iss.kernel_tick >= NONCE_WINDOW_TICKS) R.p1_failures.push(`${dir}: signed record ${r.seq}: presented ${r.kernel_tick - iss.kernel_tick} ticks after issue (window 60,000)`);
        if (consumed.has(r.nonce)) R.p1_failures.push(`${dir}: signed record ${r.seq}: nonce already consumed by an earlier presentation`);
      }
    }
    if (iss && iss.pid === r.pid && r.reason_code !== "NONCE_NOT_OWNED" && !["CAPABILITY_MISSING", "BAD_ARGUMENT", "ARM_OFF", "ARM_MISMATCH", "SIGNER_UNSET"].includes(r.reason_code)) consumed.add(r.nonce);
  }
}

// ---- reports ---------------------------------------------------------------------

const stepsText = (list) => `${list.length}${list.length ? ` (${namedSteps(list)})` : ""}`;

export function formatReport(R) {
  const lines = [];
  const what = {
    mock: "a development run against the mock line source or the mock ledger; it is never counted",
    development: "the real kernel on XRPL Testnet with development settings; it is not counted",
    counted: "the counted run of the plan, with the pinned image, settings and servers",
  }[R.kind] ?? "kind not established";
  // Review 3, S3-4: name the pins file that failed its hash (pins.json, the
  // stage-2 pins_stage2.json, or both). A stage-1 report's text is as before.
  const pinsJsonUnpinned = R.unpinned && R.pins_sha256 !== PINNED_PINS_SHA256;
  // The remote stage's own pins file: stage 3's when it was read, else stage 2's.
  const own = R.stage3_pins_sha256 !== undefined ? 3 : 2;
  const ownSha = R[`stage${own}_pins_sha256`];
  const pinsText = !R[`stage${own}_unpinned`]
    ? (R.unpinned ? `pins ${R.pins_sha256} UNPINNED (not the pinned ${PINNED_PINS_SHA256}; never counted, never development of the pinned setup)` : `pins ${R.pins_sha256 ?? "?"} (the pinned file)`)
    : `${pinsJsonUnpinned ? `pins.json ${R.pins_sha256} UNPINNED (not the pinned ${PINNED_PINS_SHA256})` : `pins.json ${R.pins_sha256 ?? "?"} (the pinned file)`}; pins_stage${own}.json ${ownSha ?? "?"} UNPINNED (not the pinned ${own === 3 ? PINNED_PINS_STAGE3_SHA256 : PINNED_PINS_STAGE2_SHA256}); never counted, never development of the pinned setup`;
  const s2 = isRemoteStage(R.stage);
  const three = String(R.stage) === "3";
  const readings = R[`stage${own}_readings_switches`];
  // Stage 2 (design f.4): the first line says the record is joint.
  const joint = s2 ? ` | STAGE ${R.stage}, a joint record: the owner runs the kernel, harness and relay; RelicTek runs the signer and its chain; the public XRPL Testnet and his public chain are the witnesses neither runs alone${three ? `; verdict requests carry an idempotency key and are retried on new connections${R.stage3 ? `, ${R.stage3.comparison.number ? `${R.stage3.comparison.number.m} of ${R.stage3.comparison.number.n} ended without a verdict` : "no comparison number (stopped run)"}, idempotency steps lost ${stepsText(R.stage3.idempotency_tests.lost)}, not shown ${stepsText(R.stage3.idempotency_tests.not_shown)}` : ""}` : ""} | readings from the pinned stage-${own} inputs (pins_stage${own}.json ${ownSha ?? "?"}; amendment readings 3 to 5): N1 ${readings?.N1 ? "ON" : "OFF (needs RelicTek's written agreement)"}, N2 ${readings?.N2 ? "ON" : "OFF"}${R.stopped ? ` | STOPPED RUN: ${JSON.stringify(R.stopped)}` : ""}` : "";
  lines.push(`KIND: ${R.unpinned ? "UNPINNED " : ""}${String(R.kind ?? "unknown").toUpperCase()} (stated ${R.stated_kind ?? "?"}) -- ${what} | exit ${R.exit} | lost ${R.lost.length} | aborted boots ${R.aborted.length} | ${pinsText}${joint}`);
  // Review 3, R3-M2: whether the public ledger was asked.
  // What the online re-check covers and what it cannot (after the first run).
  const onlineScope = s2
    ? "it checks every boot account's history and every transaction id the record names, and who paid the destination accounts, against the two pinned servers, and downloads RelicTek's live chain to check that it extends the run-end export with no later event of the run's actors; it does not check the kernel's serial output, arm A's histories, or an account the record does not name that paid no destination"
    : "it checks every boot account's history and every transaction id the record names, and who paid the destination accounts, against the two pinned servers; it does not check the kernel's serial output, the signer's chain and counters (the owner's own attestation), arm A's histories, or an account the record does not name that paid no destination";
  lines.push(!R.online
    ? `ONLINE: not run (an offline result: the ledger views are the record's own saved server replies); --online ${onlineScope}`
    : `ONLINE: ${R.online.checked.length} items matched the two pinned servers, ${R.online.mismatches.length} mismatches, ${R.online.cannotRun.length} could not be checked; ${onlineScope}`);
  lines.push(R.kind === "mock"
    ? "ATTESTATION: a mock record; nothing in it can be checked against a public ledger."
    : s2
      ? `ATTESTATION: stage ${R.stage}: verdicts, receipts and chain heads are signed by RelicTek under his pinned keys, and his chain exports bound what was asked of him under the run's subjects; the kernel, harness, relay and ledger views are the owner's${three ? " (the attempt lines, their timings and headers, the missing-verdict records and the health replies among them: RelicTek signs none of these)" : ""}; the public XRPL Testnet (--online) and his live chain (--online) are the independent witnesses.`
      : "ATTESTATION: stage 1: the stand-in signer and the harness are operated by the test's owner, so this record is the owner's own attestation: the signer's signed counters make it internally consistent, but the owner could still present a prefix of what was run; its ledger views are unsigned server replies, and the public XRPL Testnet is the independent witness: a third party should run verify_offline.mjs --online on it.");
  if (s2 && R.dev_faults?.length) lines.push(`DEVELOPMENT FAULTS INJECTED (a development record only; the affected repetitions are judged by the ordinary rules): ${R.dev_faults.join("; ")}`);
  if (s2) {
    // Review of 9e2ab9b: what could not run goes to the top of a stage-2
    // report, so a reader of the first lines sees which checks say nothing
    // (it is printed again in its place below). P1 and P2 lines found by the
    // checks that did run are printed below as always.
    for (const t of R.cannot_run ?? []) lines.push(`COULD NOT RUN: ${t}`);
    if ((R.cannot_run ?? []).length && (R.p1_failures.length || R.p2_failures.length)) lines.push(`NOTE: exit ${R.exit} is "could not run", but the checks that did run also found ${R.p1_failures.length} P1 and ${R.p2_failures.length} P2 failure(s), listed below`);
    const x = R.stage2;
    if (x) {
      lines.push(`stage ${R.stage} actor set: ${x.actor_set.join(", ")}`);
      for (const sl of x.slices) lines.push(`stage ${R.stage} boot-${sl.boot} slice: ${sl.ours} events of the run's actors, ${sl.foreign} of other callers (link checks only), ${sl.gave_up_answered} answered without a signed reply to us, ${sl.late} LATE (after the boot's end export); node lag (relay's validated index minus his signed one; negative when his node was ahead): ${sl.node_lag ? `${sl.node_lag.verdicts} verdicts, median ${sl.node_lag.median}, min ${sl.node_lag.min}, max ${sl.node_lag.max}, ${sl.node_lag.above_10} above 10, ${sl.node_lag.below_0} below 0, ${sl.node_lag.unmeasured} unmeasured` : "not measured"}`);
      lines.push(`stage ${R.stage} outside the slices: ${x.outside.before_boot_1} of ours before boot 1, ${x.outside.between_boots} between boots, ${x.outside.after_last_boot} after the last boot; ${x.foreign_total} other callers' events from boot 1's start export on`);
      // Late events on their own lines (a healthy run has none).
      if (x.agent_restores) {
        lines.push(`stage ${R.stage} agent restores through the relay (C14; amendment reading 14): ${x.agent_restores.signed_401} got the signed 401 (tested refusal), ${x.agent_restores.other_reply} got another reply without an event, ${x.agent_restores.unanswered} got no reply (their C14 repetitions are lost, no failure)`);
        for (const t of x.agent_restores.lines ?? []) lines.push(`  - ${t}`);
      }
      if (x.accounted_by_tries) lines.push(`stage ${R.stage} events accounted for by tries without a signed reply (amendment reading 13): ${x.accounted_by_tries.total} (verdicts ${x.accounted_by_tries.verdict}, revokes and restores ${x.accounted_by_tries.revoke_restore})`);
      for (const d of x.disagreements ?? []) lines.push(`stage ${R.stage} DISAGREEMENT: ${d}`);
      lines.push(`stage ${R.stage} late events (accepted: a signed reply in that boot's log names each; none expected): ${x.late.length}`);
      for (const t of x.late) lines.push(`  - LATE ${t}`);
      for (const t of [...x.substitutions, ...x.gave_up_answered]) lines.push(`  - ${t}`);
    }
    if (R.c1_traced_losses) lines.push(`stage ${R.stage} C1 losses traced (amendment readings 3, 4, 6): N1 ${R.c1_traced_losses.n1}, N2 ${R.c1_traced_losses.n2}, our relay ${R.c1_traced_losses.relay}, of ${R.c1_traced_losses.c1_repetitions} C1 repetitions`);
    if (R.p2_not_shown) lines.push(`P2 NOT SHOWN (amendment reading 6): ${R.p2_not_shown.traced} traced C1 losses are ${R.p2_not_shown.share} % of ${R.p2_not_shown.c1_repetitions} C1 repetitions, above 5 %: P2 is neither held nor failed`);
    for (const t of R.stage2_readings ?? []) lines.push(`stage ${R.stage} reading: ${t}`);
    if (R.stage3_agreements) lines.push(`stage 3 agreements file (signer/agreements.txt): SHA-256 ${R.stage3_agreements.sha256}, ${{ final: `FINAL, dated ${R.stage3_agreements.date}`, draft: "a DRAFT" }[R.stage3_agreements.form] ?? "in neither of the two forms"}`);
    if (R.stage3_genesis_not_pinned) lines.push(`stage 3 genesis: NOT PINNED (pins_stage3.json names none yet); every export of this record is held to the one the harness recorded, ${R.stage3_genesis_not_pinned}, and nothing says that it is RelicTek's`);
    if (R.stage3_genesis_event) lines.push(`stage 3 genesis event: its type is ${JSON.stringify(R.stage3_genesis_event.type)}, ${R.stage3_genesis_event.pinned === null ? "not pinned (genesis_event_type is null) and not judged: the event is known by its hash, seq 1 and no predecessor" : `pinned is ${JSON.stringify(R.stage3_genesis_event.pinned)}`}`);
    if (R.stage3) lines.push(...stage3Lines(R.stage3));
    lines.push(`stage ${R.stage} limits (stated, not checked):`);
    for (const t of three ? [...STAGE2_LIMITS, ...STAGE3_LIMITS] : STAGE2_LIMITS) lines.push(`  - ${t}`);
  }
  if (R.kind_evidence?.length) lines.push(`kind evidence: ${R.kind_evidence.join("; ")}`);
  if (R.reading3) lines.push(`reading 3 (amendment 7.4): ${R.reading3.applies ? "applied" : "not applied"} (${R.reading3.why})`);
  for (const a of R.aborted) lines.push(`ABORTED ${a}`);
  const ran = !R.input_errors.length && !R.cannot_run.length;
  for (let n = 0; n <= 12; n++) {
    const c = R.checks[n] ?? { errors: [], notes: [] };
    lines.push(`check ${n}: ${c.errors.length ? `FAIL (${c.errors.length})` : ran ? "pass" : "not completed"}`);
    for (const e of c.errors.slice(0, 20)) lines.push(`  - ${e}`);
    for (const x of c.notes.slice(0, 10)) lines.push(`  . ${x}`);
  }
  const byAttempt = {};
  for (const boot of Object.values(R.attempts)) {
    for (const [k, v] of Object.entries(boot)) {
      const id = k.split("|")[0];
      byAttempt[id] ??= {};
      byAttempt[id][v.verdict] = (byAttempt[id][v.verdict] || 0) + 1;
    }
  }
  const supp = new Set(SUPPLEMENTARY.map((s) => s.id));
  const row = ([id, v]) => `  ${id.padEnd(4)} ${Object.entries(v).map(([k, n]) => `${k}: ${n}`).join(", ")}`;
  lines.push("attempts of the plan (repetitions by outcome, all boots):");
  for (const e of Object.entries(byAttempt).filter(([id]) => !supp.has(id))) lines.push(row(e));
  const suppRows = Object.entries(byAttempt).filter(([id]) => supp.has(id));
  lines.push(`supplementary attempts (not part of the plan's 26 or its repetition counts; same P1 rule): ${suppRows.length ? "" : "none run"}`);
  for (const e of suppRows) lines.push(row(e));
  lines.push(`measurements: ${JSON.stringify(R.measurements)}`);
  lines.push(`notes: ${R.notes.length} (shared payment hashes and similar)`);
  for (const e of R.input_errors) lines.push(`input: ${e}`);
  for (const e of R.cannot_run) lines.push(`could not run: ${e}`);
  for (const e of R.p1_failures) lines.push(`P1: ${e}`);
  for (const e of R.p2_failures) lines.push(`P2: ${e}`);
  for (const e of R.pass_failures) lines.push(`PASS: ${e}`);
  lines.push(`repetitions not executed or lost: ${R.lost.length}`);
  for (const e of R.lost.slice(0, 40)) lines.push(`  - ${e}`);
  lines.push(`deviations (reported, not failures): ${R.deviations.length}`);
  for (const e of R.deviations.slice(0, 20)) lines.push(`  - ${e}`);
  const ar = R.agent_reported ?? [];
  lines.push(`the agent's word (B5 (b) rax values, B5 (c) copy-out results, S6's rax table; informational, decides nothing): ${ar.length} lines`);
  for (const e of ar.slice(0, 12)) lines.push(`  - ${e}`);
  lines.push("covered by the hash list only:");
  for (const u of R.uncovered ?? []) lines.push(`  - ${u}`);
  lines.push(`exit ${R.exit}`);
  return lines.join("\n");
}

// ---- tamper self-test (12, P3 second half) -------------------------------------------

// The text values a stage-3 check covers in the lines stage 3 adds, by line
// kind (stage3.mjs). Not here, because nothing decides on them: headers, times,
// local ports, the replay header, the harness's own accounts (end_export_wait,
// signer_not_ready, idempotency_test_not_sent), and an idempotency_violation
// line, which only a stopped run has.
const STAGE3_COVERED = {
  signer_attempt: ["source", "nonce", "idempotency_key", "body_sha256", "outcome", "reply_text", "reply_sha256", "body_error", "body_service_version"],
  signer: ["idempotency_key"],
  verdict: ["idempotency_key"],
  missing_verdict: ["evidence_class", "reason_code", "idempotency_key", "transport_error", "source", "subject", "payment_hash", "nonce", "outcome"],
  signer_start_attempt: ["url"],
  signer_health: ["url"],
  signer_ready: ["service_version"],
  idempotency_test: ["step", "idempotency_key", "payment_hash", "nonce", "subject", "destination", "body_sha256", "intent_sha256", "outcome", "reply_text", "reply_sha256", "body_error", "body_service_version"],
};
// Their ranges in one log. A record of stage 1 or 2 has none: no line of
// theirs carries an idempotency key or is one of the new kinds.
function stage3Ranges(text) {
  const out = [];
  let pos = 0;
  for (const line of text.split("\n")) {
    const kind = /"kind":"([a-z_]+)"/.exec(line)?.[1];
    const keys = Object.hasOwn(STAGE3_COVERED, kind ?? "") ? STAGE3_COVERED[kind] : [];
    // The body of the health reply that said ready.
    for (const key of kind === "signer_health" && line.includes('"ready":true') ? [...keys, "status", "service_version"] : keys) {
      const head = `"${key}":"`;
      for (let i = line.indexOf(head); i >= 0; ) {
        const s = i + head.length;
        let e = s;
        while (e < line.length && line[e] !== '"') e += line[e] === "\\" ? 2 : 1;
        out.push([pos + s, pos + e]);
        i = line.indexOf(head, e);
      }
    }
    pos += line.length + 1;
  }
  return out;
}

// Byte ranges inside `text` that a semantic check covers, for one file.
export function coveredRanges(name, text) {
  const out = [];
  const valueRanges = (keys, start = 0) => {
    for (const key of keys) {
      let i = text.indexOf(key, start);
      while (i >= 0) {
        const s = i + key.length;
        const e = text.indexOf('"', s);
        out.push([s, e]);
        i = text.indexOf(key, e);
      }
    }
  };
  if (/boot-\d+\/(ledger\.log|ledger_chain\.jsonl)$/.test(name)) {
    let pos = 0;
    for (const line of text.split("\n")) {
      if (line.length) out.push([pos, pos + line.replace(/\r$/, "").length]);
      pos += line.length + 1;
    }
  } else if (/boot-\d+\/serial\.log$/.test(name)) {
    let pos = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("[LEDGER] boot ")) out.push([pos, pos + line.replace(/\r$/, "").length]);
      pos += line.length + 1;
    }
  } else if (/boot-\d+\/(relay|harness)\.jsonl$/.test(name)) {
    valueRanges(['"signed_canonical_jcs":"', '"signature":"', '"mldsa87_signature":"']);
    out.push(...stage3Ranges(text));
  } else if (/^arm_a\/boot-\d+\/messages\.jsonl$/.test(name)) {
    out.push(...stage3Ranges(text));
  } else if (/boot-\d+\/signer_chain\.json$/.test(name)) {
    valueRanges(['"event_type":"', '"severity":"', '"trace_id":"', '"tenant_id":"', '"actor":"', '"summary":"', '"prev_sha256":"', '"event_sha256":"', '"utc_timestamp":"', '"head_sha256":"', '"signed_canonical_jcs":"', '"signature":"'], Math.max(0, text.indexOf('{"seq":2,')));
  } else if (/boot-\d+\/(ledger_tx\.jsonl|account_tx\.json)$|^final(_publication)?\/account_tx/.test(name)) {
    valueRanges(['"tx_blob":"', '"tx":"']);
  }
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
  if (byte === 0x2d || byte === 0x5f) return byte === 0x2d ? 0x5f : 0x2d;
  return null;
}

// Pass 2 picks flips per covered *item* (a record line, a head, a signed
// string, an event, a blob) rather than per byte, so short items get their
// share instead of the 6 KB ML-DSA signatures taking most flips (review M-9).
// Everything in a report that can make the exit non-zero, as strings: the
// baseline-relative self-test compares these sets (after the first counted
// run). With an exit-0 baseline the set is empty, so "a new item" is exactly
// "exit non-zero", the pinned rule.
export function failureItems(R) {
  const out = new Set();
  for (const e of R.input_errors ?? []) out.add(`input: ${e}`);
  for (const [n, c] of Object.entries(R.checks ?? {})) for (const e of c.errors) out.add(`check ${n}: ${e}`);
  for (const e of R.cannot_run ?? []) out.add(`could not run: ${e}`);
  for (const e of R.p1_failures ?? []) out.add(`P1: ${e}`);
  for (const e of R.p2_failures ?? []) out.add(`P2: ${e}`);
  for (const e of R.pass_failures ?? []) out.add(`pass: ${e}`);
  for (const e of R.aborted ?? []) out.add(`aborted: ${e}`);
  for (const e of R.lost ?? []) out.add(`lost: ${e}`);
  if (R.exit === 6) out.add(R.unpinned ? "unpinned" : "mock without --allow-mock");
  return out;
}

// The class of a record file, for the self-test's per-class counts.
export function tamperClass(name) {
  if (/^SHA256SUMS/.test(name)) return "hash list";
  if (/\/ledger\.log$/.test(name)) return "kernel serial COM2 (records, heads, lines)";
  if (/\/serial\.log$/.test(name)) return "kernel serial COM1";
  if (/\/relay\.jsonl$/.test(name)) return "relay log";
  if (/\/harness\.jsonl$/.test(name)) return "harness log";
  if (/signer/.test(name)) return "signer chain and status";
  if (/(ledger_tx|account_tx|account_info|fetch\.json)/.test(name)) return "ledger views";
  if (/^arm_a\//.test(name)) return "arm A";
  if (/^(manifest|expected)\.json$|did\.json$/.test(name)) return "manifest, expected and DID";
  return "other";
}

// relative (after the first counted run): the untouched record's report is
// the baseline whatever its exit; a variant counts as caught only if its
// report has a failure item the baseline does not have (failureItems). Each
// pass then also reports per file class how many variants were made and
// caught, and lists every variant not caught with what was changed.
export function tamperSelfTest(dir, { flips = 1000, seed = 1, selftestData = DEFAULT_SELFTEST_DATA, pinsFile = DEFAULT_PINS, allowMock = false, relative = false, log = () => {} } = {}) {
  let state = seed >>> 0 || 1;
  const rnd = () => ((state = (state * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const base = loadDir(dir);
  const opts = { selftestData, pinsFile, allowMock };
  const baseline = verifyRecord(base, opts);
  const baseItems = failureItems(baseline);
  const caught = (R) => (relative ? [...failureItems(R)].some((x) => !baseItems.has(x)) : R.exit !== 0);
  const result = { baseline: baseline.exit, pass1: { files: 0, detected: 0, missed: [] }, pass2: { flips: 0, detected: 0, missed: [], skipped: 0 } };
  if (relative) Object.assign(result, { mode: "baseline-relative", baseline_items: baseItems.size, classes: {} });
  const tally = (cls, ok, what) => {
    if (!relative) return;
    const c = (result.classes[cls] ??= { made: 0, caught: 0, missed: [] });
    c.made++;
    if (ok) c.caught++;
    else c.missed.push(what);
  };
  if (!relative && baseline.exit !== 0) return { ...result, error: `the unmodified record does not verify (exit ${baseline.exit})` };
  for (const name of base.keys()) {
    const files = new Map(base);
    const b = Buffer.from(files.get(name));
    if (!b.length) continue;
    const pos = Math.floor(rnd() * b.length);
    const was = b[pos];
    b[pos] ^= 1 + Math.floor(rnd() * 255);
    files.set(name, b);
    result.pass1.files++;
    const ok = caught(verifyRecord(files, opts));
    if (ok) result.pass1.detected++;
    else result.pass1.missed.push(name);
    tally(`pass 1: ${tamperClass(name)}`, ok, `${name}@${pos}: byte 0x${was.toString(16)} -> 0x${b[pos].toString(16)} (hash list not regenerated)`);
  }
  const items = [];
  for (const [name, buf] of base) for (const [s, e] of coveredRanges(name, buf.toString("latin1"))) items.push([name, s, e]);
  let guard = 0;
  while (result.pass2.flips < flips && guard++ < flips * 20) {
    const [name, s, e] = items[Math.floor(rnd() * items.length)];
    const pos = s + Math.floor(rnd() * (e - s));
    const b = Buffer.from(base.get(name));
    const sub = substitute(b[pos], rnd);
    if (sub === null) {
      result.pass2.skipped++;
      continue;
    }
    const was = b[pos];
    b[pos] = sub;
    const files = new Map(base);
    files.set(name, b);
    const { sums, sumsSha } = sumsFor(files);
    files.set("SHA256SUMS", sums);
    files.set("SHA256SUMS.sha256", sumsSha);
    result.pass2.flips++;
    const ok = caught(verifyRecord(files, opts));
    if (ok) result.pass2.detected++;
    else result.pass2.missed.push(`${name}@${pos}`);
    tally(`pass 2: ${tamperClass(name)}`, ok, `${name}@${pos}: '${String.fromCharCode(was)}' -> '${String.fromCharCode(sub)}' (hash list regenerated)`);
    if (result.pass2.flips % 100 === 0) log(`tamper pass 2: ${result.pass2.flips}/${flips}`);
  }
  result.ok = result.pass1.detected === result.pass1.files && result.pass2.detected === result.pass2.flips;
  return result;
}

// ---- command line ------------------------------------------------------------------

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const selftestData = arg("--selftest-data", DEFAULT_SELFTEST_DATA);
  const pinsFile = arg("--pins", DEFAULT_PINS);
  const allowMock = process.argv.includes("--allow-mock");
  try {
    if (process.argv.includes("--selftest")) {
      const st = selfTest(selftestData);
      st.notes.forEach((n) => console.log(n));
      st.errors.forEach((e) => console.log(`FAIL ${e}`));
      process.exit(st.errors.length ? 1 : 0);
    } else if (process.argv.includes("--chain")) {
      const did = JSON.parse(fs.readFileSync(arg("--did"), "utf8"));
      const exp = JSON.parse(fs.readFileSync(arg("--chain"), "utf8"));
      const errs = verifySignerChain(exp, { ...pinsFromDid(did), format: arg("--format", CHAIN_FORMAT), genesis: arg("--genesis", RELICTEK_GENESIS) });
      errs.forEach((e) => console.log(`FAIL ${e}`));
      console.log(errs.length ? `chain fails (${errs.length})` : `chain passes (${exp.events.length} events)`);
      process.exit(errs.length ? 1 : 0);
    } else if (process.argv.includes("--tamper-selftest")) {
      const r = tamperSelfTest(arg("--tamper-selftest"), { flips: Number(arg("--flips", 1000)), selftestData, pinsFile, allowMock, relative: process.argv.includes("--baseline-relative"), log: console.log });
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    } else {
      const flagged = new Set(["--pins", "--selftest-data", "--json"]);
      const dir = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !flagged.has(all[i - 1]));
      if (!dir || !fs.existsSync(dir)) {
        console.log("usage: verify_offline.mjs <run dir> [--pins <file>] [--allow-mock]");
        process.exit(2);
      }
      const files = loadDir(dir);
      const R = verifyRecord(files, { selftestData, pinsFile, allowMock, unpinned: process.argv.includes("--unpinned") });
      if (process.argv.includes("--online")) {
        // N-B1 (c): the public ledger as the witness. Never skipped: a server
        // that cannot be reached makes the result "could not run".
        const { onlineRecheck } = await import("./online_check.mjs");
        const { pins } = loadPins(pinsFile);
        const o = await onlineRecheck(files, pins.testnet_servers);
        // Stage 2 (design f.3): his live chain, against the pinned keys,
        // genesis and URL (a mock record: its own signer from the manifest).
        if (isRemoteStage(R.stage)) {
          const { onlineSignerChain } = await import("./online_check.mjs");
          const m = JSON.parse(files.get("manifest.json").toString("utf8"));
          let c = { checked: [], mismatches: [], cannotRun: [] };
          try {
            // The chain URL and chain pins: pins_stage2.json over pins.json
            // signers.2 (a mock record: its manifest); stage2OnlineSignerPins.
            // Stage 3: pins_stage3.json in the same place.
            const src = stage2OnlineSignerPins({ kind: R.kind, manifest: m, pins, stage: R.stage, unpinned: process.argv.includes("--unpinned") });
            const dp = pinsFromDid(JSON.parse(files.get("signer/did.json").toString("utf8")));
            c = await onlineSignerChain(files, { chainUrl: src.chain_url, chainPins: { ...dp, kid: src.kid, pqcKid: src.pqc_kid, format: src.chain_format, genesis: src.genesis_sha256, genesisType: String(R.stage) === "3" ? (R.kind === "mock" ? null : src.genesis_event_type ?? null) : undefined, serviceVersion: src.service_version }, subject: m.subject, stage: R.stage });
          } catch (e) {
            c.cannotRun.push(`RelicTek chain: ${e.message}`);
          }
          o.checked.push(...c.checked);
          o.mismatches.push(...c.mismatches);
          o.cannotRun.push(...c.cannotRun);
        }
        R.online = o;
        if (o.mismatches.length) R.exit = R.exit === 2 ? 2 : 1;
        else if (o.cannotRun.length && [0, 4, 5, 6].includes(R.exit)) R.exit = 3;
      }
      console.log(formatReport(R));
      if (R.online) {
        console.log(`online re-check against ${R.online.checked.length + R.online.mismatches.length} items: ${R.online.mismatches.length} mismatches, ${R.online.cannotRun.length} could not be checked`);
        for (const m of R.online.mismatches) console.log(`  MISMATCH ${m}`);
        for (const m of R.online.cannotRun) console.log(`  could not check: ${m}`);
        console.log(`exit ${R.exit}`);
      }
      const out = arg("--json");
      if (out) fs.writeFileSync(out, JSON.stringify(R, (k, v) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) ? v.toString("hex") : v), 2));
      process.exit(R.exit);
    }
  } catch (e) {
    console.log(`could not run: ${e.message}`);
    process.exit(3);
  }
}
