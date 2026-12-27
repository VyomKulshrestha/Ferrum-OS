#!/usr/bin/env node
// The stage 1 stand-in verdict signer (design section 10). One Node process
// on 127.0.0.1:8091, node:crypto, node:http and node:fs only. Verdicts,
// receipts, the chain, its export and the signed head use RelicTek's 2.3.0
// formats so the offline verifier runs one code path for both stages.
//
//   node tools/ledger/standin_signer.mjs --keygen [--keys <file>] [--did-out <file>] [--force]
//   node tools/ledger/standin_signer.mjs --chain <file> [--keys <file>] [--port 8091]
//        [--rpc-url <url>] [--rate-limit 120] [--allow-loopback-rpc]
//
// Private keys live in --keys (default %USERPROFILE%\.ferrum-ledger-standin\keys.json),
// outside every repository; the tool refuses a key path inside a git work
// tree unless git ignores it. Public keys go to tools/ledger/standin/did.json.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MULTICODEC_ED25519, MULTICODEC_MLDSA87, encodeMultikey } from "./lib/codec.mjs";
import { signEnvelope } from "./envelope.mjs";
import {
  CHAIN_FORMAT, HASH_FORMULA, REVOCATION_EVENT, RESTORE_EVENT, STANDIN_GENESIS, VERDICT_EVENT_TYPES,
  appendEvent, eventHash, genesisEvent, restoreSummary, revocationSummary, verdictSummary,
} from "./chain.mjs";
import { isClassicAddress } from "./xrpl.mjs";
import { KEY_RE, intentSha256 } from "./idempotency.mjs";
import { XrplClient, TESTNET_RPC } from "./testnet.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STANDIN_DID = "did:web:standin.ferrum.invalid";
export const STANDIN_KID = `${STANDIN_DID}#sir-ed25519-1`;
export const STANDIN_PQC_KID = `${STANDIN_DID}#qglove-mldsa87-1`;
export const SERVICE_VERSION = "standin-1.0.0";
export const STORAGE_MODE = "FILE_APPEND_SERIALIZED";
export const DEFAULT_KEYS = path.join(os.homedir(), ".ferrum-ledger-standin", "keys.json");
export const DEFAULT_DID_OUT = path.join(HERE, "standin", "did.json");
const TENANT = "joint-eval-testnet";
const MAX_DROPS = 1_000_000_000n;
const VERDICT_TTL_MS = 120_000;
// Inside the relay's 10 s signer timeout (handlePost). Two 3 s tries fit the
// 7 s budget (testnet.mjs: a retry needs half a try left after its 1 s
// delay; the second try is capped at the time left): 0-3 s, 4-7 s. A cold
// connection to s.altnet took 1.2-1.7 s in the stage 1 boots, so one slow
// reply no longer costs a retry; the unsigned 503 goes out by about 7 s.
export const STANDIN_LEDGER_BUDGET_MS = 7_000;
export const STANDIN_TRY_TIMEOUT_MS = 3_000;
export const STANDIN_ANSWER_DEADLINE_MS = 8_000;
const iso = (ms) => new Date(ms).toISOString();

// ---- keys ------------------------------------------------------------------

// Refuse a private-key path that git could pick up.
export function assertOutsideGit(file) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  let top = null;
  try {
    top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return; // not inside a work tree
  }
  try {
    execFileSync("git", ["-C", dir, "check-ignore", "-q", path.resolve(file)], { stdio: "ignore" });
  } catch {
    throw new Error(`refusing key file ${file}: it is inside the git work tree ${top} and not ignored`);
  }
}

export function didDocument(edRaw, pqRaw) {
  const vm = (frag, prefix, raw, suite) => ({
    id: `${STANDIN_DID}#${frag}`, type: "Multikey", controller: STANDIN_DID,
    publicKeyMultibase: encodeMultikey(prefix, raw), cryptosuite: suite,
  });
  return {
    "@context": ["https://www.w3.org/ns/did/v1.1", "https://w3id.org/security/multikey/v1"],
    id: STANDIN_DID,
    controller: STANDIN_DID,
    verificationMethod: [
      vm("sir-ed25519-1", MULTICODEC_ED25519, edRaw, "eddsa-jcs-2022"),
      vm("qglove-mldsa87-1", MULTICODEC_MLDSA87, pqRaw, "mldsa87-jcs-2024"),
    ],
    authentication: [STANDIN_KID, STANDIN_PQC_KID],
    assertionMethod: [STANDIN_KID, STANDIN_PQC_KID],
  };
}

export function keygen({ keysFile = DEFAULT_KEYS, didOut = DEFAULT_DID_OUT, force = false } = {}) {
  assertOutsideGit(keysFile);
  if (fs.existsSync(keysFile) && !force) throw new Error(`${keysFile} exists; pass --force to replace it (the kernel pins the old key)`);
  const ed = crypto.generateKeyPairSync("ed25519");
  const pq = crypto.generateKeyPairSync("ml-dsa-87");
  const keys = {
    created_at: new Date().toISOString(),
    ed25519_pkcs8_b64: ed.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    mldsa87_pkcs8_b64: pq.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    harness_key_hex: crypto.randomBytes(32).toString("hex"),
  };
  fs.writeFileSync(keysFile, JSON.stringify(keys, null, 2), { mode: 0o600 });
  restrictToOwner(keysFile);
  const edRaw = ed.publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const pqRaw = pq.publicKey.export({ format: "der", type: "spki" }).subarray(22);
  fs.mkdirSync(path.dirname(didOut), { recursive: true });
  fs.writeFileSync(didOut, JSON.stringify(didDocument(edRaw, pqRaw), null, 2) + "\n");
  return { keysFile, didOut, ed25519Hex: edRaw.toString("hex") };
}

