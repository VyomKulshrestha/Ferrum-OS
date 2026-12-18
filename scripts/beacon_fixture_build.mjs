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

const lines = [
  "# FerrumOS drand quicknet beacon fixture, format 1 (order gate design 13.3a).",
  "# Plain ASCII, one record per line, fields separated by one space, lines end in LF.",
  "# Lines starting with '#' and empty lines are comments. Header records:",
  "#   chain <chain hash hex64>          public_key <compressed G2 hex192>",
  "#   genesis <unix s>   period <s>    scheme <drand scheme id>   dst <hash-to-curve DST>",
  "#   source <relay host> <URL template, <round> replaced by the round number>",
  "#   fetched <ISO time the rounds were fetched>",
  "# Case records (100: 20 published rounds and 80 negatives derived from them):",
  "#   case <id> <round> <sig_hex|-> <expect> <kind> <randomness_hex64|->",
  "#   sig_hex is lowercase hex of the signature bytes as given to the verifier, normally 96",
  "#   characters (48-byte compressed G1); '-' is an empty input. expect is valid or invalid.",
  "#   kind: published (both relays returned these bytes; randomness = SHA-256(signature));",
  "#   wrong_round (a published signature under round+1); flipped_bit:<byte>.<bit> (bit 0 =",
  "#   least significant); other_round_sig:<r> (round r's signature under this round);",
  "#   truncated:<n> (the first n bytes of the published signature).",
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
console.log(`wrote ${out}: ${cases.length} cases, rounds ${rounds.join(",")}`);
