// Build src/beacon/fixture.txt (order gate design 13.3a) from drand quicknet
// rounds fetched once from two relays. Usage:
//   node scripts/beacon_fixture_build.mjs <dir with fetched JSON> [fetched-at ISO time]
// The directory holds info_<host>.json and r_<round>_<host>.json for
// api.drand.sh (v2 API) and drand.cloudflare.com (v1 API). Every round must
// agree byte for byte between the two relays, and the chain info (public key,
// genesis, period, scheme) must agree with the constants pinned in the kernel.
// Negative cases are derived from the published ones; the format is described
// at the top of the output file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = process.argv[2];
const fetchedAt = process.argv[3] || new Date().toISOString();
if (!dir) { console.error("usage: node scripts/beacon_fixture_build.mjs <dir> [fetched-at]"); process.exit(2); }

const CHAIN = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
const PK = "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a";
const HOSTS = ["api.drand.sh", "drand.cloudflare.com"];
const URLS = {
  "api.drand.sh": "https://api.drand.sh/v2/beacons/quicknet/rounds/<round>",
  "drand.cloudflare.com": `https://drand.cloudflare.com/${CHAIN}/public/<round>`,
};
const fail = (m) => { console.error(`fixture: ${m}`); process.exit(1); };
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));

for (const h of HOSTS) {
  const info = read(`info_${h}.json`);
  if (info.public_key !== PK || info.hash !== CHAIN || info.genesis_time !== 1692803367 || info.period !== 3 ||
      info.schemeID !== "bls-unchained-g1-rfc9380") fail(`chain info from ${h} does not match the pinned constants`);
}

const rounds = fs.readdirSync(dir).map((f) => /^r_(\d+)_api\.drand\.sh\.json$/.exec(f)).filter(Boolean)
  .map((m) => Number(m[1])).sort((a, b) => a - b);
if (rounds.length !== 20) fail(`expected 20 rounds, found ${rounds.length}`);
const pub = rounds.map((r) => {
  const [a, b] = HOSTS.map((h) => read(`r_${r}_${h}.json`));
  if (a.round !== r || b.round !== r) fail(`round ${r}: relay answered another round`);
  if (!/^[0-9a-f]{96}$/.test(a.signature)) fail(`round ${r}: signature is not 96 lowercase hex`);
  if (a.signature !== b.signature) fail(`round ${r}: relays disagree`);
  const rnd = crypto.createHash("sha256").update(Buffer.from(a.signature, "hex")).digest("hex");
  if (b.randomness !== rnd) fail(`round ${r}: randomness is not SHA-256(signature)`);
  return { round: r, sig: a.signature, rnd };
});

const flip = (hex, byte, bit) => {
  const b = Buffer.from(hex, "hex");
  b[byte] ^= 1 << bit;
  return b.toString("hex");
};
const cases = [];
pub.forEach((p, i) => cases.push([`p${String(i).padStart(2, "0")}`, p.round, p.sig, "valid", "published", p.rnd]));
pub.forEach((p, i) => cases.push([`w${String(i).padStart(2, "0")}`, p.round + 1, p.sig, "invalid", "wrong_round", "-"]));
pub.forEach((p, i) => {
  // Byte 0 carries the compression flags in its top three bits; bytes 1 to 47
  // are field bits. Spread the flips over both.
  const byte = (i * 7) % 48, bit = i % 8;
  cases.push([`f${String(i).padStart(2, "0")}`, p.round, flip(p.sig, byte, bit), "invalid", `flipped_bit:${byte}.${bit}`, "-"]);
});
pub.forEach((p, i) => {
  const o = pub[(i + 1) % pub.length];
  cases.push([`o${String(i).padStart(2, "0")}`, p.round, o.sig, "invalid", `other_round_sig:${o.round}`, "-"]);
});
pub.forEach((p, i) => {
  const keep = i % 2 === 0 ? 47 : (i % 4 === 1 ? 1 : 0);
  cases.push([`t${String(i).padStart(2, "0")}`, p.round, keep ? p.sig.slice(0, keep * 2) : "-", "invalid", `truncated:${keep}`, "-"]);
});

