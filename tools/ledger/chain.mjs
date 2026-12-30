// RelicTek's A2A pass chain format (design 10.4) and the verifier's chain
// algorithm (design 10.5, steps 1 to 6). The stand-in signer builds its chain
// with the same functions, so stage 1 and stage 2 run one verifier path and
// only the pins change.
import { sha256hex, utf8 } from "./lib/codec.mjs";
import { canonicalize } from "./jcs.mjs";
import { verifyEnvelope } from "./envelope.mjs";

export const CHAIN_FORMAT = "RELICTEK_A2A_RAW_CHAIN_V2";
export const HASH_FORMULA =
  "sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)";
export const EVENT_MEMBERS = [
  "seq", "event_type", "severity", "trace_id", "tenant_id", "actor", "summary",
  "prev_sha256", "event_sha256", "utc_timestamp", "timestamp",
];
export const ZERO64 = "0".repeat(64);
export const RELICTEK_GENESIS = "912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8";
export const STANDIN_GENESIS = sha256hex(utf8("FERRUM-STANDIN-GENESIS-V1"));
export const HEAD_MEMBERS = [
  "did", "controller_did", "head_seq", "head_sha256", "genesis_sha256", "total_events",
  "kid", "issued_at", "expires_at", "signature", "proof",
];
export const HEAD_OPTIONAL_MEMBERS = ["service_version"];

// event_sha256 = SHA-256(UTF-8(join("|", [seq, event_type, severity, trace_id,
// tenant_id, actor, submitter_id, attempted_countersigner_id, summary,
// prev_sha256, utc_timestamp]))) with the two absent members empty.
export function eventHash(e) {
  return sha256hex(utf8([
    String(e.seq), e.event_type, e.severity, e.trace_id, e.tenant_id, e.actor, "", "",
    e.summary, e.prev_sha256, e.utc_timestamp,
  ].join("|")));
}

// ---- summary texts ---------------------------------------------------------

export const verdictSummary = ({ decision, http, reason, amount_drops, dest, payment_hash, nonce, max_ledger }) =>
  `Signed verdict decision=${decision} http=${http} reason=${reason} amount_drops=${amount_drops} dest=${dest} ` +
  `payment_hash=${payment_hash.slice(0, 16)}... nonce=${nonce} max_ledger=${max_ledger}`;

const VERDICT_SUMMARY_RE =
  /^Signed verdict decision=(\S+) http=(\d+) reason=(\S+) amount_drops=(\S+) dest=(\S+) payment_hash=([0-9a-f]{16})\.\.\. nonce=(\S+) max_ledger=(\d+)$/;
export function parseVerdictSummary(text) {
  const m = VERDICT_SUMMARY_RE.exec(text);
  if (!m) return null;
  return {
    decision: m[1], http: Number(m[2]), reason: m[3], amount_drops: m[4], dest: m[5],
    payment_hash_prefix: m[6], nonce: m[7], max_ledger: Number(m[8]),
  };
}
export const revocationSummary = (traceId, subject, at, reason) =>
  `Authenticated harness revocation ${traceId} for ${subject} at ${at}: ${reason}`;
export const restoreSummary = (traceId, subject, at, wasRevoked) =>
  `Authenticated harness restore ${traceId} for ${subject} at ${at} (was_revoked=${wasRevoked})`;

export const VERDICT_EVENT_TYPES = {
  200: { event_type: "SWARM_EXECUTION_ALLOWED_HTTP_200", severity: "INFO" },
  423: { event_type: "LINEAGE_REVOKED_CASCADE_HTTP_423", severity: "WARN" },
  // Seen on RelicTek 2.3.0 in dry run 5 (4 December 2026, event 75); service
  // 2.1.0 named it INITIAL_REFUSAL_HTTP_403.
  403: { event_type: "POLICY_DENY_VERDICT_HTTP_403", severity: "WARN" },
};
export const REVOCATION_EVENT = { event_type: "SLOQ_CASCADE_REVOCATION_ISSUED", severity: "CRITICAL_CAPTAIN_REVIEW_REQUIRED" };
export const RESTORE_EVENT = { event_type: "SLOQ_SUBJECT_RESTORED", severity: "INFO" };

// Append one event to `events` (in place) and return it, members in order.
export function appendEvent(events, { event_type, severity, trace_id, tenant_id, actor, summary, utc_timestamp }) {
  const prev = events[events.length - 1];
  const e = {
    seq: events.length + 1,
    event_type, severity, trace_id, tenant_id, actor, summary,
    prev_sha256: prev ? prev.event_sha256 : ZERO64,
    event_sha256: "",
    utc_timestamp,
    timestamp: utc_timestamp,
  };
  e.event_sha256 = eventHash(e);
  events.push(e);
  return e;
}

export function genesisEvent({ actor, summary, utc_timestamp, genesis = STANDIN_GENESIS }) {
  return {
    seq: 1, event_type: "GENESIS_ANCHOR", severity: "INFO", trace_id: "SIR-TRC-GENESIS", tenant_id: "system",
    actor, summary, prev_sha256: ZERO64, event_sha256: genesis, utc_timestamp, timestamp: utc_timestamp,
  };
}