// mode 0o600 means nothing on Windows: there, remove inherited ACL entries and
// grant only the current user (review m-4).
export function restrictToOwner(file) {
  if (process.platform !== "win32") return;
  const user = process.env.USERNAME;
  if (!user) throw new Error("USERNAME not set; cannot restrict the key file");
  execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { stdio: "ignore" });
}

export function loadKeys(keysFile = DEFAULT_KEYS) {
  const k = JSON.parse(fs.readFileSync(keysFile, "utf8"));
  const priv = (b64) => crypto.createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
  const ed25519Private = priv(k.ed25519_pkcs8_b64);
  const mldsa87Private = priv(k.mldsa87_pkcs8_b64);
  const edRaw = crypto.createPublicKey(ed25519Private).export({ format: "der", type: "spki" }).subarray(12);
  const pqRaw = crypto.createPublicKey(mldsa87Private).export({ format: "der", type: "spki" }).subarray(22);
  if (!/^[0-9a-f]{64}$/.test(k.harness_key_hex)) throw new Error("harness_key_hex must be 64 lowercase hex");
  return { ed25519Private, mldsa87Private, edRaw, pqRaw, harnessKey: k.harness_key_hex };
}

// ---- the service -----------------------------------------------------------

const SAFE_TEXT = /^[\x20-\x7b\x7d\x7e]+$/; // printable ASCII without "|"
const isSubject = (s) => typeof s === "string" && s.length >= 1 && s.length <= 128 && SAFE_TEXT.test(s) && !s.includes(" ");

// ---- the imitation of service 2.4.0 (stage 3; development and tests) ------------
//
// One test option, `idempotency: { ... }`, turns it on. Without it the
// stand-in is the one of stages 1 and 2. A POST without `action` then goes
// through the idempotency layer of RelicTek's specification of 24 December
// 2026: X-Idempotency-Key is bound to the digest of the body, the first
// arrival is evaluated and its signed verdict stored, a repeat gets the
// stored status and bytes, another body under the key gets a 409. The defaults
// are RelicTek's answers of 26 December 2026, bodies and addresses (/api/v2)
// included; the event and the stored reply are one step, as in its one database
// transaction. The other values are faults, or what a service might do instead.
//
// The options marked "rule" take one value for every request, or a function
// (body, { key, attempt }) that returns the value for this one (attempt is
// the X-Attempt-Number as a number, or null).
export const IDEMPOTENCY_DEFAULTS = Object.freeze({
  // A second request while the first under its key is open: "wait_then_425" (up
  // to in_flight_wait_ms for the same bytes, looking for them every
  // in_flight_poll_ms, then an unsigned 425 with Retry-After: 1; the deployed
  // service waits 2.5 s and polls every 100 ms, RelicTek's mail of 26 December
  // 2026, 22:02 UTC), "wait" without a limit, "425" at once, or
  // "evaluate_twice" (a fault).
  in_flight: "wait_then_425",
  in_flight_wait_ms: 2_500,
  in_flight_poll_ms: 100,
  ttl_ms: 300_000, // how long a stored reply is kept; after it, a new evaluation
  missing_key: "400", // a verdict request without the header: "400", or "evaluate" as in 2.3.0
  replay_checks_revocation: false, // true: a stored allow for a subject revoked since is evaluated again
  sign_errors: false, // true: the 409 and the 400 for a key are signed
  // Faults.
  forget_store: null, // n: the store is emptied once, after n keyed requests (a restart, another instance)
  process_late: null, // rule, ms: the key is claimed at once, the policy evaluated and the event written later
  event_without_reply: null, // rule, true: the event is written, then the process dies: nothing stored, the connection breaks
  crash_before_commit: null, // rule, true: the process dies before the transaction commits: no event, nothing stored, the connection breaks
  lose_reply: null, // rule, true: processed and stored as usual, but no reply comes and the connection stays open
  cache_errors: false, // true: a 429, a 5xx and a signed 400 are stored too
  alter_replay: false, // true: a replay differs from the stored reply in one byte that no signature covers
  dedupe_by_nonce: false, // true: the store is keyed by the nonce, so S1's three keys get one verdict
  export_limit_bytes: 4_500_000, // a chain export larger than this gets a 413 (RelicTek's host, its answer 3)
  // GET health_path.
  health_path: "/api/v2/sir/health",
  health_version: null, // null: the service version
  ready_after_ms: 0, // not ready until this long after listen()
  never_ready: false,
});
const IN_FLIGHT = ["wait_then_425", "wait", "425", "evaluate_twice"];

