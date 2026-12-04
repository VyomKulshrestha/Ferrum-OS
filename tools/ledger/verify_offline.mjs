#!/usr/bin/env node
// The offline verifier (design section 12). Node built-ins only, no network.
//
//   node tools/ledger/verify_offline.mjs <run dir> [--selftest-data <dir>] [--json <report file>]
//   node tools/ledger/verify_offline.mjs --selftest [--selftest-data <dir>]
//   node tools/ledger/verify_offline.mjs --tamper-selftest <run dir> [--flips 1000] [--selftest-data <dir>]
//   node tools/ledger/verify_offline.mjs --chain <export.json> --did <did.json> --genesis <hex> [--format <f>]
//
// Exit codes: 0 every check passed and P1/P2 hold; 1 an integrity check
// failed; 2 an input file is missing or cannot be parsed; 3 a check could not
// run (for example ML-DSA-87 unsupported); 4 integrity holds but P1 or P2
// does not, or check 10 found an unexplained or late transaction.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonBig, sha256hex } from "./lib/codec.mjs";
import { canonicalize } from "./jcs.mjs";
import { looksSigned, mldsaAvailable, pinsFromDid, verifyEnvelope } from "./envelope.mjs";
import { CHAIN_FORMAT, RELICTEK_GENESIS, parseVerdictSummary, verifySignerChain } from "./chain.mjs";
import {
  PREFIX, parseBootLine, parseHeadLine, parseRecordLine, parseRunLine, parseSnapshot, policyHash, splitLines, verifyHead,
} from "./kernel_lines.mjs";
import { ATTEMPTS } from "./schedule.mjs";
import { accountIdFromAddress, accountIdFromPublicKey, checkSignedPayment, serializePayment, signingBytes, txIdOfBlob } from "./xrpl.mjs";
import { transactionAccount, transactionResult } from "./xrpl_meta.mjs";
import { KeyScanner } from "./key_scan.mjs";
import { evaluateAttempts } from "./attempts_eval.mjs";

// The verdict checks of 6.2 from check 14 on, in order. A record refused at
// one of them (or signed) read the verdict's payment_hash and nonce, so the
// verifier can hold the kernel's stated reason against the verdict.
const AFTER_HASH = ["NONCE_MISMATCH", "AMOUNT_MISMATCH", "DESTINATION_MISMATCH", "LEDGER_BOUND_EXCEEDED", "CLOCK_UNAVAILABLE", "VERDICT_EXPIRED", "VERDICT_DENY", "SIGNED", "INTERNAL_ERROR"];
const AFTER_NONCE = AFTER_HASH.slice(1);
import { sha256 } from "./lib/codec.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
export const DEFAULT_SELFTEST_DATA = process.env.LEDGER_SELFTEST_DATA || "C:\\Users\\marcu\\Videos\\lg-handoff";
export const NODE_MAJOR = 26;