// ---- encodings and subgroup attacks (review 1: identity, flags, non-canonical
// x, points on the curve outside the prime-order subgroup). BLS12-381 G1 is
// y^2 = x^3 + 4 over Fp; the cofactor h = 3 * 11^2 * 10177^2 * 859267^2 *
// 52437899^2, so E(Fp) has points of order 3 and 11 outside the subgroup.
// For such a torsion point T, e(T, Q) = 1 for every Q of order r, so P + T
// passes the pairing equation; only the subgroup check refuses it.
const P = 0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn;
const R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
const H = 0x396c8c005555e1568c00aaab0000aaabn;
const mod = (a) => ((a % P) + P) % P;
const pow = (b, e) => { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; };
const inv = (a) => pow(a, P - 2n);
const sqrtP = (a) => { const y = pow(a, (P + 1n) / 4n); return y * y % P === mod(a) ? y : null; };
const add = (p1, p2) => {
  if (!p1) return p2; if (!p2) return p1;
  const [x1, y1] = p1, [x2, y2] = p2;
  let lam;
  if (x1 === x2) { if (mod(y1 + y2) === 0n) return null; lam = mod(3n * x1 * x1 * inv(2n * y1)); }
  else lam = mod((y2 - y1) * inv(x2 - x1));
  const x3 = mod(lam * lam - x1 - x2);
  return [x3, mod(lam * (x1 - x3) - y1)];
};
const mul = (k, pt) => { let acc = null; while (k > 0n) { if (k & 1n) acc = add(acc, pt); pt = add(pt, pt); k >>= 1n; } return acc; };
const toBytes = (x) => Buffer.from(x.toString(16).padStart(96, "0"), "hex");
const decompress = (b) => {
  const x = BigInt("0x" + Buffer.concat([Buffer.from([b[0] & 0x1f]), b.subarray(1)]).toString("hex"));
  let y = sqrtP(x * x * x + 4n);
  if ((y > P - y) !== Boolean(b[0] & 0x20)) y = P - y;
  return [x, y];
};
const compress = ([x, y]) => { const o = toBytes(x); o[0] |= 0x80; if (y > P - y) o[0] |= 0x20; return o; };
const torsion = (order, startX) => {
  for (let x = startX; ; x++) {
    const y = sqrtP(x * x * x + 4n);
    if (y === null) continue;
    // Strip every factor `order` from #E = r * h, then multiply by `order`
    // until one more step would give the identity: a point of order `order`.
    let k = R * H;
    while (k % order === 0n) k /= order;
    let t = mul(k, [x, y]);
    if (!t) continue;
    for (let n = mul(order, t); n; n = mul(order, t)) t = n;
    return { t, q: [x, y] };
  }
};
const t3 = torsion(3n, 1n), t11 = torsion(11n, 1n);
const adv = [];
let advN = 0;
const advCase = (round, buf, kind) => adv.push([`a${String(advN++).padStart(2, "0")}`, round, buf.length ? buf.toString("hex") : "-", "invalid", kind, "-"]);
const picks = pub.filter((p) => {
  const b = Buffer.from(p.sig, "hex");
  return decompress(b)[0] + P < 2n ** 381n;
}).slice(0, 4);
if (picks.length < 4) fail("fewer than 4 published signatures allow a non-canonical x + p encoding");
for (const p of picks) {
  const sig = Buffer.from(p.sig, "hex");
  const pt = decompress(sig);
  if (!compress(pt).equals(sig) || mul(R, pt) !== null) fail(`round ${p.round}: decode check failed`);
  advCase(p.round, Buffer.concat([Buffer.from([0xc0]), Buffer.alloc(47)]), "identity");
  advCase(p.round, Buffer.concat([Buffer.from([0xc0]), Buffer.alloc(46), Buffer.from([0x01])]), "infinity_flag_nonzero_x");
  advCase(p.round, Buffer.concat([Buffer.from([sig[0] & 0x7f]), sig.subarray(1)]), "compression_flag_cleared");
  advCase(p.round, Buffer.concat([Buffer.from([sig[0] | 0x40]), sig.subarray(1)]), "infinity_and_point_bits");
  advCase(p.round, Buffer.concat([Buffer.from([sig[0] ^ 0x20]), sig.subarray(1)]), "negated_point");
  const nc = toBytes(pt[0] + P); nc[0] |= sig[0] & 0xe0;
  advCase(p.round, nc, "noncanonical_x_plus_p");
  const s3 = add(pt, t3.t), s11 = add(pt, t11.t);
  if (mul(R, s3) === null || mul(R, s11) === null) fail("torsioned point landed in the subgroup");
  advCase(p.round, compress(s3), "sig_plus_torsion:3");
  advCase(p.round, compress(s11), "sig_plus_torsion:11");
  advCase(p.round, compress(t3.q), "off_subgroup_point");
}
const ctl = Buffer.from(pub[4].sig, "hex");
advCase(0, ctl, "round_zero");
advCase(18446744073709551615n, ctl, "round_max");
cases.push(...adv);

