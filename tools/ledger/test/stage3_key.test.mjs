// The stage 3 idempotency key and the intent digest (amendment 4.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KEY_RE, deriveKey, intentSha256 } from "../idempotency.mjs";

// The amendment's test vector.
const V = {
  runId: "example-0a1b2c", boot: 1, source: "relay", line: 42, subject: "ferrum-s3-example-0a1b2c-agent",
  paymentHash: "1".repeat(64), nonce: "2".repeat(32), amountDrops: "1000", destination: "rrrrrrrrrrrrrrrrrrrrrhoLvTp",
};
const bodyOf = (f) => ({ mode: "testnet", payment_hash: f.paymentHash, nonce: f.nonce, subject: f.subject, destination: f.destination, amount_drops: f.amountDrops });

test("the amendment's vector: key and intent digest", () => {
  assert.equal(deriveKey(V), "03fdc006-b1c1-499f-9826-f0a2c1494f21");
  assert.equal(intentSha256(bodyOf(V)), "39e84441188a49f0726569e76cb12e3781ec0707feb9674a2ef9b532b64c5bef");
});

test("the intent digest does not depend on the order of the members", () => {
  const b = bodyOf(V);
  assert.equal(intentSha256(Object.fromEntries(Object.entries(b).reverse())), intentSha256(b));
  assert.notEqual(intentSha256({ ...b, amount_drops: "2000" }), intentSha256(b));
  assert.notEqual(intentSha256({ ...b, force_rule: "deny" }), intentSha256(b));
});

test("10,000 keys have the specification's form and are all different", () => {
  const seen = new Set();
  for (let line = 1; line <= 10_000; line++) {
    const k = deriveKey({ ...V, line });
    assert.match(k, KEY_RE);
    seen.add(k);
  }
  assert.equal(seen.size, 10_000);
});

test("a change of any one field changes the key", () => {
  const changed = {
    runId: "example-0a1b2d", boot: 2, source: "arm_a", line: 43, subject: "ferrum-s3-example-0a1b2c-agent-arma",
    paymentHash: `${"1".repeat(63)}2`, nonce: `${"2".repeat(31)}3`, amountDrops: "1001", destination: "rrrrrrrrrrrrrrrrrrrrBZbvji",
  };
  assert.deepEqual(Object.keys(changed).sort(), Object.keys(V).sort());
  const keys = new Set([deriveKey(V)]);
  for (const [k, v] of Object.entries(changed)) keys.add(deriveKey({ ...V, [k]: v }));
  assert.equal(keys.size, 1 + Object.keys(V).length);
});

test("S1's three requests, one nonce on three lines, get three keys", () => {
  assert.equal(new Set([7, 8, 9].map((line) => deriveKey({ ...V, line }))).size, 3);
});

test("C15 form (b): 01000 and 1000 get different keys", () => {
  assert.notEqual(deriveKey({ ...V, amountDrops: "01000" }), deriveKey(V));
});

test("a missing or empty field, a field holding |, a number for a text and an unknown source throw", () => {
  for (const k of Object.keys(V)) {
    const { [k]: _gone, ...rest } = V;
    assert.throws(() => deriveKey(rest), /deriveKey/, k);
    assert.throws(() => deriveKey({ ...V, [k]: "" }), /deriveKey/, k);
    assert.throws(() => deriveKey({ ...V, [k]: null }), /deriveKey/, k);
  }
  for (const k of ["runId", "subject", "paymentHash", "nonce", "amountDrops", "destination"]) assert.throws(() => deriveKey({ ...V, [k]: "a|b" }), /holds "\|"/, k);
  assert.throws(() => deriveKey({ ...V, amountDrops: 1000 }), /amountDrops/);
  for (const line of [0, -1, 1.5, "42"]) assert.throws(() => deriveKey({ ...V, line }), /line/);
  assert.throws(() => deriveKey({ ...V, source: "harness" }), /source/);
  assert.throws(() => deriveKey(), /deriveKey/);
});

test("the pattern refuses upper case, another version and another variant", () => {
  const k = deriveKey(V);
  assert.doesNotMatch(k.toUpperCase(), KEY_RE);
  assert.doesNotMatch(`${k.slice(0, 14)}1${k.slice(15)}`, KEY_RE);
  assert.doesNotMatch(`${k.slice(0, 19)}7${k.slice(20)}`, KEY_RE);
  assert.doesNotMatch(`${k}\n`, KEY_RE);
});