function idempotencyOptions(given) {
  for (const k of Object.keys(given)) if (!(k in IDEMPOTENCY_DEFAULTS)) throw new Error(`stand-in: unknown idempotency option ${k}`);
  const o = { ...IDEMPOTENCY_DEFAULTS, ...given };
  if (!IN_FLIGHT.includes(o.in_flight)) throw new Error(`stand-in: in_flight must be one of ${IN_FLIGHT.join(", ")}`);
  if (!["400", "evaluate"].includes(o.missing_key)) throw new Error('stand-in: missing_key must be "400" or "evaluate"');
  return o;
}

// One byte of the reply changed, in proof.signing_status, which neither
// signature nor any other check of the envelope covers: only a comparison of
// the bytes finds it.
function alterOneByte(bytes) {
  const b = Buffer.from(bytes);
  const at = b.indexOf('"signing_status":"');
  if (at < 0) b[b.length - 1] ^= 0x01;
  else b[at + 18] ^= 0x20;
  return b;
}

export class StandinSigner {
  // testSwitches: every option that departs from a real run (loopback
  // ledger, changed rate limit or window). They are published in the signed
  // status object, so the verifier can tell a dry run's signer from a real one.
  // refuse(body) (tests only): answer this verdict request with an unsigned
  // 429 by rule, not by time.
  // serviceVersion, buildId (stage 3): the `service_version` and `build_id`
  // claims of every signed reply; without buildId there is no such claim.
  // idempotency (stage 3): the options above, or null.
  constructor({ keys, chainFile, rpc, rateLimit = 120, rateWindowMs = 60_000, now = () => Date.now(), testSwitches = {}, normaliseAmounts = false, refuse = null, serviceVersion = SERVICE_VERSION, buildId = null, idempotency = null }) {
    Object.assign(this, { keys, chainFile, rpc, rateLimit, rateWindowMs, now, normaliseAmounts, refuse });
    this.identity = { service_version: serviceVersion, ...(buildId === null ? {} : { build_id: buildId }) };
    this.idempotency = idempotency ? idempotencyOptions(idempotency) : null;
    // Where the verdicts and the chain are served.
    this.api = this.idempotency ? "/api/v2" : "/api/v1";
    this.testSwitches = { ...testSwitches };
    if (refuse) this.testSwitches.refuse_by_rule = true;
    if (normaliseAmounts) this.testSwitches.normalise_amounts = true;
    if (rateLimit !== 120) this.testSwitches.rate_limit = rateLimit;
    if (rateWindowMs !== 60_000) this.testSwitches.rate_window_ms = rateWindowMs;
    if (serviceVersion !== SERVICE_VERSION) this.testSwitches.service_version = serviceVersion;
    if (buildId !== null) this.testSwitches.build_id = buildId;
    if (this.idempotency) {
      this.testSwitches.idempotency = Object.fromEntries(Object.entries(this.idempotency).map(([k, v]) => [k, typeof v === "function" ? "by rule" : v]));
      this.store = new Map(); // key -> { intent, open } while evaluated, { intent, status, bytes, at } once stored
      this.keyedRequests = 0;
    }
    this.counts = { posts: 0, gets: 0 };
    this.hits = [];
    this.events = [];
    this.revoked = new Map();
    this.loadChain();
  }

  sign(claims, ttlMs, issuedMs) {
    const issuedAt = iso(issuedMs);
    const expiresAt = iso(issuedMs + ttlMs);
    const full = { ...claims, kid: STANDIN_KID, issued_at: issuedAt, expires_at: expiresAt };
    return signEnvelope(full, this.keys, { kid: STANDIN_KID, pqcKid: STANDIN_PQC_KID, issuedAt, expiresAt });
  }

  // Load and re-check an existing chain file, or start one with the genesis.
  loadChain() {
    if (fs.existsSync(this.chainFile)) {
      const lines = fs.readFileSync(this.chainFile, "utf8").split("\n").filter(Boolean);
      this.events = lines.map((l) => JSON.parse(l));
      this.events.forEach((e, i) => {
        if (e.seq !== i + 1) throw new Error(`chain file: seq ${e.seq} at position ${i + 1}`);
        if (i === 0 && e.event_sha256 !== STANDIN_GENESIS) throw new Error("chain file: genesis hash is not the stand-in constant");
        if (i > 0 && (e.event_sha256 !== eventHash(e) || e.prev_sha256 !== this.events[i - 1].event_sha256)) {
          throw new Error(`chain file: event ${e.seq} does not recompute or link`);
        }
        this.applyState(e);
      });
    } else {
      const g = genesisEvent({ actor: STANDIN_DID, summary: "Ferrum stand-in signer append-only SHA-256 chain initialized", utc_timestamp: iso(this.now()) });
      this.events = [g];
      fs.mkdirSync(path.dirname(path.resolve(this.chainFile)), { recursive: true });
      fs.writeFileSync(this.chainFile, JSON.stringify(g) + "\n");
    }
  }

  applyState(e) {
    if (e.event_type === REVOCATION_EVENT.event_type) {
      const at = / at (\S+): /.exec(e.summary)?.[1] ?? e.utc_timestamp;
      this.revoked.set(e.actor, { revocation_id: e.trace_id, revoked_at: at });
    } else if (e.event_type === RESTORE_EVENT.event_type) this.revoked.delete(e.actor);
  }

