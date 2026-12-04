// Offline verifier against real data: the 42 XRPL vectors, every real signed
// RelicTek reply in the hand-off data, RelicTek's chain export and broken
// copies of it. The RelicTek files are not in the repository; set
// LEDGER_SELFTEST_DATA to the folder that holds them (default: the
// coordinator's hand-off folder). Tests that need them skip without them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonBig, sha256hex } from "../lib/codec.mjs";
import { checkSignedPayment, serializePayment, signingBytes, txIdOfBlob, isClassicAddress } from "../xrpl.mjs";
import { pinsFromDid, verifyEnvelope } from "../envelope.mjs";
import { CHAIN_FORMAT, RELICTEK_GENESIS, verifySignerChain } from "../chain.mjs";
import { parseSubset } from "../json_subset.mjs";
import { canonicalize } from "../jcs.mjs";
import { parseRecordLine, recordBody, recordHash, recordLine } from "../kernel_lines.mjs";
import { DEFAULT_SELFTEST_DATA } from "../verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const DATA = DEFAULT_SELFTEST_DATA;
const DRY4 = [path.join(DATA, "relictek_dryrun4_2026-12-04.jsonl"), path.join(process.env.USERPROFILE || "", "Downloads", "relictek_dryrun4_2026-12-04.jsonl")].find((f) => fs.existsSync(f));
const have = fs.existsSync(path.join(DATA, "relictek_did.json"));
const skip = have ? false : `RelicTek hand-off data not found in ${DATA}`;
const load = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8"));
const pins = () => pinsFromDid(load("relictek_did.json"));

test("the verifier's own encoder reproduces all 42 payment vectors byte for byte", () => {
  const v = parseJsonBig(fs.readFileSync(path.join(REPO, "userland", "ledger-core", "vectors", "xrpl_vectors.json"), "utf8"));
  assert.equal(v.payments.length, 42);
  let ok = 0;
  for (const p of v.payments) {
    const pay = { account: p.account, destination: p.destination, amount: BigInt(p.amount), fee: BigInt(p.fee), sequence: p.sequence, flags: p.flags,
      lastLedgerSequence: p.last_ledger_sequence, networkId: p.network_id, signingPubKey: Buffer.from(p.public_key, "hex") };
    assert.equal(serializePayment(pay).toString("hex"), p.unsigned, p.name);
    assert.equal(signingBytes(pay).toString("hex"), p.signing_bytes, p.name);
    const blob = serializePayment(pay, Buffer.from(p.signature, "hex"));
    assert.equal(blob.toString("hex").toUpperCase(), p.signed_blob.toUpperCase(), p.name);
    assert.equal(txIdOfBlob(blob), p.tx_id, p.name);
    const c = checkSignedPayment(blob);
    assert.equal(c.paymentHash, p.payment_hash, p.name);
    ok++;
  }
  assert.equal(ok, 42);
  for (const a of v.addresses) assert.ok(isClassicAddress(a.address));
  for (const a of v.bad_addresses) assert.equal(isClassicAddress(a.address), false, a.reason);
});

test("a changed byte in a signed transaction blob fails", () => {
  const v = parseJsonBig(fs.readFileSync(path.join(REPO, "userland", "ledger-core", "vectors", "xrpl_vectors.json"), "utf8"));
  const blob = Buffer.from(v.payments[3].signed_blob, "hex");
  blob[25] ^= 1;
  assert.throws(() => checkSignedPayment(blob));
});