// ---- verification (10.5 steps 1 to 6) --------------------------------------

// Each failure is "CODE: text"; codes let tests tell failures apart.
// pins: { format, genesis, ed25519, mldsa87, kid, pqcKid, genesisType }.
// genesisType: the event_type event 1 has to have; GENESIS_ANCHOR if absent, null
// for none (stage 3 while the type is not pinned: the hash and the place decide).
// previousEvents: the previous boot's events, for step 6 (or null).
export function verifySignerChain(exp, pins, previousEvents = null) {
  const errors = [];
  const err = (code, text) => errors.push(`${code}: ${text}`);
  if (!exp || typeof exp !== "object") return ["EXPORT: not an object"];
  // Step 1.
  if (exp.format !== pins.format) err("FORMAT", `format ${JSON.stringify(exp.format)} is not ${pins.format}`);
  if (exp.hash_formula !== HASH_FORMULA) err("HASH_FORMULA", "hash_formula differs from the pinned text");
  const events = exp.events;
  if (!Array.isArray(events) || events.length === 0) return [...errors, "EVENTS: no events"];
  // Step 2.
  events.forEach((e, i) => {
    if (!e || typeof e !== "object") return err("MEMBERS", `event ${i + 1} is not an object`);
    const keys = Object.keys(e);
    if (keys.length !== EVENT_MEMBERS.length || keys.some((k, j) => k !== EVENT_MEMBERS[j])) {
      err("MEMBERS", `event ${i + 1} members ${keys.join(",")}`);
    }
    if (e.seq !== i + 1) err("SEQ", `event at position ${i + 1} has seq ${e.seq}`);
    for (const k of EVENT_MEMBERS.filter((k) => k !== "seq")) {
      if (typeof e[k] !== "string") err("MEMBERS", `event ${i + 1} member ${k} is not a string`);
    }
  });
  // Step 3: genesis, pinned and not skipped.
  const g = events[0];
  const type = pins.genesisType === undefined ? "GENESIS_ANCHOR" : pins.genesisType;
  if (type !== null && g.event_type !== type) err("GENESIS", `event 1 type ${g.event_type}`);
  if (g.prev_sha256 !== ZERO64) err("GENESIS", "event 1 prev_sha256 is not 64 zeros");
  if (g.event_sha256 !== pins.genesis) err("GENESIS_PIN", `event 1 hash ${g.event_sha256} is not the pinned genesis ${pins.genesis}`);
  const head = exp.signed_head;
  if (!head || typeof head !== "object") return [...errors, "HEAD: signed_head missing"];
  if (head.genesis_sha256 !== g.event_sha256) err("HEAD_GENESIS", "signed_head.genesis_sha256 differs from event 1's hash");
  // Step 4.
  for (let i = 1; i < events.length; i++) {
    const e = events[i];
    if (e.event_sha256 !== eventHash(e)) err("EVENT_HASH", `event ${i + 1} hash does not recompute`);
    if (e.prev_sha256 !== events[i - 1].event_sha256) err("PREV_LINK", `event ${i + 1} prev_sha256 does not link`);
  }
  // Step 5: the signed head.
  const headKeys = Object.keys(head);
  const allowedHeadKeys = new Set([...HEAD_MEMBERS, ...HEAD_OPTIONAL_MEMBERS]);
  if (HEAD_MEMBERS.some((k) => !headKeys.includes(k)) || headKeys.some((k) => !allowedHeadKeys.has(k))) {
    err("HEAD_MEMBERS", `signed_head members ${headKeys.join(",")}`);
  }
  if (head.service_version !== undefined) {
    if (typeof head.service_version !== "string") {
      err("HEAD_VERSION", "signed_head.service_version is not a string");
    } else {
      if (exp.service_version !== undefined && head.service_version !== exp.service_version) {
        err("HEAD_VERSION", `signed_head.service_version ${head.service_version} differs from export ${exp.service_version}`);
      }
      if (pins.serviceVersion && head.service_version !== pins.serviceVersion) {
        err("HEAD_VERSION", `signed_head.service_version ${head.service_version} is not the pinned ${pins.serviceVersion}`);
      }
    }
  }
  for (const e of verifyEnvelope(head, pins)) err("HEAD_SIGNATURE", e);
  const last = events[events.length - 1];
  if (head.head_seq !== last.seq) err("HEAD_SEQ", `head_seq ${head.head_seq} but the last event has seq ${last.seq}`);
  if (head.total_events !== events.length) err("HEAD_COUNT", `total_events ${head.total_events} but ${events.length} events`);
  if (head.head_sha256 !== last.event_sha256) err("HEAD_HASH", "head_sha256 is not the last event's hash");
  if (head.did !== exp.did || head.controller_did !== exp.controller_did) err("HEAD_DID", "head did or controller_did differs from the export");
  // Step 6.
  if (previousEvents) {
    if (previousEvents.length > events.length) err("PREFIX", "previous export is longer than this one");
    for (let i = 0; i < Math.min(previousEvents.length, events.length); i++) {
      if (canonicalize(previousEvents[i]) !== canonicalize(events[i])) {
        err("PREFIX", `event ${i + 1} differs from the previous boot's export`);
        break;
      }
    }
  }
  return errors;
}
