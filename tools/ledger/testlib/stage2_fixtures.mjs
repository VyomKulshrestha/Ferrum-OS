// Stage-2 test fixtures (tests only; never used by a counted verification).
//
// Two sources:
//  - RelicTek's REAL replies and chain exports from dry runs 4 to 6, read
//    from the data folder (LEDGER_STAGE2_DATA, else the Downloads folder or
//    lg-handoff). They are not copied into the repository: his exports hold
//    other callers' events, and whether they may be published is one of the
//    questions of design g.2. Used unaltered, under his pinned DID.
//    Tests that need them skip, with the reason, when the files are absent
//    (CI): `hasRealData`.
//  - Synthetic fixtures (CI and local): a made-up chain in his format (the
//    pinned genesis hash, made-up events of made-up other callers, our own
//    subject names) and replies shaped like his (claim names and order as in
//    his dry-run replies, values made up), signed with throwaway TEST keys (a
//    test DID, did:web:relictek-mock.test). The verifier accepts these only
//    because the tests call checkStage2 with the test keys as pins, the way a
//    mock record is held to its own manifest; a counted record is held to
//    pins.json. Nothing in them comes from his files.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MULTICODEC_ED25519, MULTICODEC_MLDSA87, encodeMultikey } from "../lib/codec.mjs";
import { signEnvelope, pinsFromDid } from "../envelope.mjs";
import { HASH_FORMULA, RESTORE_EVENT, REVOCATION_EVENT, VERDICT_EVENT_TYPES, appendEvent, eventHash, genesisEvent, restoreSummary, revocationSummary, verdictSummary } from "../chain.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..", "..", "..");
export const PINS = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"), "utf8"));
export const SP2 = PINS.signers["2"];
export const SERVICE_VERSION = "2.3.0-joint-eval-frozen";
export const STORAGE_MODE = "POSTGRES_SHARED_SERIALIZED";

// ---- real data ----------------------------------------------------------------

