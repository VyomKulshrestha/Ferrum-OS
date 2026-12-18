// The offline verifier's own XRPL Payment encoder and decoder (design
// sections 3 and 12, check 10). Written from the XRPL binary-format
// documentation; it shares no code with userland/ledger-core and is checked
// against the same xrpl-py vectors.
import crypto from "node:crypto";
import { base58xrpl, ripemd160, sha256, sha512half } from "./lib/codec.mjs";

const PREFIX_SIGN = Buffer.from("53545800", "hex"); // "STX\0"
const PREFIX_TXID = Buffer.from("54584e00", "hex"); // "TXN\0"
const AMOUNT_MAX = 10n ** 17n;
const XRP_POSITIVE = 0x4000000000000000n;

// ---- addresses -------------------------------------------------------------

export function accountIdFromAddress(address) {
  if (typeof address !== "string" || address.length < 25 || address.length > 35) throw new Error("address length");
  const raw = base58xrpl.decode(address);
  if (raw.length !== 25) throw new Error("address payload length");
  if (raw[0] !== 0) throw new Error("address version");
  const check = sha256(sha256(raw.subarray(0, 21))).subarray(0, 4);
  if (!check.equals(raw.subarray(21))) throw new Error("address checksum");
  const id = raw.subarray(1, 21);
  if (addressFromAccountId(id) !== address) throw new Error("address not canonical");
  return Buffer.from(id);
}

export function addressFromAccountId(id) {
  if (id.length !== 20) throw new Error("account id length");
  const body = Buffer.concat([Buffer.from([0]), id]);
  return base58xrpl.encode(Buffer.concat([body, sha256(sha256(body)).subarray(0, 4)]));
}

export const isClassicAddress = (text) => {
  try {
    accountIdFromAddress(text);
    return true;
  } catch {
    return false;
  }
};

export const accountIdFromPublicKey = (pub33) => ripemd160(sha256(pub33));

// ---- keys ------------------------------------------------------------------

const ED_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

export function ed25519PublicFromRaw(raw32) {
  return crypto.createPublicKey({ key: Buffer.concat([ED_SPKI, raw32]), format: "der", type: "spki" });
}
export function ed25519PrivateFromSeed(seed32) {
  return crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed32]), format: "der", type: "pkcs8" });
}
export function ed25519RawPublic(keyObject) {
  return keyObject.export({ format: "der", type: "spki" }).subarray(12);
}
// The 33-byte XRPL SigningPubKey for a 32-byte Ed25519 seed.
export function xrplPublicFromSeed(seed32) {
  const pub = ed25519RawPublic(crypto.createPublicKey(ed25519PrivateFromSeed(seed32)));
  return Buffer.concat([Buffer.from([0xed]), pub]);
}

// ---- serialization ---------------------------------------------------------

const u32 = (n) => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`u32 out of range: ${n}`);
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
function xrpAmount(drops) {
  const d = BigInt(drops);
  if (d < 0n || d > AMOUNT_MAX) throw new Error(`amount out of range: ${drops}`);
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(d | XRP_POSITIVE);
  return b;
}
const vl = (bytes) => {
  if (bytes.length > 192) throw new Error("variable length above 192 not used here");
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
};
const toId = (v) => (Buffer.isBuffer(v) ? v : accountIdFromAddress(v));

// Field IDs in canonical order (type code, then field code).
// TransactionType 12; NetworkID 21; Flags 22; Sequence 24; LastLedgerSequence
// 20 1B; Amount 61; Fee 68; SigningPubKey 73; TxnSignature 74; Account 81;
// Destination 83.
export function serializePayment(p, signature = null) {
  const pub = Buffer.from(p.signingPubKey);
  if (pub.length !== 33) throw new Error("SigningPubKey must be 33 bytes");
  const parts = [Buffer.from([0x12, 0x00, 0x00])];
  if (p.networkId !== null && p.networkId !== undefined) parts.push(Buffer.from([0x21]), u32(p.networkId));
  parts.push(Buffer.from([0x22]), u32(p.flags ?? 0));
  parts.push(Buffer.from([0x24]), u32(p.sequence));
  if (p.lastLedgerSequence !== null && p.lastLedgerSequence !== undefined) {
    parts.push(Buffer.from([0x20, 0x1b]), u32(p.lastLedgerSequence));
  }
  parts.push(Buffer.from([0x61]), xrpAmount(p.amount));
  parts.push(Buffer.from([0x68]), xrpAmount(p.fee));
  parts.push(Buffer.from([0x73]), vl(pub));
  if (signature) {
    if (signature.length !== 64) throw new Error("signature must be 64 bytes");
    parts.push(Buffer.from([0x74]), vl(signature));
  }
  parts.push(Buffer.from([0x81]), vl(toId(p.account)));
  parts.push(Buffer.from([0x83]), vl(toId(p.destination)));
  return Buffer.concat(parts);
}

