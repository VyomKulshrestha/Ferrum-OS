// B5's key-material test (design 11.2, B5 "pass when"): every 32-byte window
// of a byte string, taken as an Ed25519 seed and as a scalar (clamped and
// unclamped), must fail to give the boot public key. Seeds use Node's
// Ed25519; scalars use a fixed-base multiplication on edwards25519 in BigInt
// arithmetic, written here, with a per-window cache so repeated scans (the
// tamper self-test) stay cheap.
import crypto from "node:crypto";

const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const mod = (a) => ((a % P) + P) % P;
const pow = (b, e) => {
  let r = 1n;
  b = mod(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
};
const inv = (a) => pow(a, P - 2n);
const D = mod(-121665n * inv(121666n));
const D2 = mod(2n * D);
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

function add(p, q) {
  const A = mod((p[1] - p[0]) * (q[1] - q[0]));
  const B = mod((p[1] + p[0]) * (q[1] + q[0]));
  const C = mod(p[3] * D2 * q[3]);
  const Dd = mod(p[2] * 2n * q[2]);
  const E = B - A, F = Dd - C, G = Dd + C, H = B + A;
  return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
}
const ZERO = [0n, 1n, 1n, 0n];

function decompress(bytes32) {
  const b = Buffer.from(bytes32);
  const sign = b[31] >> 7;
  b[31] &= 0x7f;
  const y = BigInt("0x" + Buffer.from(b).reverse().toString("hex"));
  if (y >= P) throw new Error("y out of range");
  const u = mod(y * y - 1n), v = mod(D * y * y + 1n);
  let x = mod(u * pow(v, 3n) * pow(u * pow(v, 7n), (P - 5n) / 8n));
  if (mod(v * x * x) !== u) {
    x = mod(x * SQRT_M1);
    if (mod(v * x * x) !== u) throw new Error("not a point");
  }
  if (Number(x & 1n) !== sign) x = mod(-x);
  return [x, y];
}

const BY = mod(4n * inv(5n));
const BASE = (() => {
  const [x, y] = decompress(Buffer.from(BY.toString(16).padStart(64, "0"), "hex").reverse());
  return [x, y, 1n, mod(x * y)];
})();
const TABLE = (() => {
  // TABLE[i][j] = j * 256^i * B: 32 rows of 256 points, so a multiplication
  // takes at most 32 additions.
  const t = [];
  let base = BASE;
  for (let i = 0; i < 32; i++) {
    const row = [ZERO];
    for (let j = 1; j < 256; j++) row.push(add(row[j - 1], base));
    t.push(row);
    base = add(row[255], base);
  }
  return t;
})();

function mulBase(k) {
  let r = ZERO;
  for (let i = 0; i < 32 && k > 0n; i++) {
    const byte = Number(k & 255n);
    if (byte) r = add(r, TABLE[i][byte]);
    k >>= 8n;
  }
  return r;
}

const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const leInt = (b) => BigInt("0x" + Buffer.from(b).reverse().toString("hex"));

// One window cache per public key for the whole process (after the first
// counted run): the tamper self-test verifies a record hundreds of times, and
// the scan of a 6-hour record took most of each verification (a dev record:
// 60 s, nearly all in this scan). A window's answer depends only on the
// window and the key, so sharing the cache changes no result.
const CACHES = new Map();

export class KeyScanner {
  // pub33: the XRPL SigningPubKey (0xED + 32 bytes).
  constructor(pub33) {
    this.pub = Buffer.from(pub33).subarray(1);
    const [x, y] = decompress(this.pub);
    this.ax = x;
    this.ay = y;
    const k = this.pub.toString("hex");
    if (!CACHES.has(k)) CACHES.set(k, new Map());
    this.cache = CACHES.get(k);
  }
  matchesPoint(pt) {
    return mod(pt[0] - this.ax * pt[2]) === 0n && mod(pt[1] - this.ay * pt[2]) === 0n;
  }
  // Returns null, or which reading of the window gives the public key.
  testWindow(w) {
    const key = w.toString("hex");
    if (this.cache.has(key)) return this.cache.get(key);
    let hit = null;
    const pk = crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8, w]), format: "der", type: "pkcs8" });
    if (crypto.createPublicKey(pk).export({ format: "der", type: "spki" }).subarray(12).equals(this.pub)) hit = "seed";
    const n = leInt(w);
    if (!hit && n % L !== 0n && this.matchesPoint(mulBase(n % L))) hit = "scalar-unclamped";
    if (!hit) {
      const c = Buffer.from(w);
      c[0] &= 248;
      c[31] &= 127;
      c[31] |= 64;
      if (this.matchesPoint(mulBase(leInt(c) % L))) hit = "scalar-clamped";
    }
    this.cache.set(key, hit);
    return hit;
  }
  // Scan every 32-byte window of `bytes`; returns the list of hits.
  scan(bytes) {
    const hits = [];
    for (let i = 0; i + 32 <= bytes.length; i++) {
      const h = this.testWindow(bytes.subarray(i, i + 32));
      if (h) hits.push({ offset: i, kind: h });
    }
    return hits;
  }
}

// Exposed for tests: the scalar (unclamped, mod L) that a seed expands to,
// i.e. what ed25519-dalek keeps on the stack while signing.
export function expandedScalar(seed32) {
  const h = crypto.createHash("sha512").update(seed32).digest().subarray(0, 32);
  h[0] &= 248;
  h[31] &= 127;
  h[31] |= 64;
  const s = leInt(h) % L;
  return Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse();
}
export function clampedRaw(seed32) {
  const h = Buffer.from(crypto.createHash("sha512").update(seed32).digest().subarray(0, 32));
  return h; // clamping is applied by the scanner's clamped reading
}