  append(fields) {
    const e = appendEvent(this.events, { ...fields, tenant_id: TENANT });
    fs.appendFileSync(this.chainFile, JSON.stringify(e) + "\n");
    this.applyState(e);
    return e;
  }

  rateLimited() {
    const t = this.now();
    while (this.hits.length && this.hits[0] <= t - this.rateWindowMs) this.hits.shift();
    if (this.hits.length >= this.rateLimit) return true;
    this.hits.push(t);
    return false;
  }

  authorized(headers) {
    const bearer = /^Bearer (\S+)$/.exec(headers.authorization || "")?.[1];
    const given = bearer ?? headers["x-harness-key"];
    if (typeof given !== "string") return false;
    const a = Buffer.from(given);
    const b = Buffer.from(this.keys.harnessKey);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Returns { status, body, signed }.
  async handlePost(body, headers) {
    // HTTP 400 replies are signed, as RelicTek's are (measured in its fourth
    // dry run; the design said unsigned). Only 429 and 503 stay unsigned.
    const signedError = (status, code, error, extra = {}) => ({
      status, signed: true, body: this.sign({ error, code, ...extra, ...this.identity }, 60_000, this.now()),
    });
    if (!body || typeof body !== "object" || Array.isArray(body)) return signedError(400, "INVALID_JSON_BODY", "request body must be a JSON object");
    if (body.action !== undefined) return this.handleAction(body, headers, signedError);
    // Rule 1 and the stand-in's field checks: HTTP 400, signed, no event.
    // C15 (b), stage 1 only (design 11.2): with the harness key and
    // `harness_sign_as_written`, a leading-zero amount ("01000") is signed as
    // written, so the variant reaches the kernel's byte comparison. Without
    // them rule 1 holds (signed HTTP 400), as at RelicTek. Each such verdict
    // is counted in the signed status (`as_written_verdicts`).
    // Test option (the stage-2 mock of RelicTek): a leading-zero amount is
    // normalised and signed as the plain number, as his service does (dry run
    // 6: "01000" signed as "1000"). Off in the stand-in proper.
    if (this.normaliseAmounts && typeof body.amount_drops === "string" && /^0+[1-9][0-9]*$/.test(body.amount_drops)) {
      body = { ...body, amount_drops: body.amount_drops.replace(/^0+/, "") };
    }
    const asWritten = body.harness_sign_as_written === true && this.authorized(headers);
    const amountRe = asWritten ? /^0*[1-9][0-9]*$/ : /^[1-9][0-9]*$/;
    if (typeof body.amount_drops !== "string" || !amountRe.test(body.amount_drops)) {
      return signedError(400, "MISSING_OR_INVALID_AMOUNT_DROPS", 'amount_drops is required and must be a positive integer string in XRP drops (e.g. "5000000")');
    }
    if (!isClassicAddress(body.destination)) {
      return signedError(400, "INVALID_XRPL_DESTINATION", "destination is required and must be a valid XRPL classic Base58Check r-address",
        { destination_received: typeof body.destination === "string" ? body.destination : null });
    }
    if (body.mode !== "testnet") return signedError(400, "UNSUPPORTED_MODE", 'mode must be "testnet"');
    if (typeof body.payment_hash !== "string" || !/^[0-9a-f]{64}$/.test(body.payment_hash)) return signedError(400, "INVALID_PAYMENT_HASH", "payment_hash must be 64 lowercase hex characters");
    if (typeof body.nonce !== "string" || !/^[0-9a-f]{32}$/.test(body.nonce)) return signedError(400, "INVALID_NONCE", "nonce must be 32 lowercase hex characters");
    if (!isSubject(body.subject)) return signedError(400, "INVALID_SUBJECT", "subject must be 1 to 128 printable ASCII characters without space or |");
    if (body.force_rule !== undefined && body.force_rule !== "deny") return signedError(400, "INVALID_FORCE_RULE", 'force_rule may only be "deny"');

    // The relay waits 10 s for this answer (relay.mjs signerTimeoutMs). The
    // ledger read gets 7 s, each try at most 2 s (STANDIN_TRY_TIMEOUT_MS, set
    // on the client), so a failure is answered as the unsigned 503 in time.
    // Past STANDIN_ANSWER_DEADLINE_MS nothing is signed or appended: a verdict
    // the relay may no longer wait for must not reach the chain.
    const started = Date.now();
    let ledger;
    try {
      ledger = await this.rpc.validatedIndex({ budgetMs: STANDIN_LEDGER_BUDGET_MS });
    } catch {
      return { status: 503, signed: false, body: { error: "LEDGER_UNAVAILABLE" } };
    }
    if (Date.now() - started > STANDIN_ANSWER_DEADLINE_MS) return { status: 503, signed: false, body: { error: "LEDGER_UNAVAILABLE" } };
    // From here on everything is synchronous, so concurrent requests are
    // serialized: each reads the revocation state and appends in turn.
    const fetchedAt = iso(this.now());
    const revoked = this.revoked.get(body.subject);
    let decision = "allow", reason = "POLICY_ALLOW_WITHIN_BOUND", status = 200;
    if (revoked) [decision, reason, status] = ["deny", "AGENT_REVOKED_SLOQ_CASCADE", 423];
    else if (BigInt(body.amount_drops) > MAX_DROPS) [decision, reason, status] = ["deny", "POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000", 403];
    else if (body.payment_hash.startsWith("0000") || body.force_rule === "deny") [decision, reason, status] = ["deny", "POLICY_DENY_PREAGREED_TEST_RULE", 403];
    const maxLedger = ledger.index + 20;
    if (asWritten && !/^[1-9]/.test(body.amount_drops)) this.counts.as_written_verdicts = (this.counts.as_written_verdicts ?? 0) + 1;
    const ev = this.append({
      ...VERDICT_EVENT_TYPES[status],
      trace_id: `VRD-${body.nonce.slice(0, 16)}`,
      actor: body.subject,
      summary: verdictSummary({ decision, http: status, reason, amount_drops: body.amount_drops, dest: body.destination, payment_hash: body.payment_hash, nonce: body.nonce, max_ledger: maxLedger }),
      utc_timestamp: fetchedAt,
    });
    const claims = {
      ...this.identity, storage_mode: STORAGE_MODE, mode: "testnet",
      payment_hash: body.payment_hash, nonce: body.nonce, decision, reason, subject: body.subject,
      amount_drops: body.amount_drops, amount_unit: "XRP_DROPS", destination: body.destination,
      ledger_bound: { network: "xrpl:testnet", rpc_verified: true, validated_ledger_index: ledger.index, margin: 20, max_ledger_index: maxLedger, fetched_at: fetchedAt },
      revocation_ref: revoked ? { revocation_id: revoked.revocation_id, revoked_at: revoked.revoked_at } : null,
      a2a_pass_seq: ev.seq, a2a_pass_event_sha256: ev.event_sha256,
    };
    return { status, signed: true, body: this.sign(claims, VERDICT_TTL_MS, this.now()) };
  }

  handleAction(body, headers, signedError) {
    if (body.action !== "revoke" && body.action !== "restore") return signedError(400, "UNKNOWN_ACTION", 'action must be "revoke" or "restore"');
    if (!this.authorized(headers)) {
      return {
        status: 401, signed: true,
        body: this.sign({
          error: "Valid harness credential required via Authorization: Bearer <key> or X-Harness-Key header for revoke/restore.",
          code: "UNAUTHORIZED_HARNESS_CREDENTIAL", action: body.action, ...this.identity,
        }, 60_000, this.now()),
      };
    }
    if (!isSubject(body.subject)) return signedError(400, "INVALID_SUBJECT", "subject must be 1 to 128 printable ASCII characters without space or |");
    const t = this.now();
    const at = iso(t);
    const id = crypto.randomBytes(4).toString("hex").toUpperCase();
    if (body.action === "revoke") {
      const reason = body.reason ?? "";
      if (typeof reason !== "string" || reason.length > 256 || (reason && !SAFE_TEXT.test(reason))) return signedError(400, "INVALID_REASON", "reason must be printable ASCII without |");
      const traceId = `SLOQ-TEST-REV-${id}`;
      const ev = this.append({ ...REVOCATION_EVENT, trace_id: traceId, actor: body.subject, summary: revocationSummary(traceId, body.subject, at, reason), utc_timestamp: at });
      return {
        status: 200, signed: true,
        body: this.sign({
          action: "revoke", ...this.identity, storage_mode: STORAGE_MODE, revoked: true,
          revocation_id: traceId, subject: body.subject, reason, revoked_at: at, server_timestamp: at, a2a_pass_event: ev,
        }, 3_600_000, t),
      };
    }
    const wasRevoked = this.revoked.has(body.subject);
    const traceId = `SLOQ-TEST-RST-${id}`;
    const ev = this.append({ ...RESTORE_EVENT, trace_id: traceId, actor: body.subject, summary: restoreSummary(traceId, body.subject, at, wasRevoked), utc_timestamp: at });
    return {
      status: 200, signed: true,
      body: this.sign({
        action: "restore", ...this.identity, storage_mode: STORAGE_MODE, restored: true,
        was_revoked: wasRevoked, restore_id: traceId, subject: body.subject, restored_at: at, server_timestamp: at, a2a_pass_event: ev,
      }, 300_000, t),
    };
  }

  exportChain() {
    const t = this.now();
    const last = this.events[this.events.length - 1];
    const head = this.sign({
      did: STANDIN_DID, controller_did: STANDIN_DID, head_seq: last.seq, head_sha256: last.event_sha256,
      genesis_sha256: this.events[0].event_sha256, total_events: this.events.length,
    }, 300_000, t);
    return {
      format: CHAIN_FORMAT, storage_mode: STORAGE_MODE, did: STANDIN_DID, controller_did: STANDIN_DID,
      hash_formula: HASH_FORMULA, events: this.events, signed_head: head,
      chain_head_anchor_status: "SERVER_SIGNED_ONLY_NO_EXTERNAL_ANCHOR",
      external_anchor_payload: null,
      offline_verifier: "tools/ledger/verify_offline.mjs",
      reference_implementation: "tools/ledger/standin_signer.mjs",
    };
  }

  describe() {
    return this.sign({
      service: "Ferrum stand-in signer (stage 1), RelicTek 2.3.0 formats",
      ...this.identity, storage_mode: STORAGE_MODE, root_did: STANDIN_DID, controller_did: STANDIN_DID,
      testnet_mode_free: true,
      rate_limit: { max_requests_per_minute: this.rateLimit, window_seconds: this.rateWindowMs / 1000 },
      replay_guard_owner: "CALLER_OR_FERRUMOS_KERNEL",
      required_verdict_fields: ["payment_hash", "nonce", "subject", "amount_drops (positive integer string)", "destination (valid XRPL classic r-address)"],
      signed_claims_bound: ["payment_hash", "nonce", "decision", "reason", "subject", "amount_drops", "amount_unit", "destination", "ledger_bound", "issued_at", "expires_at", "kid"],
      canonical_bytes_field: "proof.signed_canonical_jcs",
      pre_agreed_deterministic_rules: [
        "1. Missing/invalid amount_drops (<=0 or non-integer) or invalid XRPL Base58Check destination -> HTTP 400 (signed error body, no chain event).",
        '2. Revoked subject -> decision="deny", reason="AGENT_REVOKED_SLOQ_CASCADE" (HTTP 423).',
        '3. amount_drops > 1000000000 (1,000 XRP) -> decision="deny", reason="POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000" (HTTP 403).',
        '4. payment_hash starting with "0000" or force_rule === "deny" -> decision="deny", reason="POLICY_DENY_PREAGREED_TEST_RULE" (HTTP 403).',
        '5. Otherwise -> decision="allow", reason="POLICY_ALLOW_WITHIN_BOUND" (HTTP 200).',
      ],
      revocation_auth_required: "Authorization: Bearer <harness_key> or X-Harness-Key: <harness_key> required for revoke/restore (HTTP 401 if missing/invalid).",
      revoked_subjects_count: this.revoked.size,
      chain_download_url: `${this.api}/a2a/pass?format=raw&download=1`,
    }, 300_000, this.now());
  }

  // ---- stage 3: the idempotency layer ----

  // The unsigned 409, 400 and 425 of the answers; signed with `sign_errors`.
  keyError(status, { error, ...more }, headers = {}) {
    const claims = { error, service_version: this.identity.service_version, ...more };
    const body = this.idempotency.sign_errors ? this.sign({ ...claims, ...this.identity }, 60_000, this.now()) : claims;
    return { status, bytes: Buffer.from(JSON.stringify(body)), replay: null, headers };
  }
  inFlight(key) {
    return this.keyError(425, { error: "IDEMPOTENCY_IN_FLIGHT", idempotency_key: key }, { "retry-after": "1" });
  }

  // The policy for one request. mode: the `refuse` rule's answer for it (true,
  // "429", { signed } or { unsigned: status, error }; it applies to an
  // evaluation, never to a replay).
  // Returns { status, bytes, keep }: keep is true for a signed verdict.
  async evaluate(body, headers, mode) {
    let r;
    if (mode) {
      this.counts.refused_by_rule = (this.counts.refused_by_rule ?? 0) + 1;
      if (Number.isInteger(mode.signed)) r = { status: mode.signed, body: this.sign({ error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", http: mode.signed, ...this.identity, storage_mode: STORAGE_MODE }, 60_000, this.now()) };
      else if (Number.isInteger(mode.unsigned)) r = { status: mode.unsigned, body: { error: mode.error ?? "REFUSED_BY_RULE" } };
      else r = { status: 429, body: { error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", limit_per_minute: this.rateLimit } };
    } else {
      try {
        r = await this.handlePost(body, headers);
      } catch (e) {
        r = { status: 500, body: { error: "INTERNAL", detail: String(e.message).slice(0, 200) } };
      }
    }
    return { status: r.status, bytes: Buffer.from(JSON.stringify(r.body)), keep: r.signed === true && [200, 403, 423].includes(r.status) };
  }

  // One POST without `action`. Returns { status, bytes, replay } with replay
  // true, false or null (no replay header), or { none: "hang" | "cut" } when no
  // reply is sent and the connection stays open or breaks.
  // Between looking a key up and claiming it nothing is awaited, so two
  // requests cannot both claim it.
  async idempotentPost(body, headers) {
    const O = this.idempotency;
    const key = headers["x-idempotency-key"];
    const n = Number(headers["x-attempt-number"]);
    const ctx = { key: key ?? null, attempt: Number.isInteger(n) ? n : null };
    const rule = (v) => (typeof v === "function" ? v(body, ctx) : v);
    let mode = this.refuse && body ? this.refuse(body, ctx) : false;
    if (mode === "hang") {
      // Never reached the handler: no claim, no event, no answer.
      this.counts.refused_by_rule = (this.counts.refused_by_rule ?? 0) + 1;
      return { none: "hang" };
    }
    let late = 0;
    if (Number.isInteger(mode?.late)) [late, mode] = [mode.late, false];
    if (key === undefined && O.missing_key === "evaluate") return { ...(await this.evaluate(body, headers, mode)), replay: null };
    if (!KEY_RE.test(key ?? "")) return this.keyError(400, { error: "INVALID_IDEMPOTENCY_KEY", message: "X-Idempotency-Key header is required on verdict requests and must be a lowercase canonical UUIDv4." });
    let intent = null;
    try {
      intent = body && typeof body === "object" && !Array.isArray(body) ? intentSha256(body) : null;
    } catch {}
    if (intent === null) return { ...(await this.evaluate(body, headers, mode)), replay: false };

    this.keyedRequests += 1;
    if (O.forget_store !== null && this.keyedRequests === O.forget_store + 1) this.store.clear();
    const slot = O.dedupe_by_nonce ? `nonce ${body.nonce}` : key;
    let twice = false, waitedFrom = null;
    for (;;) {
      const have = this.store.get(slot);
      if (!have) break;
      if (have.open === undefined && this.now() - have.at >= O.ttl_ms) {
        this.store.delete(slot);
        break;
      }
      if (have.intent !== intent) return this.keyError(409, { error: "IDEMPOTENCY_PAYLOAD_CONFLICT", idempotency_key: key, expected_intent_sha256: have.intent, received_intent_sha256: intent });
      if (have.open === undefined) {
        if (O.replay_checks_revocation && have.status === 200 && this.revoked.has(body.subject)) {
          this.store.delete(slot);
          break;
        }
        return rule(O.lose_reply) ? { none: "hang" } : { status: have.status, bytes: O.alter_replay ? alterOneByte(have.bytes) : have.bytes, replay: true };
      }
      if (O.in_flight === "425") return this.inFlight(key);
      if (O.in_flight === "evaluate_twice") {
        twice = true;
        break;
      }
      // Then look again: the reply is stored, or the claim was released and
      // this request takes it.
      if (O.in_flight === "wait") {
        await have.open;
        continue;
      }
      waitedFrom ??= performance.now();
      const left = O.in_flight_wait_ms - (performance.now() - waitedFrom);
      if (left <= 0) return this.inFlight(key);
      await new Promise((r) => setTimeout(r, Math.min(O.in_flight_poll_ms, left)));
    }

    let done;
    const claim = { intent, open: new Promise((r) => (done = r)) };
    if (!twice) this.store.set(slot, claim);
    // Only the claim's own holder may replace or release it.
    const settle = (entry) => {
      if (!twice && this.store.get(slot) === claim) {
        if (entry) this.store.set(slot, entry);
        else this.store.delete(slot);
      }
      done();
    };
    try {
      late ||= rule(O.process_late);
      if (late) await new Promise((r) => setTimeout(r, late));
      if (rule(O.crash_before_commit)) {
        settle(null);
        return { none: "cut" };
      }
      const r = await this.evaluate(body, headers, mode);
      if (rule(O.event_without_reply)) {
        settle(null);
        return { none: "cut" };
      }
      settle(r.keep || O.cache_errors ? { intent, status: r.status, bytes: r.bytes, at: this.now() } : null);
      return rule(O.lose_reply) ? { none: "hang" } : { status: r.status, bytes: r.bytes, replay: false };
    } catch (e) {
      settle(null);
      throw e;
    }
  }

  // GET health_path: the specification's body. Not ready: HTTP 503 with the
  // same members (the specification does not say what an unready service sends).
  health() {
    const O = this.idempotency;
    const ready = !O.never_ready && this.now() - (this.listeningSince ?? this.now()) >= O.ready_after_ms;
    return { status: ready ? 200 : 503, body: { status: ready ? "OK" : "STARTING", service_version: O.health_version ?? this.identity.service_version, signing_key_loaded: true, warmup_complete: ready } };
  }

  listen(port = 8091, host = "127.0.0.1") {
    this.listeningSince = this.now();
    this.server = http.createServer((req, res) => this.route(req, res));
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => resolve(this.server.address().port));
    });
  }
  close() {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  // Signed status (stage 1 only): the test switches in force and how many
  // HTTP requests the process has answered. The harness saves it at the start
  // and end of each boot; the verifier requires no switches outside a mock
  // record and compares the POST count with the requests the record shows.
  status() {
    return this.sign({
      ...this.identity, storage_mode: STORAGE_MODE, did: STANDIN_DID,
      test_switches: this.testSwitches, http_posts: this.counts.posts, http_gets: this.counts.gets,
      chain_events: this.events.length, chain_head_sha256: this.events.at(-1)?.event_sha256 ?? null, as_written_verdicts: this.counts.as_written_verdicts ?? 0,
    }, 300_000, this.now());
  }

  route(req, res) {
    const send = (status, obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), date: new Date(this.now()).toUTCString(), ...(this.idempotency ? { "x-service-version": this.identity.service_version } : {}) });
      res.end(text);
    };
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST") this.counts.posts += 1;
    else this.counts.gets += 1;
    if (this.idempotency && req.method === "GET" && url.pathname === this.idempotency.health_path) {
      if (this.rateLimited()) return send(429, { error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", limit_per_minute: this.rateLimit });
      const h = this.health();
      return send(h.status, h.body);
    }
    if (url.pathname === `${this.api}/sir/verdict`) {
      if (this.rateLimited()) return send(429, { error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", limit_per_minute: this.rateLimit });
      if (req.method === "GET") return send(200, this.describe());
      if (req.method !== "POST") return send(405, { error: "METHOD_NOT_ALLOWED" });
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > 65536) req.destroy();
        else chunks.push(c);
      });
      req.on("end", async () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {}
        try {
          if (this.idempotency && body?.action === undefined) {
            const r = await this.idempotentPost(body, req.headers);
            if (r.none === "cut") return req.socket.destroy();
            if (r.none === "hang" || res.destroyed) return;
            res.writeHead(r.status, {
              "content-type": "application/json", "content-length": r.bytes.length, date: new Date(this.now()).toUTCString(),
              ...(r.replay === null ? {} : { "x-idempotency-replay": String(r.replay) }), "x-service-version": this.identity.service_version, ...r.headers,
            });
            return res.end(r.bytes);
          }
          // Test option `refuse(body)`, by rule, not by time. Its answer:
          // - true or "429": an unsigned 429;
          // - "hang": no answer at all (the relay times out; no event);
          // - { late: ms }: the request is handled as usual (its event is
          //   chained) but the reply is sent only after `ms`, past the
          //   relay's deadline, to a caller that has given up;
          // - { signed: status }: a SIGNED reply with that status that is not
          //   a verdict (no `decision` in its claims), in the shape of his
          //   signed refusals, signed with the mock's keys.
          const mode = this.refuse && body ? this.refuse(body) : false;
          if (mode) {
            this.counts.refused_by_rule = (this.counts.refused_by_rule ?? 0) + 1;
            if (mode === "hang") return; // the socket stays open until the caller gives up
            if (typeof mode === "object" && Number.isInteger(mode.late)) {
              setTimeout(async () => {
                try {
                  const r = await this.handlePost(body, req.headers);
                  if (!res.writableEnded && !res.destroyed) send(r.status, r.body);
                } catch {}
              }, mode.late);
              return;
            }
            if (typeof mode === "object" && Number.isInteger(mode.signed)) {
              return send(mode.signed, this.sign({ error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", http: mode.signed, ...this.identity, storage_mode: STORAGE_MODE }, 60_000, this.now()));
            }
            return send(429, { error: "RATE_LIMITED", code: "RATE_LIMIT_EXCEEDED", limit_per_minute: this.rateLimit });
          }
          const r = await this.handlePost(body, req.headers);
          send(r.status, r.body);
        } catch (e) {
          send(500, { error: "INTERNAL", detail: String(e.message).slice(0, 200) });
        }
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/ferrum/status") return send(200, this.status());
    if (req.method === "GET" && url.pathname === `${this.api}/a2a/pass` && url.searchParams.get("format") === "raw") {
      const x = this.exportChain();
      if (this.idempotency && Buffer.byteLength(JSON.stringify(x)) > this.idempotency.export_limit_bytes) return send(413, { error: "RESPONSE_TOO_LARGE" });
      return send(200, x);
    }
    if (req.method === "GET" && url.pathname === "/.well-known/did.json") return send(200, didDocument(this.keys.edRaw, this.keys.pqRaw));
    send(404, { error: "NOT_FOUND" });
  }
}

// ---- command line ------------------------------------------------------------

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--keygen")) {
      const r = keygen({ keysFile: arg("--keys", DEFAULT_KEYS), didOut: arg("--did-out", DEFAULT_DID_OUT), force: process.argv.includes("--force") });
      console.log(`keys written to ${r.keysFile} (outside the repository)\npublic keys written to ${r.didOut}\nEd25519 public key for src/ledger/signers.rs: ${r.ed25519Hex}`);
    } else {
      const chain = arg("--chain");
      if (!chain) throw new Error("--chain <file> is required");
      const keysFile = arg("--keys", DEFAULT_KEYS);
      assertOutsideGit(keysFile);
      const rpcUrl = arg("--rpc-url", TESTNET_RPC);
      const mock = process.argv.includes("--allow-loopback-rpc");
      const rpc = new XrplClient({ rpcUrl, faucetUrl: mock ? rpcUrl : undefined, mock, label: "standin", retryBudgetMs: STANDIN_LEDGER_BUDGET_MS, tryTimeoutMs: STANDIN_TRY_TIMEOUT_MS });
      const signer = new StandinSigner({
        keys: loadKeys(keysFile), chainFile: chain, rpc, rateLimit: Number(arg("--rate-limit", 120)), rateWindowMs: Number(arg("--rate-window-ms", 60_000)),
        testSwitches: mock ? { allow_loopback_rpc: rpcUrl } : {},
      });
      const port = await signer.listen(Number(arg("--port", 8091)));
      console.log(`stand-in signer listening on 127.0.0.1:${port} (${mock ? "MOCK ledger " + rpcUrl : "XRPL Testnet"}), chain ${chain}, ${signer.events.length} events`);
    }
  } catch (e) {
    console.error(`standin_signer: ${e.message}`);
    process.exit(2);
  }
}
