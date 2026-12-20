// Key scan (design 13.2 check 13): every 32-byte window of every file, and of
// every hex or base64 run decoded from a text file, is tried as an Ed25519
// seed; the derived public key must not be any boot's `pub`, the witness
// key's or arm A's. Results are cached per window and per file SHA-256 so the
// tamper self-test rescans only changed files (13.4, R1-16).
import crypto from "node:crypto";
import { sha256hex } from "./payload.mjs";

const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
export const WINDOW_CACHE_MAX = 500_000;
const WINDOW_CACHE = new Map(); // window hex -> derived public key hex
const FILE_CACHE = new Map(); // `${file sha}|${targets}` -> hits

export function derivePubFull(seed32) {
  const pk = crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed32]), format: "der", type: "pkcs8" });
  return crypto.createPublicKey(pk).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
}
// Cached by window; the cache keeps the first 12 hex digits of the derived
// key only (memory), and a prefix hit is confirmed with a full derivation.
function derivePrefix(seed32) {
  const k = seed32.toString("latin1");
  let v = WINDOW_CACHE.get(k);
  if (v === undefined) {
    v = derivePubFull(seed32).slice(0, 12);
    if (WINDOW_CACHE.size >= WINDOW_CACHE_MAX) WINDOW_CACHE.clear();
    WINDOW_CACHE.set(k, v);
  }
  return v;
}

// Byte strings to scan in one file: the raw bytes, plus hex runs (>= 64
// digits) and base64 runs (>= 43 characters) decoded.
export function sources(buf) {
  const out = [{ how: "raw", bytes: buf }];
  const text = buf.toString("latin1");
  for (const m of text.matchAll(/[0-9a-fA-F]{64,}/g)) {
    const h = m[0].length % 2 ? m[0].slice(0, -1) : m[0];
    out.push({ how: `hex@${m.index}`, bytes: Buffer.from(h, "hex") });
  }
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{43,}={0,2}/g)) {
    const s = m[0].replace(/-/g, "+").replace(/_/g, "/");
    const b = Buffer.from(s, "base64");
    if (b.length >= 32) out.push({ how: `b64@${m.index}`, bytes: b });
  }
  return out;
}

// targets: Map pubHex -> label. Returns [{ how, offset, label }].
export function scanFile(buf, targets) {
  const key = `${sha256hex(buf)}|${[...targets.keys()].sort().join(",")}`;
  if (FILE_CACHE.has(key)) return FILE_CACHE.get(key);
  const hits = [];
  const prefixes = new Set([...targets.keys()].map((t) => t.slice(0, 12)));
  for (const src of sources(buf)) {
    const b = src.bytes;
    for (let i = 0; i + 32 <= b.length; i++) {
      const w = b.subarray(i, i + 32);
      if (!prefixes.has(derivePrefix(w))) continue;
      const p = derivePubFull(w);
      if (targets.has(p)) hits.push({ how: src.how, offset: i, label: targets.get(p) });
    }
  }
  FILE_CACHE.set(key, hits);
  return hits;
}