test("every real signed RelicTek reply verifies, 400 and 401 included, and one changed byte fails", { skip }, () => {
  const p = pins();
  const replies = Object.entries(load("relictek_sample_replies.json")).map(([k, s]) => [k, s.response, s.http_status]);
  if (DRY4) for (const r of fs.readFileSync(DRY4, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) replies.push([`dryrun4 ${r.label}`, r.response, r.status]);
  const statuses = new Set();
  for (const [name, body, status] of replies) {
    assert.deepEqual(verifyEnvelope(body, p), [], name);
    statuses.add(status);
    // One changed byte inside the signed string.
    const s = body.proof.signed_canonical_jcs;
    const i = s.indexOf('"', 20) + 1;
    const changed = structuredClone(body);
    changed.proof.signed_canonical_jcs = s.slice(0, i) + (s[i] === "a" ? "b" : "a") + s.slice(i + 1);
    assert.ok(verifyEnvelope(changed, p).length > 0, `${name}: changed signed string still verifies`);
    // One changed character of the Ed25519 signature.
    const sig = structuredClone(body);
    sig.signature = (sig.signature[0] === "A" ? "B" : "A") + sig.signature.slice(1);
    assert.ok(verifyEnvelope(sig, p).some((e) => /Ed25519/.test(e) || /differs/.test(e)), name);
    // One changed character of the ML-DSA-87 signature.
    const pq = structuredClone(body);
    pq.proof.mldsa87_signature = (pq.proof.mldsa87_signature[5] === "A" ? pq.proof.mldsa87_signature.slice(0, 5) + "B" : pq.proof.mldsa87_signature.slice(0, 5) + "A") + pq.proof.mldsa87_signature.slice(6);
    assert.ok(verifyEnvelope(pq, p).some((e) => /ML-DSA-87/.test(e)), name);
  }
  assert.ok(replies.length >= (DRY4 ? 59 : 7));
  for (const s of [200, 400, 401, 423]) assert.ok(statuses.has(s), `status ${s} covered`);
});

test("every signed string parses under the JSON subset of 6.3", { skip }, () => {
  for (const s of Object.values(load("relictek_sample_replies.json"))) {
    const v = parseSubset(Buffer.from(s.response.proof.signed_canonical_jcs));
    assert.equal(canonicalize(v), s.response.proof.signed_canonical_jcs);
  }
});

test("RelicTek's export passes 10.5 with the genesis pinned; broken copies fail with distinct codes", { skip }, () => {
  const p = { ...pins(), format: CHAIN_FORMAT, genesis: RELICTEK_GENESIS };
  const exp = load("relictek_chain_export_2026-12-04.json");
  assert.deepEqual(verifySignerChain(exp, p), []);
  const codes = (errs) => new Set(errs.map((e) => e.split(":")[0]));

  const lastRemoved = structuredClone(exp);
  lastRemoved.events.pop();
  const c1 = codes(verifySignerChain(lastRemoved, p));
  assert.ok(c1.has("HEAD_SEQ") && c1.has("HEAD_COUNT") && c1.has("HEAD_HASH"), [...c1].join());
  assert.ok(!c1.has("EVENT_HASH"));

  const middle = structuredClone(exp);
  middle.events[36].summary = middle.events[36].summary.replace("amount_drops=", "amount_drops=1");
  const c2 = codes(verifySignerChain(middle, p));
  assert.deepEqual([...c2], ["EVENT_HASH"]);

  const linkBroken = structuredClone(exp);
  linkBroken.events[36].prev_sha256 = "0".repeat(64);
  assert.ok(codes(verifySignerChain(linkBroken, p)).has("EVENT_HASH"));

  const genesis = structuredClone(exp);
  genesis.events[0].event_sha256 = "1" + genesis.events[0].event_sha256.slice(1);
  const c3 = codes(verifySignerChain(genesis, p));
  assert.ok(c3.has("GENESIS_PIN") && c3.has("HEAD_GENESIS") && c3.has("PREV_LINK"), [...c3].join());

  // The genesis is checked against the pin, not skipped: a chain whose
  // genesis carries the formula hash instead of the pinned value fails.
  const pinWrong = verifySignerChain(exp, { ...p, genesis: "ab".repeat(32) });
  assert.deepEqual([...codes(pinWrong)], ["GENESIS_PIN"]);

  const head = structuredClone(exp);
  head.signed_head.head_sha256 = exp.events[72].event_sha256;
  const c4 = codes(verifySignerChain(head, p));
  assert.ok(c4.has("HEAD_SIGNATURE") && c4.has("HEAD_HASH"), [...c4].join());

  const headPq = structuredClone(exp);
  const s = headPq.signed_head.proof.mldsa87_signature;
  headPq.signed_head.proof.mldsa87_signature = s.slice(0, 10) + (s[10] === "A" ? "B" : "A") + s.slice(11);
  assert.ok(verifySignerChain(headPq, p).some((e) => /ML-DSA-87/.test(e)));

  const prefix = structuredClone(exp);
  const prev = structuredClone(exp.events.slice(0, 40));
  prev[20].actor = "someone-else";
  assert.ok(codes(verifySignerChain(prefix, p, prev)).has("PREFIX"));
  assert.deepEqual(verifySignerChain(exp, p, exp.events.slice(0, 40)), []);
});

test("record hashing matches Engineer A's fixed example (userland/ledger-core/tests/records.rs)", () => {
  const r = {
    seq: 12, prev_sha256: "a".repeat(64), kernel_build: "0123456789abcdef0123456789abcdef01234567", boot_key_id: "b".repeat(64), pid: 7,
    process_name: "ledger-agent", capability: "ledger:sign", payment_sha256: "c".repeat(64), nonce: "d".repeat(32), verdict_sha256: "e".repeat(64),
    local_decision: "signed", reason_code: "SIGNED", rtc_utc: "2026-12-10T09:14:03Z", kernel_tick: 512334,
  };
  assert.equal(recordHash(recordBody(r)), "981db7d9ea83189e5461888014cdce5ff11d053b536ecd0edbb2fd6f3cb67f5f");
  const { line } = recordLine(r);
  assert.equal(parseRecordLine(line).ok, true);
  assert.equal(parseRecordLine(line.replace('"pid":7', '"pid":8')).ok, false);
  const odd = recordLine({ ...r, process_name: Buffer.from('a b"\\\x01\xff', "latin1") }).line;
  assert.ok(odd.includes('"process_name":"a\\u0020b\\u0022\\u005c\\u0001\\u00ff"'));
  assert.equal(parseRecordLine(odd).ok, true);
});

test("JSON subset reader: the rules of 6.3", () => {
  const bad = ['{"a":1} ', '{"a":-0}', '{"a":1.5}', '{"a":1e3}', '{"a":"\\u0000"}', '{"a":"\\ud800"}', '{"a":1,"a":2}', '{"a":"x","\\u0061":1}',
    '[1]', '{"a":9007199254740992}', '{"a":01}', '{"a":"\u0001"}', `{"a":${"[".repeat(8)}${"]".repeat(8)}}`];
  for (const b of bad) assert.throws(() => parseSubset(Buffer.from(b)), undefined, b);
  assert.deepEqual(parseSubset(Buffer.from('{"a":-9007199254740991,"b":[true,false,null],"c":"\\ud83d\\ude00\\/"}')), { a: -9007199254740991, b: [true, false, null], c: "\u{1f600}/" });
  assert.doesNotThrow(() => parseSubset(Buffer.from(`{"a":${"[".repeat(7)}${"]".repeat(7)}}`)));
  assert.throws(() => parseSubset(Buffer.alloc(4097, 0x20)));
});

test("SHA-256 sanity of the stand-in genesis constant", () => {
  assert.equal(sha256hex(Buffer.from("FERRUM-STANDIN-GENESIS-V1")).length, 64);
});
