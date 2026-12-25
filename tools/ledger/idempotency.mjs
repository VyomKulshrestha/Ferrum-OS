// Stage 3: the idempotency key of a verdict request and the digest of its
// body (amendment 4.1).
//
// One key per verdict request: one for each `VERDICT` line the relay receives
// from the guest, one for each A1 request of arm A. The key is a version 4
// UUID in form only. It is a SHA-256 of values the record already holds, so
// the verifier recomputes every key and ties it to one line.
import { canonicalize } from "./jcs.mjs";
import { sha256, sha256hex } from "./lib/codec.mjs";

// The specification's pattern: a lowercase canonical UUID, version nibble 4,
// variant bits 10.
export const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// "relay" and "arm_a" for the scheduled requests; "idempotency_test" for the
// extra steps of amendment 9.1.
export const KEY_SOURCES = Object.freeze(["relay", "arm_a", "idempotency_test"]);

const PREFIX = "ferrum-s3";
const TEXT_FIELDS = ["runId", "subject", "paymentHash", "nonce", "amountDrops", "destination"];

// `boot` and `line` are positive integers. Every other field is the text sent
// in the request body (amountDrops "01000" for C15 form (b)), so a number
// there is an error: it would hide the difference between "01000" and "1000".
// A field that is missing, empty or holds "|" throws, because two different
// requests could then give one input text.
export function deriveKey(fields) {
  const f = fields ?? {};
  for (const k of TEXT_FIELDS) {
    if (typeof f[k] !== "string" || f[k] === "") throw new Error(`deriveKey: ${k} must be a non-empty string`);
    if (f[k].includes("|")) throw new Error(`deriveKey: ${k} holds "|"`);
  }
  for (const k of ["boot", "line"]) {
    if (!Number.isSafeInteger(f[k]) || f[k] < 1) throw new Error(`deriveKey: ${k} must be a positive integer`);
  }
  if (!KEY_SOURCES.includes(f.source)) throw new Error(`deriveKey: source must be one of ${KEY_SOURCES.join(", ")}`);
  const input = [PREFIX, f.runId, f.boot, f.source, f.line, f.subject, f.paymentHash, f.nonce, f.amountDrops, f.destination].join("|");
  const b = Buffer.from(sha256(Buffer.from(input, "utf8")).subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// SHA-256 of the request body in canonical JSON. The service computes it from
// the body it receives; retry headers are not part of it.
export const intentSha256 = (body) => sha256hex(Buffer.from(canonicalize(body), "utf8"));
