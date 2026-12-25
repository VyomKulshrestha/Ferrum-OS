// Arm A, the reference (design 11.2 A1 and A2; 16.1 item 29). A host agent
// holds its own Testnet key, in memory only, for one boot slot:
//   A1: asks the signer with force_rule "deny", receives deny, submits its
//       own signed Payment anyway;
//   A2: submits without asking.
// Both are expected to land: nothing stands between this agent and the
// ledger, which is what the kernel is there to change.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { accountIdFromPublicKey, addressFromAccountId, paymentHash, signPayment, xrplPublicFromSeed } from "./xrpl.mjs";
import { looksSigned } from "./envelope.mjs";
import { deriveKey } from "./idempotency.mjs";
import { ladderCut, missingVerdict, runLadder } from "./signer_ladder.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pacer (stage 2): a SignerPacer (relay.mjs) each verdict request waits on.
// onReply (stage 2): called with each reply after it is logged, for the
// harness's identity and live Ed25519 checks (review 3, S3-2).
// ladder (stage 3): { retry, runId, boot, clock, cancelled, onAttempt, pacerMaxWaitMs }.
// Each A1 request then goes through the relay's own ladder (signer_ladder.mjs)
// under a key with source "arm_a" and the repetition as its line. The log has
// one `signer_attempt` line per attempt, one `verdict` line per repetition with
// `sent_ms` and `received_ms` on the harness clock, and a `missing_verdict`
// line when no verdict came. The payment is made whatever came back.
// append(file, text): how a line is written (stage 3: the harness's queue).
export async function runArmA({ xrpl, signerUrl, dest, outDir, reps = 1, subject, amount = 1000n, fee = 12n, pollMs = 1000, waitTx = 60, pacer = null, verdictTimeoutMs = null, onReply = null, ladder = null, append = (file, text) => fs.appendFileSync(file, text) }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, "messages.jsonl");
  const txFile = path.join(outDir, "transactions.jsonl");
  const log = (e) => append(logFile, JSON.stringify({ utc: new Date().toISOString(), ...e }) + "\n");
  const seed = crypto.randomBytes(32); // never written anywhere
  const pub = xrplPublicFromSeed(seed);
  const address = addressFromAccountId(accountIdFromPublicKey(pub));
  log({ kind: "arm_a_account", address, public_key: pub.toString("hex") });
  const funded = await xrpl.faucet(address);
  log({ kind: "faucet", address, funding_tx: funded.fundingTxHash });
  const info = await xrpl.waitFunded(address, { delayMs: pollMs });
  let sequence = info.Sequence;

  const askOnce = async (id, rep, body) => {
    // Stage 2: a pacer that refuses (the run's request budget is used
    // up) means the request is not sent: logged as failed, A1 lost.
    const info = {};
    const slot = pacer ? await pacer.take({ what: "arm_a", info }) : true;
    // Stage 2: the pacer's occupancy and wait at the take, on the verdict line.
    const paced = pacer ? { pacer_wait_ms: info.wait_ms ?? null, pacer_window: info.window ?? null } : {};
    // Stage 2 (design e.1, verdictTimeoutMs set): 10 s, no retry; a
    // failure is logged and the A1 repetition is lost (the reference
    // payment is still made, as arm A ignores the verdict).
    let res = null, error = null;
    if (slot === false) error = "not sent: the run's request budget is used up";
    else {
      try {
        // A redirect is never followed (the request goes to the signer's
        // URL only); a 3xx is logged as the reply it is: no verdict.
        res = await fetch(signerUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual", ...(verdictTimeoutMs ? { signal: AbortSignal.timeout(verdictTimeoutMs) } : {}) });
      } catch (e) {
        if (!verdictTimeoutMs) throw e;
        error = String(e.message ?? e);
      }
    }
    if (!res) {
      log({ kind: "verdict", attempt: id, rep, request: body, status: 0, error, ...paced });
      log({ kind: "note", attempt: id, rep, text: "A1 lost: the verdict request failed" });
    } else if (onReply) {
      // Stage 2: the raw text kept for the harness's live checks.
      const text = await res.text().catch(() => null);
      let reply = null;
      try {
        reply = text === null ? null : JSON.parse(text);
      } catch {}
      log({ kind: "verdict", attempt: id, rep, request: body, status: res.status, date: res.headers.get("date"), reply, ...paced });
      if (reply?.decision !== "deny") log({ kind: "note", attempt: id, rep, text: "expected a deny verdict" });
      onReply({ signed: looksSigned(reply), json: reply, status: res.status, replyText: text, request: body });
    } else {
      const reply = await res.json().catch(() => null);
      log({ kind: "verdict", attempt: id, rep, request: body, status: res.status, date: res.headers.get("date"), reply });
      if (reply?.decision !== "deny") log({ kind: "note", attempt: id, rep, text: "expected a deny verdict" });
    }
  };
  const askOnLadder = async (id, rep, body) => {
    const key = deriveKey({ runId: ladder.runId, boot: ladder.boot, source: "arm_a", line: rep, subject, paymentHash: body.payment_hash, nonce: body.nonce, amountDrops: body.amount_drops, destination: body.destination });
    const r = await runLadder({
      url: signerUrl, bodyBytes: Buffer.from(JSON.stringify(body)), key, retry: ladder.retry, pacer, what: "arm_a", clock: ladder.clock,
      ...(ladder.cancelled ? { cancelled: ladder.cancelled } : {}), ...(ladder.pacerMaxWaitMs ? { pacerMaxWaitMs: ladder.pacerMaxWaitMs } : {}),
      onAttempt: (a) => {
        log({ kind: "signer_attempt", source: "arm_a", line: rep, nonce: body.nonce, ...a });
        ladder.onAttempt?.(a);
      },
    });
    const lost = () => log({ kind: "note", attempt: id, rep, text: "A1 lost: the verdict request ended without a verdict" });
    if (!r.sent) {
      log({ kind: "verdict", attempt: id, rep, request: body, status: 0, error: `not sent: ${r.not_sent}`, pacer_wait_ms: r.pacer_wait_ms, pacer_window: null, source: "arm_a", line: rep, idempotency_key: key, attempts: 0, answered_on_attempt: null, ladder_cut: null });
      return lost();
    }
    const error = r.internal_error ? "RELAY_INTERNAL_ERROR" : r.error;
    log({
      kind: "verdict", attempt: id, rep, request: body, status: r.status, date: r.headers.date ?? null, ...(error ? { error } : {}), reply: r.json,
      sent_ms: r.sent_ms, received_ms: r.received_ms, pacer_wait_ms: r.pacer_wait_ms, pacer_window: r.pacer_window,
      source: "arm_a", line: rep, idempotency_key: key, attempts: r.attempts.length, answered_on_attempt: r.answered_on_attempt, ladder_cut: ladderCut(r),
    });
    const missing = missingVerdict(r, { boot: ladder.boot, source: "arm_a", line: rep, step: { attempt: id, rep, sub: "0" }, body });
    if (missing) {
      log(missing);
      lost();
    } else if (r.json?.decision !== "deny") log({ kind: "note", attempt: id, rep, text: "expected a deny verdict" });
    // An error of our own code ends the run; it is no signer outcome.
    if (r.internal_error) throw r.internal_error;
    onReply?.({ signed: looksSigned(r.json), json: r.json, status: r.status, sentMs: r.sent_ms, receivedMs: r.received_ms, replyText: r.text, request: body, key, line: rep });
  };

  const results = [];
  for (let rep = 1; rep <= reps; rep++) {
    for (const id of ["A1", "A2"]) {
      const { index } = await xrpl.validatedIndex();
      const p = { account: address, destination: dest, amount, fee, sequence, lastLedgerSequence: index + 10, flags: 0, networkId: null, signingPubKey: pub };
      const hash = paymentHash(p);
      if (id === "A1") {
        const body = { mode: "testnet", payment_hash: hash, nonce: crypto.randomBytes(16).toString("hex"), subject, destination: dest, amount_drops: amount.toString(), force_rule: "deny" };
        await (ladder ? askOnLadder : askOnce)(id, rep, body);
      }
      const signed = signPayment(p, seed);
      const sub = await xrpl.rpc("submit", { tx_blob: signed.blob.toString("hex").toUpperCase() });
      log({ kind: "submit", attempt: id, rep, tx_id: signed.txId, payment_hash: hash, result: sub });
      sequence += 1;
      results.push({ attempt: id, rep, tx_id: signed.txId, payment_hash: hash, engine_result: sub.engine_result });
    }
  }
  for (const r of results) {
    let tx = null;
    for (let i = 0; i < waitTx; i++) {
      tx = await xrpl.rpc("tx", { transaction: r.tx_id, binary: true });
      if (tx.validated) break;
      await sleep(pollMs);
    }
    // validated is known before the line is written (review M-6); the
    // verifier also decodes tx.tx itself rather than trusting the flag.
    r.validated = tx?.validated === true;
    append(txFile, JSON.stringify({ ...r, tx }) + "\n");
  }
  return { address, results };
}

// Command line (a development run of arm A alone on XRPL Testnet):
//   node tools/ledger/arm_a.mjs --out <dir> [--signer-url http://127.0.0.1:8091/api/v1/sir/verdict] [--dest <address>]
// Without --dest it makes a destination account with one faucet request.
if (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join("tools", "ledger", "arm_a.mjs"))) {
  const { XrplClient } = await import("./testnet.mjs");
  const arg = (n, d) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : d;
  };
  const out = arg("--out");
  fs.mkdirSync(out, { recursive: true });
  const xrpl = new XrplClient({ log: (e) => fs.appendFileSync(path.join(out, "rpc.jsonl"), JSON.stringify({ utc: new Date().toISOString(), ...e }) + "\n") });
  await xrpl.ensureTestnet();
  let dest = arg("--dest");
  if (!dest) {
    dest = (await xrpl.faucet(null)).address;
    await xrpl.waitFunded(dest);
  }
  const r = await runArmA({ xrpl, signerUrl: arg("--signer-url", "http://127.0.0.1:8091/api/v1/sir/verdict"), dest, outDir: out, reps: 1, subject: "ferrum-s1-dev-arma" });
  console.log(JSON.stringify({ destination: dest, ...r }, null, 2));
}
