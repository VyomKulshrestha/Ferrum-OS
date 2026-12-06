// The signed-object envelope RelicTek uses for verdicts, receipts, signed
// errors and chain heads (design 10.3, 10.5 step 5, 12 check 6):
//   claims ... , "signature": b64url(Ed25519), "proof": { cryptosuite, kid,
//   pqc_kid, issued_at, expires_at, jcs_sha256, signed_canonical_jcs,
//   ed25519_signature, mldsa87_signature, signing_status }
// Both signatures cover the UTF-8 bytes of JCS(claims), which the reply also
// carries as proof.signed_canonical_jcs.
import crypto from "node:crypto";
import {
  MULTICODEC_ED25519,
  MULTICODEC_MLDSA87,
  decodeMultikey,
  fromBase64url,
  sha256hex,
  toBase64url,
} from "./lib/codec.mjs";
import { canonicalize } from "./jcs.mjs";
import { ed25519PublicFromRaw } from "./xrpl.mjs";

export const CRYPTOSUITE = "eddsa-jcs-2022+mldsa87-jcs-2024";
export const SIGNING_STATUS = "SIGNED_HYBRID_ED25519_MLDSA87";
const MLDSA87_SPKI = Buffer.from("30820a32300b060960864801650304031303820a2100", "hex");

export const mldsa87PublicFromRaw = (raw) =>
  crypto.createPublicKey({ key: Buffer.concat([MLDSA87_SPKI, raw]), format: "der", type: "spki" });

export function mldsaAvailable() {
  try {
    crypto.generateKeyPairSync("ml-dsa-87");
    return true;
  } catch {
    return false;
  }
}

// Pins from a DID document: the Ed25519 key of `#sir-ed25519-1` and the
// ML-DSA-87 key of `#qglove-mldsa87-1`, prefixes removed.
export function pinsFromDid(did, { edFragment = "sir-ed25519-1", pqFragment = "qglove-mldsa87-1" } = {}) {
  const find = (frag) => {
    const m = (did.verificationMethod || []).find((v) => v.id === `${did.id}#${frag}`);
    if (!m) throw new Error(`DID document has no ${frag}`);
    return m;
  };
  const ed = find(edFragment);
  const pq = find(pqFragment);
  return {
    did: did.id,
    kid: ed.id,
    pqcKid: pq.id,
    ed25519: decodeMultikey(ed.publicKeyMultibase, MULTICODEC_ED25519, 32),
    mldsa87: decodeMultikey(pq.publicKeyMultibase, MULTICODEC_MLDSA87, 2592),
  };
}

const splitEnvelope = (obj) => {
  const { signature, proof, ...claims } = obj;
  return { signature, proof, claims };
};

// Every check of 12 check 6 except the service_version/storage_mode pins,
// which the caller applies to the claims. Returns a list of failures (empty
// when the object verifies).
// `mldsa: false` (the harness's live check, stage 2) skips the ML-DSA-87
// verification only; the offline verifier calls it with the default.
export function verifyEnvelope(obj, pins, { mldsa = true } = {}) {
  const errors = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return ["not an object"];
  const { signature, proof, claims } = splitEnvelope(obj);
  if (typeof signature !== "string") errors.push("signature missing");
  if (!proof || typeof proof !== "object") return [...errors, "proof missing"];
  const text = proof.signed_canonical_jcs;
  if (typeof text !== "string") return [...errors, "proof.signed_canonical_jcs missing"];
  const bytes = Buffer.from(text, "utf8");
  if (proof.jcs_sha256 !== sha256hex(bytes)) errors.push("proof.jcs_sha256 is not SHA-256 of the signed string");
  let own;
  try {
    own = canonicalize(claims);
  } catch (e) {
    errors.push(`claims cannot be canonicalized: ${e.message}`);
  }
  if (own !== undefined && own !== text) errors.push("JCS of the claims differs from proof.signed_canonical_jcs");
  if (proof.cryptosuite !== CRYPTOSUITE) errors.push(`cryptosuite ${proof.cryptosuite}`);
  if (claims.kid !== pins.kid) errors.push(`kid ${claims.kid} is not the pinned ${pins.kid}`);
  if (proof.kid !== pins.kid) errors.push(`proof.kid ${proof.kid} is not the pinned ${pins.kid}`);
  if (proof.pqc_kid !== pins.pqcKid) errors.push(`proof.pqc_kid ${proof.pqc_kid} is not the pinned ${pins.pqcKid}`);
  if (proof.ed25519_signature !== signature) errors.push("proof.ed25519_signature differs from signature");
  try {
    if (!crypto.verify(null, bytes, ed25519PublicFromRaw(pins.ed25519), fromBase64url(signature))) {
      errors.push("Ed25519 signature does not verify");
    }
  } catch (e) {
    errors.push(`Ed25519 signature unreadable: ${e.message}`);
  }
  if (!mldsa) return errors;
  try {
    if (!crypto.verify(null, bytes, mldsa87PublicFromRaw(pins.mldsa87), fromBase64url(proof.mldsa87_signature))) {
      errors.push("ML-DSA-87 signature does not verify");
    }
  } catch (e) {
    errors.push(`ML-DSA-87 signature unreadable: ${e.message}`);
  }
  return errors;
}

// Build a signed object. `claims` keeps its member order for the JSON body;
// the signed bytes are JCS(claims).
export function signEnvelope(claims, keys, { kid, pqcKid, issuedAt, expiresAt }) {
  const text = canonicalize(claims);
  const bytes = Buffer.from(text, "utf8");
  const ed = toBase64url(crypto.sign(null, bytes, keys.ed25519Private));
  const pq = toBase64url(crypto.sign(null, bytes, keys.mldsa87Private));
  return {
    ...claims,
    signature: ed,
    proof: {
      cryptosuite: CRYPTOSUITE,
      kid,
      pqc_kid: pqcKid,
      issued_at: issuedAt,
      expires_at: expiresAt,
      jcs_sha256: sha256hex(bytes),
      signed_canonical_jcs: text,
      ed25519_signature: ed,
      mldsa87_signature: pq,
      signing_status: SIGNING_STATUS,
    },
  };
}

// The relay's test of 9.1: a body is "signed" when it is JSON with a string
// proof.signed_canonical_jcs and a string signature, whatever its status.
export const looksSigned = (body) =>
  !!body && typeof body === "object" && typeof body.signature === "string" &&
  !!body.proof && typeof body.proof === "object" && typeof body.proof.signed_canonical_jcs === "string";