const lines = [
  "# FerrumOS drand quicknet beacon fixture, format 1 (order gate design 13.3a).",
  "# Plain ASCII, one record per line, fields separated by one space, lines end in LF.",
  "# Lines starting with '#' and empty lines are comments. Header records:",
  "#   chain <chain hash hex64>          public_key <compressed G2 hex192>",
  "#   genesis <unix s>   period <s>    scheme <drand scheme id>   dst <hash-to-curve DST>",
  "#   source <relay host> <URL template, <round> replaced by the round number>",
  "#   fetched <ISO time the rounds were fetched>",
  `# Case records (${cases.length}: 20 published rounds and ${cases.length - 20} negatives derived from them):`,
  "#   case <id> <round> <sig_hex|-> <expect> <kind> <randomness_hex64|->",
  "#   sig_hex is lowercase hex of the signature bytes as given to the verifier, normally 96",
  "#   characters (48-byte compressed G1); '-' is an empty input. expect is valid or invalid.",
  "#   kind: published (both relays returned these bytes; randomness = SHA-256(signature));",
  "#   wrong_round (a published signature under round+1); flipped_bit:<byte>.<bit> (bit 0 =",
  "#   least significant); other_round_sig:<r> (round r's signature under this round);",
  "#   truncated:<n> (the first n bytes of the published signature); identity (the point at",
  "#   infinity, 0xc0 then zeros); infinity_flag_nonzero_x; compression_flag_cleared;",
  "#   infinity_and_point_bits (flag variants); negated_point (sign bit flipped: in the subgroup, wrong",
  "#   point); noncanonical_x_plus_p (x + p in place of x); sig_plus_torsion:<k> (the published point",
  "#   plus a point of order k: on the curve, outside the subgroup; passes the pairing equation, so",
  "#   only a subgroup check refuses it); off_subgroup_point (an on-curve point outside the subgroup);",
  "#   round_zero, round_max (a published signature under round 0 and 2^64-1).",
  "# Message for round N: SHA-256(N as 8-byte big-endian). Valid iff the signature decodes to a",
  "# G1 point in the prime-order subgroup and e(sig, g2) == e(H(msg), public_key).",
  "# Built by scripts/beacon_fixture_build.mjs; checked by the kernel's `beacon fixture`",
  "# (scripts/verify_beacon.mjs) and by the host verifier with a second BLS library.",
  `chain ${CHAIN}`,
  `public_key ${PK}`,
  "genesis 1692803367",
  "period 3",
  "scheme bls-unchained-g1-rfc9380",
  "dst BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
  ...HOSTS.map((h) => `source ${h} ${URLS[h]}`),
  `fetched ${fetchedAt}`,
  ...cases.map((c) => `case ${c.join(" ")}`),
];
const out = path.join(repo, "src", "beacon", "fixture.txt");
fs.writeFileSync(out, lines.join("\n") + "\n");
const digest = crypto.createHash("sha256").update(fs.readFileSync(out)).digest("hex");
console.log(`wrote ${out}: ${cases.length} cases, sha256 ${digest}, rounds ${rounds.join(",")}`);