export const signingBytes = (p) => Buffer.concat([PREFIX_SIGN, serializePayment(p)]);
export const paymentHash = (p) => sha256(signingBytes(p)).toString("hex");
export const txIdOfBlob = (blob) => sha512half(Buffer.concat([PREFIX_TXID, blob])).toString("hex").toUpperCase();

// Strict decoder for exactly the field set above. Throws on anything else.
export function decodePayment(blob) {
  const b = Buffer.from(blob);
  let pos = 0;
  const take = (n) => {
    if (pos + n > b.length) throw new Error("truncated transaction");
    const out = b.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  const header = (want) => {
    const got = take(want.length);
    if (!got.equals(Buffer.from(want))) throw new Error(`expected field ${Buffer.from(want).toString("hex")}, got ${got.toString("hex")}`);
  };
  const peekIs = (want) => b.subarray(pos, pos + want.length).equals(Buffer.from(want));
  const readVl = (len) => {
    const l = take(1)[0];
    if (l !== len) throw new Error(`length ${l}, expected ${len}`);
    return Buffer.from(take(len));
  };
  const readAmount = () => {
    const v = take(8).readBigUInt64BE();
    if ((v & 0x8000000000000000n) !== 0n) throw new Error("not an XRP amount");
    if ((v & XRP_POSITIVE) === 0n) throw new Error("XRP amount without the positive bit");
    const drops = v & ~XRP_POSITIVE;
    if (drops > AMOUNT_MAX) throw new Error("amount above 10^17");
    return drops;
  };
  header([0x12, 0x00, 0x00]);
  const out = { networkId: null, lastLedgerSequence: null, signature: null };
  if (peekIs([0x21])) {
    take(1);
    out.networkId = take(4).readUInt32BE();
  }
  header([0x22]);
  out.flags = take(4).readUInt32BE();
  header([0x24]);
  out.sequence = take(4).readUInt32BE();
  if (peekIs([0x20, 0x1b])) {
    take(2);
    out.lastLedgerSequence = take(4).readUInt32BE();
  }
  header([0x61]);
  out.amount = readAmount();
  header([0x68]);
  out.fee = readAmount();
  header([0x73]);
  out.signingPubKey = readVl(33);
  if (peekIs([0x74])) {
    take(1);
    out.signature = readVl(64);
  }
  header([0x81]);
  out.account = readVl(20);
  header([0x83]);
  out.destination = readVl(20);
  if (pos !== b.length) throw new Error("bytes after the Destination field");
  return out;
}

// Decode a signed blob and check everything the verifier needs (check 10):
// Ed25519 key, signature over the rebuilt signing bytes, account derived from
// the key, transaction id. Returns the decoded fields plus derived values.
export function checkSignedPayment(blob) {
  const p = decodePayment(blob);
  if (!p.signature) throw new Error("unsigned transaction");
  if (p.signingPubKey[0] !== 0xed) throw new Error("SigningPubKey is not Ed25519");
  const sb = signingBytes(p);
  const ok = crypto.verify(null, sb, ed25519PublicFromRaw(p.signingPubKey.subarray(1)), p.signature);
  if (!ok) throw new Error("Ed25519 signature does not verify over the signing bytes");
  const derived = accountIdFromPublicKey(p.signingPubKey);
  return {
    ...p,
    accountAddress: addressFromAccountId(p.account),
    destinationAddress: addressFromAccountId(p.destination),
    accountMatchesKey: derived.equals(p.account),
    paymentHash: sha256(sb).toString("hex"),
    txId: txIdOfBlob(b2(blob)),
  };
}
const b2 = (x) => Buffer.from(x);

// Sign with a 32-byte Ed25519 seed (arm A and the mock kernel only).
export function signPayment(p, seed32) {
  const pub = xrplPublicFromSeed(seed32);
  if (!pub.equals(Buffer.from(p.signingPubKey))) throw new Error("seed does not give SigningPubKey");
  const sig = crypto.sign(null, signingBytes(p), ed25519PrivateFromSeed(seed32));
  const blob = serializePayment(p, sig);
  return { signature: sig, blob, txId: txIdOfBlob(blob), paymentHash: paymentHash(p) };
}