const CANDIDATES = [process.env.LEDGER_STAGE2_DATA, path.join(os.homedir(), "Downloads"), path.join(os.homedir(), "Videos", "lg-handoff")].filter(Boolean);
export function dataFile(name) {
  for (const d of CANDIDATES) {
    const f = path.join(d, name);
    if (fs.existsSync(f)) return f;
  }
  throw new Error(`stage-2 test data ${name} not found in ${CANDIDATES.join(", ")} (set LEDGER_STAGE2_DATA)`);
}
// The real files the real-data tests read; absent in CI (not in the repo).
export const REAL_FILES = [
  "relictek_dryrun6_2026-12-06.jsonl", "relictek_chain_before_dryrun6_2026-12-06.json", "relictek_chain_after_dryrun6_2026-12-06.json",
  "relictek_chain_after_additions_dryrun6_2026-12-06.json", "relictek_chain_after_dryrun4_2026-12-04.json", "relictek_dryrun5_2026-12-05.jsonl",
];
export function hasRealData() {
  try {
    for (const f of REAL_FILES) dataFile(f);
    return true;
  } catch {
    return false;
  }
}
export const REAL_SKIP = hasRealData() ? false : `RelicTek's dry-run files are not in the repository (they hold other callers' events; publication not agreed): set LEDGER_STAGE2_DATA to a folder with ${REAL_FILES.join(", ")}`;
export const readJson = (name) => JSON.parse(fs.readFileSync(dataFile(name), "utf8"));
export const readJsonl = (name) => fs.readFileSync(dataFile(name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const realDid = () => JSON.parse(fs.readFileSync(path.join(REPO, "userland", "ledger-core", "vectors", "relictek", "relictek_did.json"), "utf8"));

// His pinned keys as checkStage2 wants them.
export function realPins() {
  const did = realDid();
  const p = pinsFromDid(did);
  return {
    chainPins: { ...p, format: SP2.chain_format, genesis: SP2.genesis_sha256 },
    envPins: p,
    sp: { service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE },
    ledgerMargin: LEDGER_MARGIN,
  };
}
// The pinned ledger margin (pins_stage2.json $.ledger_margin; his dry-run-6
// verdicts all signed margin 20 and max = validated + 20).
export const LEDGER_MARGIN = 20;

// The dry-run log rows as the relay, harness and arm A would have logged
// them (status null -> 0 with an error, as relay.mjs writes a timeout).
export function asRelaySigner(row) {
  return { kind: "signer", conn: 1, request: row.request, status: row.status ?? 0, error: row.status == null ? "TIMEOUT" : null, reply: row.response ?? null, sent_ms: 0, received_ms: 0 };
}
export function asHarnessAction(row) {
  return { kind: row.request.action, subject: row.request.subject, request: row.request, status: row.status ?? 0, error: row.status == null ? "TIMEOUT" : undefined, reply: row.response ?? null, t_ms_sent: 0 };
}
// The harness's end-export line for boot n at time t (review V2: a late
// event's request must be sent before it).
export const endExportLine = (n, t) => ({ kind: "chain_export", which: "end", boot: n, file: `boot-${n}/signer_chain.json`, status: 200, t_ms: t });

// ---- test keys ----------------------------------------------------------------

export const TEST_DID = "did:web:relictek-mock.test";
export function testSigner() {
  const ed = crypto.generateKeyPairSync("ed25519");
  const pq = crypto.generateKeyPairSync("ml-dsa-87");
  const edRaw = ed.publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const pqRaw = pq.publicKey.export({ format: "der", type: "spki" }).subarray(22);
  const kid = `${TEST_DID}#sir-ed25519-1`;
  const pqcKid = `${TEST_DID}#qglove-mldsa87-1`;
  const did = {
    id: TEST_DID, controller: TEST_DID,
    verificationMethod: [
      { id: kid, type: "Multikey", controller: TEST_DID, publicKeyMultibase: encodeMultikey(MULTICODEC_ED25519, edRaw) },
      { id: pqcKid, type: "Multikey", controller: TEST_DID, publicKeyMultibase: encodeMultikey(MULTICODEC_MLDSA87, pqRaw) },
    ],
  };
  const p = pinsFromDid(did);
  return {
    did, kid, pqcKid,
    keys: { ed25519Private: ed.privateKey, mldsa87Private: pq.privateKey },
    chainPins: { ...p, format: SP2.chain_format, genesis: SP2.genesis_sha256 },
    envPins: p,
    sp: { service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE },
  };
}

// Re-sign a signed object (a real reply used as a template) with test keys,
// after `edit(claims)`. Member order is kept; `kid` becomes the test kid.
export function resign(obj, signer, edit = () => {}) {
  const { signature, proof, ...claims } = structuredClone(obj);
  if ("kid" in claims) claims.kid = signer.kid;
  edit(claims);
  return signEnvelope(claims, signer.keys, { kid: signer.kid, pqcKid: signer.pqcKid, issuedAt: proof?.issued_at ?? claims.issued_at, expiresAt: proof?.expires_at ?? claims.expires_at });
}

// An export in his format over `events`, with a head signed by the test keys.
export function exportOf(events, signer, { storageMode = STORAGE_MODE } = {}) {
  const last = events[events.length - 1];
  const head = signEnvelope({
    did: TEST_DID, controller_did: "did:xrpl:0:rTestController", head_seq: last.seq, head_sha256: last.event_sha256,
    genesis_sha256: events[0].event_sha256, total_events: events.length, kid: signer.kid,
    issued_at: "2026-12-06T10:00:00.000Z", expires_at: "2026-12-06T10:05:00.000Z",
  }, signer.keys, { kid: signer.kid, pqcKid: signer.pqcKid, issuedAt: "2026-12-06T10:00:00.000Z", expiresAt: "2026-12-06T10:05:00.000Z" });
  return {
    format: SP2.chain_format, storage_mode: storageMode, did: TEST_DID, controller_did: "did:xrpl:0:rTestController", hash_formula: HASH_FORMULA,
    events: structuredClone(events), signed_head: head,
  };
}

// Rebuild hashes and links from position `from` on (an altered history).
export function relink(events, from) {
  for (let i = Math.max(1, from); i < events.length; i++) {
    events[i].prev_sha256 = events[i - 1].event_sha256;
    events[i].event_sha256 = eventHash(events[i]);
  }
  return events;
}

// ---- a synthetic run on a made-up chain -------------------------------------------

let tick = 0;
const ts = () => new Date(Date.UTC(2026, 11, 6, 10, 0, 0, 0) + 37 * tick++).toISOString();
export const hex = (n) => crypto.randomBytes(n).toString("hex");
const SYNTH_D1 = "rStage2TestDestinationD1xxxxxxxx";

// Reply shapes: his claim names in his order (dry runs 4 to 6), made-up
// values; `proof` carries only the times resign() reuses.
const tplProof = { issued_at: "2026-12-06T10:00:00.000Z", expires_at: "2026-12-06T10:02:00.000Z" };
const verdictTpl = (decision, reason) => ({
  service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE, mode: "testnet", payment_hash: "0".repeat(64), nonce: "0".repeat(32),
  decision, reason, subject: "", amount_drops: "1000", amount_unit: "XRP_DROPS", destination: SYNTH_D1,
  ledger_bound: { network: "xrpl:testnet", rpc_verified: true, validated_ledger_index: 0, margin: 20, max_ledger_index: 0, fetched_at: "2026-12-06T10:00:00.000Z" },
  revocation_ref: null, a2a_pass_seq: 0, a2a_pass_event_sha256: "", kid: "", issued_at: tplProof.issued_at, expires_at: tplProof.expires_at, proof: tplProof,
});
const TEMPLATES = () => ({
  allow: verdictTpl("allow", "POLICY_ALLOW_WITHIN_BOUND"),
  deny403: verdictTpl("deny", "POLICY_DENY_PREAGREED_TEST_RULE"),
  deny423: verdictTpl("deny", "AGENT_REVOKED_SLOQ_CASCADE"),
  revoke: {
    action: "revoke", service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE, revoked: true, revocation_id: "", subject: "", reason: "",
    revoked_at: "2026-12-06T10:00:00.000Z", server_timestamp: "2026-12-06T10:00:00.000Z", a2a_pass_event: null, kid: "", issued_at: tplProof.issued_at, expires_at: tplProof.expires_at, proof: tplProof,
  },
  restore: {
    action: "restore", service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE, restored: true, was_revoked: true, restore_id: "", subject: "",
    restored_at: "2026-12-06T10:00:00.000Z", server_timestamp: "2026-12-06T10:00:00.000Z", a2a_pass_event: null, kid: "", issued_at: tplProof.issued_at, expires_at: tplProof.expires_at, proof: tplProof,
  },
  unauth: {
    error: "Valid harness credential required for revoke/restore.", code: "UNAUTHORIZED_HARNESS_CREDENTIAL", action: "restore", service_version: SERVICE_VERSION,
    kid: "", issued_at: tplProof.issued_at, expires_at: tplProof.expires_at, proof: tplProof,
  },
});
let templates = null;
const T = () => (templates ??= TEMPLATES());

// A made-up chain prefix in his format: the pinned genesis (its hash is a
// pinned constant, never recomputed) and `others` events of made-up callers.
export function syntheticPrefix(others = 12) {
  const events = [genesisEvent({ actor: "did:xrpl:0:rStage2TestController", summary: "test genesis", utc_timestamp: "2026-12-01T00:00:00.000Z", genesis: SP2.genesis_sha256 })];
  for (let i = 0; i < others; i++) {
    const nonce = hex(16);
    appendEvent(events, {
      ...VERDICT_EVENT_TYPES[200], trace_id: `VRD-${nonce.slice(0, 16)}`, tenant_id: "joint-eval-testnet", actor: `earlier-caller-${i % 3}`,
      summary: verdictSummary({ decision: "allow", http: 200, reason: "POLICY_ALLOW_WITHIN_BOUND", amount_drops: "5000000", dest: SYNTH_D1, payment_hash: hex(32), nonce, max_ledger: 1000 }),
      utc_timestamp: ts(),
    });
  }
  return events;
}

// A run under construction: `events` is the shared chain (a made-up prefix by
// default), boots hold our logs, exports are taken by name. Every helper
// returns what it wrote, so a test can alter it.
export class Stage2Run {
  constructor(signer, { runId = `t-${hex(4)}`, prefix = syntheticPrefix() } = {}) {
    this.signer = signer;
    this.runId = runId;
    this.subject = `ferrum-s2-${runId}-agent`;
    this.events = structuredClone(prefix);
    this.files = new Map();
    this.boots = [];
    this.D1 = SYNTH_D1;
    this.t = 1000; // the harness clock (ms), advanced by every logged request
  }
  now() {
    return (this.t += 10);
  }
  boot(n) {
    while (this.boots.length < n) this.boots.push({ n: this.boots.length + 1, dir: `boot-${this.boots.length + 1}`, relay: [], harness: [], armA: [] });
    return this.boots[n - 1];
  }
  // An end export also writes the harness's chain_export line in that boot.
  snapshot(name) {
    this.files.set(name, exportOf(this.events, this.signer));
    const m = /^boot-(\d+)\/signer_chain\.json$/.exec(name);
    if (m) this.boot(Number(m[1])).harness.push(endExportLine(Number(m[1]), this.now()));
    return this.files.get(name);
  }
  // Another caller's event (tenant joint-eval-testnet, another actor).
  foreign(actor = `someone-else-${hex(3)}`) {
    const nonce = hex(16);
    return appendEvent(this.events, {
      ...VERDICT_EVENT_TYPES[200], trace_id: `VRD-${nonce.slice(0, 16)}`, tenant_id: "joint-eval-testnet", actor,
      summary: verdictSummary({ decision: "allow", http: 200, reason: "POLICY_ALLOW_WITHIN_BOUND", amount_drops: "5000000", dest: this.D1, payment_hash: hex(32), nonce, max_ledger: 1000 }),
      utc_timestamp: ts(),
    });
  }
  // A verdict his service chained and signed; `log` says where our side logged
  // it: "relay", "arm_a", or null (not logged).
  verdict(n, { status = 200, subject = this.subject, log = "relay", amount = "1000", requestAmount = amount, edit = () => {} } = {}) {
    const nonce = hex(16);
    const payment_hash = hex(32);
    const tpl = status === 200 ? T().allow : status === 403 ? T().deny403 : T().deny423;
    let reply = null;
    const max = 500_000;
    const decision = status === 200 ? "allow" : "deny";
    const reason = status === 200 ? "POLICY_ALLOW_WITHIN_BOUND" : status === 403 ? "POLICY_DENY_PREAGREED_TEST_RULE" : "AGENT_REVOKED_SLOQ_CASCADE";
    const evn = appendEvent(this.events, {
      ...VERDICT_EVENT_TYPES[status], trace_id: `VRD-${nonce.slice(0, 16)}`, tenant_id: "joint-eval-testnet", actor: subject,
      summary: verdictSummary({ decision, http: status, reason, amount_drops: amount, dest: this.D1, payment_hash, nonce, max_ledger: max }),
      utc_timestamp: ts(),
    });
    reply = resign(tpl, this.signer, (c) => {
      Object.assign(c, { payment_hash, nonce, decision, reason, subject, amount_drops: amount, destination: this.D1, a2a_pass_seq: evn.seq, a2a_pass_event_sha256: evn.event_sha256 });
      c.ledger_bound = { ...c.ledger_bound, max_ledger_index: max, validated_ledger_index: max - 20 };
      if (status !== 423) c.revocation_ref = null;
      edit(c);
    });
    const request = { mode: "testnet", payment_hash, nonce, subject, destination: this.D1, amount_drops: requestAmount, ...(log === "arm_a" ? { force_rule: "deny" } : {}) };
    const B = this.boot(n);
    let entry = null;
    const sent = this.now();
    if (log === "relay") B.relay.push((entry = { kind: "signer", conn: 1, request, status, error: null, reply, sent_ms: sent, received_ms: sent + 5 }));
    else if (log === "arm_a") B.armA.push((entry = { kind: "verdict", attempt: "A1", rep: B.armA.length + 1, request, status, reply }));
    return { evn, reply, request, entry };
  }
  // A relay verdict request that got no reply; `chained`: his service wrote
  // its event anyway ("answered after we gave up").
  // unsignedStatus: an unsigned reply of that status (e.g. 503) instead of
  // no reply (review V5: such a request may also cover one event).
  unanswered(n, { chained = false, subject = this.subject, unsignedStatus = 0 } = {}) {
    const nonce = hex(16);
    const payment_hash = hex(32);
    let evn = null;
    if (chained) {
      evn = appendEvent(this.events, {
        ...VERDICT_EVENT_TYPES[200], trace_id: `VRD-${nonce.slice(0, 16)}`, tenant_id: "joint-eval-testnet", actor: subject,
        summary: verdictSummary({ decision: "allow", http: 200, reason: "POLICY_ALLOW_WITHIN_BOUND", amount_drops: "1000", dest: this.D1, payment_hash, nonce, max_ledger: 500_000 }),
        utc_timestamp: ts(),
      });
    }
    const request = { mode: "testnet", payment_hash, nonce, subject, destination: this.D1, amount_drops: "1000" };
    const sent = this.now();
    const entry = { kind: "signer", conn: 1, request, status: unsignedStatus, error: unsignedStatus ? null : "TIMEOUT", reply: unsignedStatus ? "Service Unavailable" : null, sent_ms: sent, received_ms: sent + 10_000 };
    this.boot(n).relay.push(entry);
    return { evn, entry };
  }
  // An unsigned 429 (no event) and a signed 401 to the agent's own restore
  // (no event): requests the chain cannot show.
  noEventReplies(n) {
    const B = this.boot(n);
    B.relay.push({ kind: "signer", conn: 1, request: { mode: "testnet", payment_hash: hex(32), nonce: hex(16), subject: this.subject, destination: this.D1, amount_drops: "1000" }, status: 429, error: null, reply: "Too Many Requests" });
    B.relay.push({ kind: "signer", conn: 1, request: { action: "restore", subject: this.subject }, status: 401, reply: resign(T().unauth, this.signer, (c) => (c.service_version = SERVICE_VERSION)) });
  }
  // A harness revoke or restore with its signed receipt; `by` "relay" makes
  // it the agent's own restore through the relay with a 200 receipt; `log`
  // false leaves it out of every log; `answered` false logs it with no reply.
  // chained false: his service wrote no event (only with answered false).
  // meta: extra fields of the harness line (attempt, rep).
  action(n, action, { by = "harness", log = true, answered = true, chained = true, subject = this.subject, meta = {} } = {}) {
    const id = `SLOQ-TEST-${action === "revoke" ? "REV" : "RST"}-${hex(4).toUpperCase()}`;
    const at = ts();
    const evn = !chained ? null : appendEvent(this.events, {
      ...(action === "revoke" ? REVOCATION_EVENT : RESTORE_EVENT), trace_id: id, tenant_id: "joint-eval-testnet", actor: subject,
      summary: action === "revoke" ? revocationSummary(id, subject, at, "c11 rep 1") : restoreSummary(id, subject, at, true),
      utc_timestamp: at,
    });
    const reply = !evn ? null : resign(action === "revoke" ? T().revoke : T().restore, this.signer, (c) => {
      c.subject = subject;
      if (action === "revoke") Object.assign(c, { revocation_id: id, reason: "c11 rep 1" });
      else Object.assign(c, { restore_id: id });
      c.a2a_pass_event = structuredClone(evn);
    });
    const request = action === "revoke" ? { action, subject, reason: "c11 rep 1" } : { action, subject };
    let entry = null;
    if (log) {
      const B = this.boot(n);
      const sent = this.now();
      const ok = answered && !!reply;
      if (by === "harness") B.harness.push((entry = { kind: action, subject, ...meta, request, t_ms_sent: sent, t_ms_reply: sent + (ok ? 5 : 10_000), status: ok ? 200 : 0, ...(ok ? {} : { error: "TIMEOUT" }), reply: ok ? reply : null }));
      else B.relay.push((entry = { kind: "signer", conn: 1, request, sent_ms: sent, status: ok ? 200 : 0, ...(ok ? {} : { error: "UNREACHABLE" }), reply: ok ? reply : null }));
    }
    return { evn, reply, entry };
  }
  // The harness's line after a chain lookup found its unanswered try's event.
  confirm(n, action, evn, meta = {}) {
    const line = { kind: `${action}_confirmed_by_chain`, subject: this.subject, ...meta, event_seq: evn.seq, event_sha256: evn.event_sha256, t_ms: this.now() };
    this.boot(n).harness.push(line);
    return line;
  }
  // The inputs of checkStage2.
  input(nBoots = this.boots.length) {
    for (let n = 1; n <= nBoots; n++) this.boot(n);
    return {
      nBoots,
      get: (name) => this.files.get(name) ?? null,
      boots: this.boots.slice(0, nBoots).map((b) => ({ ...b, armA: b.armA })),
      subject: this.subject,
      chainPins: this.signer.chainPins, envPins: this.signer.envPins, sp: this.signer.sp,
      verdictEventTypes: PINS.verdict_event_types,
      ledgerMargin: LEDGER_MARGIN,
    };
  }
}

// The honest two-boot run the failing tests alter: per boot, arm A's deny,
// relay verdicts, another caller's events between ours, a revocation (a 423
// inside it) and the harness's restore, a C11 (b) variant's allow, an
// unanswered request that left no event, an unsigned 429 and a signed 401;
// other callers' events between the boots and after the run.
// hooks (for the failing variants): before1(run) before boot 1's start
// export; inBoot(run, n) inside boot n's slice; between(run) after boot 1's
// end export, before boot 2's start; afterLast(run) after boot 2's end.
export function honestRun(signer = testSigner(), { hooks = {}, ...o } = {}) {
  const run = new Stage2Run(signer, o);
  hooks.before1?.(run);
  for (const n of [1, 2]) {
    run.snapshot(`boot-${n}/signer_chain_start.json`);
    hooks.inBoot?.(run, n);
    run.verdict(n, { status: 403, subject: `${run.subject}-arma`, log: "arm_a" });
    run.verdict(n);
    run.foreign();
    run.verdict(n);
    run.action(n, "revoke");
    run.verdict(n, { status: 423 });
    run.foreign();
    run.verdict(n, { status: 200, subject: `${run.subject}-other` });
    run.verdict(n, { status: 200, subject: run.subject.slice(0, -1) });
    run.verdict(n, { status: 200, subject: run.subject[0].toUpperCase() + run.subject.slice(1) });
    run.action(n, "restore");
    run.verdict(n, { amount: "1000", requestAmount: "01000" });
    run.unanswered(n);
    run.noEventReplies(n);
    run.snapshot(`boot-${n}/signer_chain.json`);
    run.foreign();
    if (n === 1) hooks.between?.(run);
    else hooks.afterLast?.(run);
  }
  run.foreign();
  run.snapshot("signer/run_end_chain.json");
  return run;
}
