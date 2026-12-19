// Payloads, encodings and numbers of the order gate (design sections 2.5, 3,
// 4 and 7.1), written by engineer J from the design document only. Shares
// no code with order-core, the relay, the witness or the harness.
import crypto from "node:crypto";

export const QUICKNET_GENESIS_S = 1_692_803_367n; // F56
export const QUICKNET_PERIOD_S = 3n; // F56
export const U64_MAX = (1n << 64n) - 1n;

export const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
export const sha256hex = (b) => sha256(b).toString("hex");
export const EMPTY_SHA256 = sha256hex(Buffer.alloc(0));

// round_start_ms(round) = (genesis + (round - 1) * 3) * 1000, checked; round 0
// has no start. Returns a BigInt or null.
export function roundStartMs(round) {
  const r = BigInt(round);
  if (r < 1n) return null;
  const v = (QUICKNET_GENESIS_S + (r - 1n) * QUICKNET_PERIOD_S) * 1000n;
  return v > U64_MAX ? null : v;
}

// round_at(t) = floor((t - genesis) / period) + 1 (F57), t in ms.
export function roundAt(unixMs) {
  const t = BigInt(unixMs);
  const g = QUICKNET_GENESIS_S * 1000n;
  if (t < g) return null;
  return (t - g) / (QUICKNET_PERIOD_S * 1000n) + 1n;
}

// Symbol table (4.1). Only BTCUSDT has filters.
export const SYMBOLS = {
  1: { name: "BTCUSDT", pd: 2, qd: 5, maxPrice: 100_000_000n, maxQty: 900_000_000n },
  2: { name: "ETHUSDT", pd: null, qd: null, maxPrice: null, maxQty: null },
};
export const SYMBOL_BY_NAME = { BTCUSDT: SYMBOLS[1], ETHUSDT: SYMBOLS[2] };
export const MIN_NOTIONAL_UNITS = 50_000_000n; // 5 USDT in 10^-7 USDT units (F21)

// fmt_fixed (4.2).
export function fmtFixed(v, d) {
  const x = BigInt(v);
  if (x < 0n) throw new Error("negative");
  const p = 10n ** BigInt(d);
  // d = 0: the integer part alone, no '.' (4.2, revision 4).
  return d === 0 ? `${x}` : `${x / p}.${(x % p).toString().padStart(d, "0")}`;
}

// parse_fixed (4.4): ^[0-9]+(\.[0-9]+)?$, digits past d decimals must be 0.
export function parseFixed(s, d) {
  if (typeof s !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
  const [ip, fp = ""] = s.split(".");
  if (/[^0]/.test(fp.slice(d))) return null;
  return BigInt(ip) * 10n ** BigInt(d) + BigInt(fp.slice(0, d).padEnd(d, "0") || "0");
}

// Client order ids (2.5).
export const CID_RE = /^(ogk|oga)-([0-9a-f]{8})-([0-9]{6})$/;
export function clientOrderId(bootKeyIdHex, seq, prefix = "ogk") {
  const n = BigInt(seq);
  if (n < 1n || n > 999_999n) throw new Error("cid seq out of range");
  return `${prefix}-${bootKeyIdHex.slice(0, 8)}-${n.toString().padStart(6, "0")}`;
}
export const cidPrefixOfBoot = (bootKeyIdHex) => `ogk-${bootKeyIdHex.slice(0, 8)}-`;

// Base64 and percent-encoding (3.4).
export const encodeStd = (bytes) => Buffer.from(bytes).toString("base64");
export const pctB64 = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");
export function unpctB64(s) {
  if (/%(?!2B|2F|3D)/.test(s)) return null;
  return s.replace(/%2B/g, "+").replace(/%2F/g, "/").replace(/%3D/g, "=");
}
export function decodeSig64(b64) {
  if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(b64)) return null;
  const b = Buffer.from(b64, "base64");
  if (b.length !== 64 || encodeStd(b) !== b64) return null;
  return b;
}

// Exact payloads (3.2), from record members.
export function newOrderPayload({ symbol, side, timeInForce, quantity, price, clientOrderId: cid, timestampMs }) {
  const s = SYMBOL_BY_NAME[symbol];
  if (!s || s.qd === null) throw new Error(`no filters for ${symbol}`);
  return (
    `symbol=${symbol}&side=${side}&type=LIMIT&timeInForce=${timeInForce}` +
    `&quantity=${fmtFixed(quantity, s.qd)}&price=${fmtFixed(price, s.pd)}` +
    `&newClientOrderId=${cid}&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH` +
    `&recvWindow=5000&timestamp=${timestampMs}`
  );
}
export const cancelPayload = ({ symbol, clientOrderId: cid, timestampMs }) =>
  `symbol=${symbol}&origClientOrderId=${cid}&recvWindow=5000&timestamp=${timestampMs}`;
export const cancelAllPayload = ({ timestampMs }) => `symbol=BTCUSDT&recvWindow=5000&timestamp=${timestampMs}`;
export const accountPayload = ({ timestampMs }) => `omitZeroBalances=true&recvWindow=5000&timestamp=${timestampMs}`;

export const signedRequest = (payload, sig64) => `${payload}&signature=${pctB64(encodeStd(sig64))}`;

export function splitSigned(q) {
  if (typeof q !== "string") return null;
  const i = q.lastIndexOf("&signature=");
  if (i < 0) return null;
  const b64 = unpctB64(q.slice(i + 11));
  if (b64 === null) return null;
  const sig = decodeSig64(b64);
  if (!sig) return null;
  return { payload: q.slice(0, i), sig };
}

export const queryPairs = (q) => q.split("&").map((kv) => {
  const i = kv.indexOf("=");
  return i < 0 ? [kv, null] : [kv.slice(0, i), kv.slice(i + 1)];
});

// Ed25519 public keys (8.2).
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const spkiDer = (pub32) => Buffer.concat([SPKI_PREFIX, Buffer.from(pub32)]);
export const spkiB64 = (pub32) => spkiDer(pub32).toString("base64");
export const bootKeyId = (pub32) => sha256hex(Buffer.from(pub32));
export const pemOf = (pub32) => `-----BEGIN PUBLIC KEY-----\n${spkiB64(pub32)}\n-----END PUBLIC KEY-----\n`;
const keyObjects = new Map();
export function pubKeyObject(pub32) {
  const k = Buffer.from(pub32).toString("hex");
  if (!keyObjects.has(k)) keyObjects.set(k, crypto.createPublicKey({ key: spkiDer(pub32), format: "der", type: "spki" }));
  return keyObjects.get(k);
}
export function ed25519Verify(pub32, msg, sig64) {
  try {
    return crypto.verify(null, Buffer.from(msg), pubKeyObject(pub32), Buffer.from(sig64));
  } catch {
    return false;
  }
}

// Kill round (plan 9.3): c + 5 + (R mod 10), R = first 8 bytes of the
// randomness of round c + 5, read as an unsigned big-endian integer
// (questions file Q5).
export function killRound(c, randomnessHex) {
  const R = BigInt("0x" + randomnessHex.slice(0, 16));
  return BigInt(c) + 5n + (R % 10n);
}

// drand quicknet message: SHA-256 of the round as 8-byte big-endian (7.3).
export function beaconMessage(round) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(round));
  return sha256(b);
}
export const BEACON_DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
