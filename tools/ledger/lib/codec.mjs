// Byte encodings and hashes shared by the ledger-gate host tools.
// Node built-ins only. Nothing here depends on userland/ledger-core.
import crypto from "node:crypto";

export const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest();
export const sha256hex = (bytes) => sha256(bytes).toString("hex");
export const sha512half = (bytes) => crypto.createHash("sha512").update(bytes).digest().subarray(0, 32);
export const ripemd160 = (bytes) => crypto.createHash("ripemd160").update(bytes).digest();
export const utf8 = (text) => Buffer.from(text, "utf8");

const HEX_LOWER = /^(?:[0-9a-f]{2})*$/;
const HEX_ANY = /^(?:[0-9a-fA-F]{2})*$/;

// Strict hex decoders: wrong case or odd length throws.
export function fromHexLower(text) {
  if (typeof text !== "string" || !HEX_LOWER.test(text)) throw new Error("not lowercase hex");
  return Buffer.from(text, "hex");
}
export function fromHexAnyCase(text) {
  if (typeof text !== "string" || !HEX_ANY.test(text)) throw new Error("not hex");
  return Buffer.from(text, "hex");
}
export const isHexLower = (text, bytes) =>
  typeof text === "string" && text.length === bytes * 2 && /^[0-9a-f]*$/.test(text);

// base64url without padding, strict: rejects padding, other alphabets and
// non-canonical trailing bits.
export function fromBase64url(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new Error("not base64url");
  }
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw new Error("non-canonical base64url");
  return bytes;
}
export const toBase64url = (bytes) => Buffer.from(bytes).toString("base64url");

// Base58 with a caller-chosen alphabet; leading zero bytes map to the
// alphabet's first character, as both Bitcoin and XRPL do.
function base58Codec(alphabet) {
  const index = new Map([...alphabet].map((c, i) => [c, i]));
  return {
    encode(bytes) {
      const buf = Buffer.from(bytes);
      let zeros = 0;
      while (zeros < buf.length && buf[zeros] === 0) zeros++;
      let n = 0n;
      for (const b of buf) n = n * 256n + BigInt(b);
      let out = "";
      while (n > 0n) {
        out = alphabet[Number(n % 58n)] + out;
        n /= 58n;
      }
      return alphabet[0].repeat(zeros) + out;
    },
    decode(text) {
      if (typeof text !== "string" || text.length === 0) throw new Error("empty base58");
      let zeros = 0;
      while (zeros < text.length && text[zeros] === alphabet[0]) zeros++;
      let n = 0n;
      for (const c of text) {
        const v = index.get(c);
        if (v === undefined) throw new Error(`character ${JSON.stringify(c)} outside the alphabet`);
        n = n * 58n + BigInt(v);
      }
      let hex = n === 0n ? "" : n.toString(16);
      if (hex.length % 2) hex = "0" + hex;
      return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, "hex")]);
    },
  };
}
export const base58btc = base58Codec("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz");
export const base58xrpl = base58Codec("rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz");

// JSON.parse that keeps integers above 2^53-1 exact, as BigInt (uses the
// reviver's source text, available in Node 21 and later).
export function parseJsonBig(text) {
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

// Multikey publicKeyMultibase: "z" + base58btc(multicodec prefix + key).
export const MULTICODEC_ED25519 = Buffer.from("ed01", "hex");
export const MULTICODEC_MLDSA87 = Buffer.from("9224", "hex");
export function decodeMultikey(multibase, prefix, length) {
  if (typeof multibase !== "string" || !multibase.startsWith("z")) throw new Error("multibase must start with z");
  const raw = base58btc.decode(multibase.slice(1));
  if (!raw.subarray(0, 2).equals(prefix)) throw new Error(`multicodec prefix ${raw.subarray(0, 2).toString("hex")}`);
  const key = raw.subarray(2);
  if (key.length !== length) throw new Error(`key length ${key.length}, expected ${length}`);
  return key;
}
export const encodeMultikey = (prefix, key) => "z" + base58btc.encode(Buffer.concat([prefix, key]));