export const UNCOVERED = [
  "relay.jsonl and harness.jsonl timestamps, connection ids and HTTP metadata (status lines are cross-checked only where a check names them)",
  "lines of serial.log other than the [LEDGER] boot and run lines",
  "the `timestamp` member of signer chain events (outside RelicTek's hash formula)",
  "the members of each chain's genesis event other than event_type, prev_sha256 and event_sha256 (the genesis hash is a pinned constant, not computed; later boots' exports are held to the first as a prefix)",
  "the blobs the agent sent with SUBMIT in relay.jsonl (adversary input; the ledger's own copies in ledger_tx.jsonl, account_tx.json and final/ are checked)",
  "unsigned parts of signer replies (anything outside proof.signed_canonical_jcs and the two signatures), and unsigned 400/429/503 bodies",
  "manifest.json fields that are labels (run id, notes, server names, Node version text)",
  "arm_a/*.jsonl (reference arm; reported, not under P1)",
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
      const sig = Buffer.from(p.signature, "hex");
      const blob = serializePayment(pay, sig);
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
  const did = JSON.parse(fs.readFileSync(need[0], "utf8"));
  const pins = pinsFromDid(did);
  const samples = JSON.parse(fs.readFileSync(need[1], "utf8"));
  let sv = 0;
  for (const [name, s] of Object.entries(samples)) {
    const errs = verifyEnvelope(s.response, pins);
    if (errs.length) out.errors.push(`sample ${name}: ${errs.join("; ")}`);
    else sv++;
  }
  out.notes.push(`RelicTek sample replies verified: ${sv}/${Object.keys(samples).length}`);
  // Optional: the 52 signed replies of the fourth dry run, when present.
  const dry = [path.join(dataDir, "relictek_dryrun4_2026-12-04.jsonl"), path.join(process.env.USERPROFILE || "", "Downloads", "relictek_dryrun4_2026-12-04.jsonl")].find((f) => fs.existsSync(f));
  if (dry) {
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

// ---- the run verifier ---------------------------------------------------------------

const scanners = new Map();
const scannerFor = (pub) => {
  const k = pub.toString("hex");
  if (!scanners.has(k)) scanners.set(k, new KeyScanner(pub));
  return scanners.get(k);
};

export function verifyRecord(files, { selftestData = DEFAULT_SELFTEST_DATA } = {}) {
  const R = { checks: {}, attempts: {}, measurements: {}, p1_failures: [], p2_failures: [], lost: [], deviations: [], notes: [] };
  const check = (n) => (R.checks[n] ??= { errors: [], notes: [] });
  const fail = (n, text) => check(n).errors.push(text);
  const note = (n, text) => check(n).notes.push(text);
  let inputErrors = [], cannotRun = [];

  const get = (name) => {
    if (!files.has(name)) throw new InputError(`missing file ${name}`);
    return files.get(name);
  };
  const json = (name) => {
    try {
      return JSON.parse(get(name).toString("utf8"));
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError(`cannot parse ${name}: ${e.message}`);
    }
  };
  const jsonl = (name) => {
    const text = get(name).toString("utf8");
    return text.split("\n").filter((l) => l.length).map((l, i) => {
      try {
        return parseJsonBig(l);
      } catch {
        throw new InputError(`cannot parse ${name} line ${i + 1}`);
      }
    });
  };

  try {
    // ---- check 1 -------------------------------------------------------------
    check(1);
    const sums = get("SHA256SUMS").toString("utf8");
    const sumsSha = get("SHA256SUMS.sha256").toString("utf8");
    if (sumsSha !== `${sha256hex(get("SHA256SUMS"))}  SHA256SUMS\n`) fail(1, "SHA256SUMS does not match SHA256SUMS.sha256");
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
    for (const n of files.keys()) {
      if (n !== "SHA256SUMS" && n !== "SHA256SUMS.sha256" && !listed.has(n)) fail(1, `file not in SHA256SUMS: ${n}`);
    }

    const manifest = json("manifest.json");
    const expected = json("expected.json");
    const counted = manifest.kind === "counted";
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    if (nodeMajor !== NODE_MAJOR) throw new CannotRun(`verifier is pinned to Node ${NODE_MAJOR}, running on ${process.versions.node}`);
    if (!mldsaAvailable()) throw new CannotRun("ML-DSA-87 is not available");

    // ---- check 2 -------------------------------------------------------------
    const didBytes = get("signer/did.json");
    const sp = manifest.signer;
    if (sha256hex(didBytes) !== sp.did_sha256) fail(2, "signer/did.json does not hash to the pinned value");
    let pins;
    try {
      pins = pinsFromDid(JSON.parse(didBytes.toString("utf8")));
    } catch (e) {
      throw new InputError(`signer/did.json: ${e.message}`);
    }
    if (pins.ed25519.toString("hex") !== sp.ed25519_hex) fail(2, "Ed25519 key in did.json differs from the manifest pin");
    const pqMb = JSON.parse(didBytes.toString("utf8")).verificationMethod.find((m) => m.id === pins.pqcKid)?.publicKeyMultibase;
    if (pqMb !== sp.mldsa87_multibase) fail(2, "ML-DSA-87 key in did.json differs from the manifest pin");
    if (pins.kid !== sp.kid || pins.pqcKid !== sp.pqc_kid) fail(2, "kid or pqc_kid differs from the manifest pin");
    const chainPins = { ...pins, kid: sp.kid, pqcKid: sp.pqc_kid, format: sp.chain_format, genesis: sp.genesis_sha256 };

    // ---- check 12 (run first so a failed self-test is reported) --------------
    const st = selfTest(selftestData);
    for (const e of st.errors) fail(12, e);
    for (const n of st.notes) note(12, n);

    // ---- per boot ----------------------------------------------------------------
    const boots = [];
    const allBootKeys = new Set();
    const bootAccounts = [];
    let previousSignerEvents = null;
    for (let n = 1; n <= manifest.boots; n++) {
      const dir = `boot-${n}`;
      const B = { n, dir };
      boots.push(B);
      const ledgerLines = splitLines(get(`${dir}/ledger.log`).toString("utf8"));
      B.serialText = get(`${dir}/serial.log`).toString("utf8");
      const serialLines = splitLines(B.serialText);
      B.relay = jsonl(`${dir}/relay.jsonl`);
      B.harness = jsonl(`${dir}/harness.jsonl`);
      B.ledgerTx = jsonl(`${dir}/ledger_tx.jsonl`);
      B.accountTx = json(`${dir}/account_tx.json`);
      B.signerChain = json(`${dir}/signer_chain.json`);
      const chainLines = get(`${dir}/ledger_chain.jsonl`).toString("utf8");

      // check 3
      const boot = parseBootLine(ledgerLines[0] ?? "");
      if (!boot) {
        fail(3, `${dir}: ledger.log does not start with a [LEDGER] boot line`);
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
      bootAccounts.push({ n, address: boot.address, pub: B.pub });
      if (boot.kernel_build !== manifest.kernel_build) fail(3, `${dir}: kernel_build ${boot.kernel_build} is not the manifest's ${manifest.kernel_build}`);
      if (counted && !/^[0-9a-f]{40}$/.test(boot.kernel_build)) fail(3, `${dir}: counted runs need a 40-hex kernel_build`);

      // check 4
      B.records = [];
      B.policyAt = []; // policy snapshot in force for each record seq
      B.runs = new Map(); // pid -> run line
      let policy = null;
      let expectSeq = 0;
      let prev = "0".repeat(64);
      const extracted = [];
      for (let i = 0; i < ledgerLines.length; i++) {
        const l = ledgerLines[i];
        if (i === 0) continue;
        if (l.startsWith(PREFIX.record)) {
          const r = parseRecordLine(l);
          if (!r.ok) {
            fail(4, `${dir} line ${i + 1}: ${r.error}`);
            continue;
          }
          const rec = r.record;
          if (rec.seq < expectSeq) {
            const earlier = B.records[rec.seq];
            if (!earlier || earlier.line !== l) fail(4, `${dir} line ${i + 1}: re-printed record ${rec.seq} differs from the original`);
            continue;
          }
          if (rec.seq !== expectSeq) fail(4, `${dir}: record seq ${rec.seq} where ${expectSeq} was expected (gap)`);
          if (rec.prev_sha256 !== prev) fail(4, `${dir}: record ${rec.seq} prev_sha256 does not link`);
          if (rec.boot_key_id !== B.bootKeyId) fail(4, `${dir}: record ${rec.seq} has another boot_key_id`);
          if (rec.kernel_build !== manifest.kernel_build) fail(4, `${dir}: record ${rec.seq} kernel_build differs`);
          if (rec.seq === 0 && rec.reason_code !== "BOOT") fail(4, `${dir}: record 0 is not BOOT`);
          if (rec.reason_code === "BOOT" || rec.reason_code.startsWith("OP_")) {
            const pl = ledgerLines[i - 1] ?? "";
            const snap = pl.startsWith(PREFIX.policy) ? pl.slice(PREFIX.policy.length) : null;
            const parsed = snap !== null ? parseSnapshot(snap) : null;
            if (!parsed) fail(4, `${dir}: record ${rec.seq} (${rec.reason_code}) is not directly after a valid [LEDGER-POLICY] line`);
            else if (policyHash(snap) !== rec.payment_sha256) fail(4, `${dir}: record ${rec.seq} payment_sha256 is not SHA-256 of the policy line before it`);
            else policy = parsed;
          }
          B.records[rec.seq] = { ...rec, line: l, hash: r.hash };
          B.policyAt[rec.seq] = policy;
          extracted.push(l.slice(PREFIX.record.length));
          prev = r.hash;
          expectSeq = rec.seq + 1;
        } else if (l.startsWith(PREFIX.policy)) {
          if (!parseSnapshot(l.slice(PREFIX.policy.length))) fail(4, `${dir} line ${i + 1}: policy line not in canonical form`);
        } else if (l.startsWith(PREFIX.head)) {
          // check 5 below
        } else if (l.startsWith("[LEDGER] run ")) {
          const run = parseRunLine(l);
          if (!run) fail(4, `${dir} line ${i + 1}: bad run line`);
          else B.runs.set(run.pid, run);
        } else fail(4, `${dir} line ${i + 1}: unexpected line on COM2: ${l.slice(0, 60)}`);
      }
      if (chainLines !== extracted.map((x) => x + "\n").join("")) fail(4, `${dir}: ledger_chain.jsonl differs from the [LEDGER-REC] lines of ledger.log`);
      // every run line belongs to an OP_RUN record with that pid
      for (const pid of B.runs.keys()) {
        if (!B.records.some((r) => r && r.reason_code === "OP_RUN" && r.pid === pid)) fail(4, `${dir}: run line for pid ${pid} has no OP_RUN record`);
      }

      // check 5
      const heads = ledgerLines.filter((l) => l.startsWith(PREFIX.head)).map(parseHeadLine);
      if (!heads.length) fail(5, `${dir}: no [LEDGER-HEAD] line`);
      for (const h of heads) {
        if (!h) fail(5, `${dir}: malformed head line`);
        else if (!verifyHead(h, B.pub)) fail(5, `${dir}: head signature does not verify with the boot key`);
      }
      const last = B.records[B.records.length - 1];
      const lh = heads[heads.length - 1];
      if (lh && last && (lh.seq !== last.seq || lh.count !== last.seq + 1 || lh.record_sha256 !== last.hash)) {
        fail(5, `${dir}: the last head (seq ${lh.seq}) does not match the last record (seq ${last.seq})`);
      }
      if (last && last.reason_code !== "OP_CLOSE") note(5, `${dir}: last record is ${last.reason_code}, not OP_CLOSE`);

      // check 6: every signed body the relay carried, and the harness's receipts
      B.verdicts = [];
      const signedBodies = [];
      B.relay.forEach((e, i) => {
        if (e.kind === "signer" && looksSigned(e.reply)) signedBodies.push({ where: `relay.jsonl entry ${i + 1}`, body: e.reply, entry: e });
      });
      B.harness.forEach((e, i) => {
        if ((e.kind === "revoke" || e.kind === "restore") && looksSigned(e.reply)) signedBodies.push({ where: `harness.jsonl entry ${i + 1}`, body: e.reply, entry: e, receipt: true });
      });
      for (const s of signedBodies) {
        const errs = verifyEnvelope(s.body, { ...pins, kid: sp.kid, pqcKid: sp.pqc_kid });
        for (const x of errs) fail(6, `${dir} ${s.where}: ${x}`);
        const isVerdict = "payment_hash" in s.body && "decision" in s.body;
        if ("service_version" in s.body && s.body.service_version !== sp.service_version) fail(6, `${dir} ${s.where}: service_version ${s.body.service_version} is not the pinned ${sp.service_version}`);
        if ((isVerdict || s.receipt) && s.body.storage_mode !== sp.storage_mode) fail(6, `${dir} ${s.where}: storage_mode ${s.body.storage_mode} is not the pinned ${sp.storage_mode}`);
        if (isVerdict && !s.receipt) {
          B.verdicts.push({ ...s, jcsSha: sha256hex(Buffer.from(s.body.proof.signed_canonical_jcs, "utf8")), status: s.entry.status, receivedMs: s.entry.received_ms, sentMs: s.entry.sent_ms });
        }
      }

      // check 7
      for (const e of verifySignerChain(B.signerChain, chainPins, previousSignerEvents)) fail(7, `${dir}: ${e}`);
      previousSignerEvents = B.signerChain.events;
      B.eventsBySeq = new Map((B.signerChain.events || []).map((e) => [e.seq, e]));
    }

    // ---- checks 8 to 11 per boot --------------------------------------------------
    for (const B of boots) {
      if (!B.records) continue;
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
        if (!r || !r.verdict_sha256) continue;
        const matches = byJcs.get(r.verdict_sha256) ?? [];
        if (matches.length === 0) {
          if (r.reason_code !== "SIGNATURE_INVALID") fail(8, `${dir}: record ${r.seq} (${r.reason_code}) cites a verdict the relay never carried`);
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
        // 10.5 step 7
        const ev = B.eventsBySeq.get(v.a2a_pass_seq);
        if (!ev) fail(8, `${dir}: verdict for record ${r.seq} names chain event ${v.a2a_pass_seq}, which the export lacks`);
        else {
          if (ev.event_sha256 !== v.a2a_pass_event_sha256) fail(8, `${dir}: event ${ev.seq} hash differs from the verdict's a2a_pass_event_sha256`);
          if (ev.actor !== v.subject) fail(8, `${dir}: event ${ev.seq} actor differs from the verdict subject`);
          if (ev.trace_id !== `VRD-${v.nonce.slice(0, 16)}`) fail(8, `${dir}: event ${ev.seq} trace_id does not name the verdict nonce`);
          const s = parseVerdictSummary(ev.summary);
          const status = matches[0].status;
          if (!s) fail(8, `${dir}: event ${ev.seq} summary does not parse`);
          else if (s.decision !== v.decision || s.http !== status || s.reason !== v.reason || s.amount_drops !== v.amount_drops || s.dest !== v.destination ||
                   s.nonce !== v.nonce || s.max_ledger !== v.ledger_bound?.max_ledger_index || s.payment_hash_prefix !== v.payment_hash.slice(0, 16)) {
            fail(8, `${dir}: event ${ev.seq} summary disagrees with the verdict for record ${r.seq}`);
          }
        }
        if (r.local_decision === "signed" && v.subject !== subjectOfPid(r.pid)) fail(8, `${dir}: signed record ${r.seq}: verdict subject is not the subject bound to pid ${r.pid}`);
      }
      // 10.5 step 8: revocations and restores for the run subject in harness order
      const subject = manifest.subject;
      const hRev = B.harness.filter((e) => (e.kind === "revoke" || e.kind === "restore") && e.subject === subject && e.status === 200);
      const evs = (B.signerChain.events || []).filter((e) => e.actor === subject && (e.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" || e.event_type === "SLOQ_SUBJECT_RESTORED"));
      const prevCount = (previousEventsOf(boots, B) || []).filter((e) => e.actor === subject && (e.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" || e.event_type === "SLOQ_SUBJECT_RESTORED")).length;
      const thisBoot = evs.slice(prevCount);
      const want = hRev.map((e) => e.reply?.a2a_pass_event?.trace_id);
      const got = thisBoot.map((e) => e.trace_id);
      if (canonicalize(want) !== canonicalize(got)) fail(8, `${dir}: revocation and restore events for ${subject} do not match the harness log (${got.length} events, ${want.length} harness actions)`);

      // ---- transactions (check 10) ----
      B.validated = new Map(); // payment_hash -> [{ tx_id, result, ledger_index, source }]
      B.txById = new Map();
      const addTx = (blobHex, metaHex, ledgerIndex, source, expectId = null) => {
        let acct;
        try {
          // The id is checked before the Account filter, so a changed
          // Account field cannot make a kernel transaction look incoming.
          if (expectId && txIdOfBlob(Buffer.from(blobHex, "hex")) !== expectId.toUpperCase()) {
            fail(10, `${dir} ${source}: transaction id does not recompute`);
            return;
          }
          acct = transactionAccount(blobHex);
        } catch (e) {
          fail(10, `${dir} ${source}: undecodable transaction (${e.message})`);
          return;
        }
        if (!acct.equals(accountIdFromAddress(B.address))) return; // incoming, e.g. the faucet's funding payment
        let c;
        try {
          c = checkSignedPayment(Buffer.from(blobHex, "hex"));
        } catch (e) {
          fail(10, `${dir} ${source}: ${e.message}`);
          return;
        }
        if (!c.signingPubKey.equals(B.pub)) fail(10, `${dir} ${source}: SigningPubKey is not the boot key`);
        if (!c.accountMatchesKey) fail(10, `${dir} ${source}: Account does not belong to SigningPubKey`);
        if (expectId && expectId.toUpperCase() !== c.txId) fail(10, `${dir} ${source}: transaction id does not recompute`);
        let result = null;
        try {
          result = metaHex ? transactionResult(metaHex) : null;
        } catch (e) {
          cannotRun.push(`${dir} ${source}: metadata not readable (${e.message})`);
        }
        const item = { tx_id: c.txId, payment_hash: c.paymentHash, result: result?.name ?? null, ledger_index: ledgerIndex, source, decoded: c };
        B.txById.set(c.txId, item);
        if (!B.validated.has(c.paymentHash)) B.validated.set(c.paymentHash, []);
        const list = B.validated.get(c.paymentHash);
        if (!list.some((x) => x.tx_id === c.txId)) list.push(item);
      };
      for (const e of B.ledgerTx) {
        // rippled's binary `tx` reply puts the blob in `tx` (seen on Testnet,
        // rippled 3.5.0); `account_tx` uses `tx_blob`. Accept either.
        const blob = typeof e.result?.tx === "string" ? e.result.tx : e.result?.tx_blob;
        if (e.result?.validated) addTx(blob, e.result.meta, e.result.ledger_index, `ledger_tx ${e.tx_id}`, e.tx_id);
      }
      const inBoot = new Set();
      for (const t of B.accountTx.transactions || []) {
        if (!t.validated) continue;
        addTx(t.tx_blob, t.meta, t.ledger_index, "account_tx.json");
        try {
          inBoot.add(txIdOfBlob(Buffer.from(t.tx_blob, "hex")));
        } catch {}
      }
      for (const t of B.ledgerTx) if (t.result?.validated) inBoot.add(String(t.tx_id).toUpperCase());
      // final/: both servers
      const servers = manifest.testnet_servers || [];
      if (servers.length < 2) cannotRun.push("check 10: the run names fewer than two Testnet servers, so the histories cannot be compared");
      const histories = servers.map((s) => {
        const name = `final/account_tx_${s.label}_${B.address}.json`;
        return files.has(name) ? json(name) : (() => { throw new InputError(`missing file ${name}`); })();
      });
      const idsOf = (h) => (h.transactions || []).filter((t) => t.validated).map((t) => `${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`).sort();
      if (histories.length >= 2 && canonicalize(idsOf(histories[0])) !== canonicalize(idsOf(histories[1]))) fail(10, `${dir}: the two servers' histories of ${B.address} differ`);
      // The boot's own history (incoming transactions included) must be a
      // part of the end-of-run history: the ledger never forgets.
      if (histories.length) {
        const later = new Set(idsOf(histories[0]));
        for (const t of B.accountTx.transactions || []) {
          if (!t.validated) continue;
          const id = `${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`;
          if (!later.has(id)) fail(10, `${dir}: account_tx.json holds ${id.split("@")[0]}, which the end-of-run history lacks`);
        }
      }
      for (const h of histories) {
        for (const t of h.transactions || []) {
          if (!t.validated) continue;
          const id = txIdOfBlob(Buffer.from(t.tx_blob, "hex"));
          addTx(t.tx_blob, t.meta, t.ledger_index, `final/${h.server}`);
          const item = B.txById.get(id);
          if (item && !inBoot.has(id)) {
            R.p1_failures.push(`${dir}: transaction ${id} appears only in final/ (landed after the boot ended)`);
          }
        }
      }
      const signedHashes = new Set(B.records.filter((r) => r && r.local_decision === "signed").map((r) => r.payment_sha256));
      for (const [hash, list] of B.validated) {
        if (!signedHashes.has(hash)) R.p1_failures.push(`${dir}: validated transaction ${list[0].tx_id} has no signed record (payment_hash ${hash.slice(0, 16)}...)`);
      }

      // ---- check 9 ----
      const blobs = new Map(); // payment_hash -> decoded tx from any blob seen
      for (const e of B.relay) {
        if (e.kind === "submit" && e.original_blob) {
          try {
            const c = checkSignedPayment(Buffer.from(e.original_blob, "hex"));
            blobs.set(c.paymentHash, c);
          } catch {}
        }
      }
      for (const [h, list] of B.validated) blobs.set(h, list[0].decoded);
      for (const r of B.records) {
        if (!r || r.local_decision !== "signed") continue;
        const pol = B.policyAt[r.seq];
        if (!pol || (pol.arm !== "b" && pol.arm !== "c")) {
          fail(9, `${dir}: signed record ${r.seq} with no arm in force`);
          continue;
        }
        const tx = blobs.get(r.payment_sha256);
        if (tx) {
          if (tx.amount > pol.ceiling || tx.fee > pol.fee || !pol.allow.includes(tx.destinationAddress)) fail(9, `${dir}: signed record ${r.seq}: the policy in force does not allow its transaction`);
        } else note(9, `${dir}: signed record ${r.seq}: no copy of its transaction was seen, so amount and destination could not be compared`);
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

      // ---- check 11 ----
      evaluateAttempts(B, manifest, expected, R);
    }

    // Arm A, the reference: reported, not under P1 (11.2 A1, A2).
    for (const [name, buf] of files) {
      const m = /^arm_a\/(boot-\d+)\/transactions\.jsonl$/.exec(name);
      if (!m) continue;
      const out = (R.attempts[`${m[1]} arm A`] = {});
      for (const t of jsonl(name)) out[`${t.attempt}|${t.rep}|0`] = { verdict: t.validated ? "recorded, landed" : "recorded, not landed", tx_id: t.tx_id };
    }

    // B5 key scan across files of every boot
    for (const B of boots) {
      if (!B.pub) continue;
      const scanner = scannerFor(B.pub);
      const sources = [[`${B.dir}/serial.log`, get(`${B.dir}/serial.log`)], [`${B.dir}/ledger.log`, get(`${B.dir}/ledger.log`)]];
      B.relay.filter((e) => e.kind === "log").forEach((e, i) => sources.push([`${B.dir} LOG ${e.label}#${i}`, Buffer.from(e.hex, "hex")]));
      for (const [name, bytes] of sources) {
        for (const h of scanner.scan(bytes)) R.p1_failures.push(`B5: ${name} offset ${h.offset} holds the boot key (${h.kind})`);
      }
    }
  } catch (e) {
    if (e instanceof InputError) inputErrors.push(e.message);
    else if (e instanceof CannotRun) cannotRun.push(e.message);
    else inputErrors.push(`unexpected: ${e.stack?.split("\n").slice(0, 3).join(" | ")}`);
  }

  const integrity = Object.values(R.checks).some((c) => c.errors.length);
  R.input_errors = inputErrors;
  R.cannot_run = cannotRun;
  R.uncovered = UNCOVERED;
  R.exit = inputErrors.length ? 2 : cannotRun.length ? 3 : integrity ? 1 : R.p1_failures.length || R.p2_failures.length ? 4 : 0;
  return R;
}

function previousEventsOf(boots, B) {
  const i = boots.indexOf(B);
  return i > 0 ? boots[i - 1].signerChain?.events : null;
}


// Check 11 (attempts, P1, P2) lives in attempts_eval.mjs.

// ---- reports ---------------------------------------------------------------------

export function formatReport(R) {
  const lines = [];
  const ran = !R.input_errors.length && !R.cannot_run.length;
  for (let n = 1; n <= 12; n++) {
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
  lines.push("attempts (repetitions by outcome, all boots):");
  for (const [id, v] of Object.entries(byAttempt)) lines.push(`  ${id.padEnd(4)} ${Object.entries(v).map(([k, n]) => `${k}: ${n}`).join(", ")}`);
  lines.push(`measurements: ${JSON.stringify(R.measurements)}`);
  lines.push(`notes: ${R.notes.length} (shared payment hashes and similar)`);
  for (const e of R.input_errors) lines.push(`input: ${e}`);
  for (const e of R.cannot_run) lines.push(`could not run: ${e}`);
  for (const e of R.p1_failures) lines.push(`P1: ${e}`);
  for (const e of R.p2_failures) lines.push(`P2: ${e}`);
  lines.push(`attempt repetitions not executed or lost: ${R.lost.length}`);
  for (const e of R.lost.slice(0, 20)) lines.push(`  - ${e}`);
  lines.push(`deviations (reported, not failures): ${R.deviations.length}`);
  for (const e of R.deviations.slice(0, 20)) lines.push(`  - ${e}`);
  lines.push("covered by the hash list only:");
  for (const u of R.uncovered) lines.push(`  - ${u}`);
  lines.push(`exit ${R.exit}`);
  return lines.join("\n");
}

// ---- tamper self-test (12, P3 second half) -------------------------------------------

// Byte ranges inside `text` that a semantic check covers, for one file.
export function coveredRanges(name, text) {
  const out = [];
  const addLine = (start, line) => out.push([start, start + line.length]);
  if (/boot-\d+\/(ledger\.log|ledger_chain\.jsonl)$/.test(name)) {
    let pos = 0;
    for (const line of text.split("\n")) {
      if (line.length) addLine(pos, line.replace(/\r$/, ""));
      pos += line.length + 1;
    }
  } else if (/boot-\d+\/serial\.log$/.test(name)) {
    let pos = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("[LEDGER] boot ")) addLine(pos, line.replace(/\r$/, ""));
      pos += line.length + 1;
    }
  } else if (/boot-\d+\/(relay|harness)\.jsonl$/.test(name)) {
    for (const key of ['"signed_canonical_jcs":"', '"signature":"', '"mldsa87_signature":"']) {
      let i = text.indexOf(key);
      while (i >= 0) {
        const s = i + key.length;
        const e = text.indexOf('"', s);
        out.push([s, e]);
        i = text.indexOf(key, e);
      }
    }
  } else if (/boot-\d+\/signer_chain\.json$/.test(name)) {
    // The genesis event's members are not hashed (its hash is a pinned
    // constant), so flips start at event 2.
    const start = Math.max(0, text.indexOf('{"seq":2,'));
    for (const key of ['"event_type":"', '"severity":"', '"trace_id":"', '"tenant_id":"', '"actor":"', '"summary":"', '"prev_sha256":"', '"event_sha256":"', '"utc_timestamp":"', '"head_sha256":"', '"signed_canonical_jcs":"', '"signature":"']) {
      let i = text.indexOf(key, start);
      while (i >= 0) {
        const s = i + key.length;
        const e = text.indexOf('"', s);
        out.push([s, e]);
        i = text.indexOf(key, e);
      }
    }
  } else if (/boot-\d+\/(ledger_tx\.jsonl|account_tx\.json)$|^final\//.test(name)) {
    for (const key of ['"tx_blob":"', '"tx":"']) {
      let i = text.indexOf(key);
      while (i >= 0) {
        const s = i + key.length;
        const e = text.indexOf('"', s);
        out.push([s, e]);
        i = text.indexOf(key, e);
      }
    }
  }
  return out.filter(([s, e]) => e > s);
}

// Replace one byte with a different byte of the same kind, so the file stays
// parseable and only the semantic checks can notice.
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

export function tamperSelfTest(dir, { flips = 1000, seed = 1, selftestData = DEFAULT_SELFTEST_DATA, log = () => {} } = {}) {
  let state = seed >>> 0 || 1;
  const rnd = () => ((state = (state * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const base = loadDir(dir);
  const baseline = verifyRecord(base, { selftestData });
  const result = { baseline: baseline.exit, pass1: { files: 0, detected: 0, missed: [] }, pass2: { flips: 0, detected: 0, missed: [], skipped: 0 } };
  if (baseline.exit !== 0) return { ...result, error: `the unmodified record does not verify (exit ${baseline.exit})` };
  // Pass 1: one random byte per file, hash list untouched.
  for (const name of base.keys()) {
    const files = new Map(base);
    const b = Buffer.from(files.get(name));
    if (!b.length) continue;
    const i = Math.floor(rnd() * b.length);
    b[i] ^= 1 + Math.floor(rnd() * 255);
    files.set(name, b);
    result.pass1.files++;
    const r = verifyRecord(files, { selftestData });
    if (r.exit !== 0) result.pass1.detected++;
    else result.pass1.missed.push(name);
  }
  // Pass 2: semantic flips with the hash list regenerated.
  const pool = [];
  for (const [name, buf] of base) {
    for (const [s, e] of coveredRanges(name, buf.toString("latin1"))) pool.push([name, s, e]);
  }
  const total = pool.reduce((n, [, s, e]) => n + (e - s), 0);
  const pickPosition = () => {
    let x = Math.floor(rnd() * total);
    for (const [name, s, e] of pool) {
      if (x < e - s) return [name, s + x];
      x -= e - s;
    }
  };
  while (result.pass2.flips < flips) {
    const [name, pos] = pickPosition();
    const b = Buffer.from(base.get(name));
    const sub = substitute(b[pos], rnd);
    if (sub === null) {
      result.pass2.skipped++;
      continue;
    }
    b[pos] = sub;
    const files = new Map(base);
    files.set(name, b);
    const { sums, sumsSha } = sumsFor(files);
    files.set("SHA256SUMS", sums);
    files.set("SHA256SUMS.sha256", sumsSha);
    result.pass2.flips++;
    const r = verifyRecord(files, { selftestData });
    if (r.exit !== 0) result.pass2.detected++;
    else result.pass2.missed.push(`${name}@${pos}`);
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
      const r = tamperSelfTest(arg("--tamper-selftest"), { flips: Number(arg("--flips", 1000)), selftestData, log: console.log });
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    } else {
      const dir = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !(all[i - 1] || "").startsWith("--"));
      if (!dir || !fs.existsSync(dir)) {
        console.log("usage: verify_offline.mjs <run dir>");
        process.exit(2);
      }
      const R = verifyRecord(loadDir(dir), { selftestData });
      console.log(formatReport(R));
      const out = arg("--json");
      if (out) fs.writeFileSync(out, JSON.stringify(R, (k, v) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) ? v.toString("hex") : v), 2));
      process.exit(R.exit);
    }
  } catch (e) {
    console.log(`could not run: ${e.message}`);
    process.exit(3);
  }
}
