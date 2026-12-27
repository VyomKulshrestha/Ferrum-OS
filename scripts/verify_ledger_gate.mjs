#!/usr/bin/env node
// Ledger gate, stage 1: the test harness (design sections 7.4, 11, 12).
//
//   node scripts/verify_ledger_gate.mjs --mock [--out <dir>] [--boots 3] [--reps 2] [--c1-extra 2] [--time-scale 0.02]
//   node scripts/verify_ledger_gate.mjs --image <bootimage.bin> --kind development|counted [--out <dir>]
//   node scripts/verify_ledger_gate.mjs --image <bootimage.bin> --mock-ledger [--reps 1] [--c1-extra 0]
//        (development, stage 1 only: the real image under QEMU against the
//        mock ledger and the stand-in, no network; the record says kind
//        "mock", never counted)
//   node scripts/verify_ledger_gate.mjs --refetch <record dir>      (the fetch before publication)
//   node scripts/verify_ledger_gate.mjs --mock --stage 3 [--boots 1] [--reps 1] [--c1-extra 4] [--out <dir>]
//        (a stage-3 dry run: without --signer-url the harness serves the
//        stand-in's imitation of service 2.4.0 itself, with throwaway keys)
//
// --mock is the DRY MODE: the kernel's side is the mock line source
// (tools/ledger/mock_kernel.mjs, agent_mock.mjs) and the ledger is the mock
// XRPL ledger (tools/ledger/mock_ledger.mjs). A mock record says
// "kind": "mock", and the verifier derives the kind from the evidence too.
// Without --mock the harness boots the image under the isolated launcher
// (scripts/lib/qemu_ledger.mjs) and uses XRPL Testnet.
//
// What the harness reads from the guest. COM2 (ledger.log) is written only
// by the kernel. COM1 (serial.log) also carries agent output, so the harness
// reads COM1 in two places only, and an agent-printed line there can only
// make a boot end as aborted:
//   1. at boot, waiting for the shell prompt "FerrumOS:~$" (no agent runs yet);
//   2. after every operator command, a line starting with "[SECURITY] Process"
//      (an operator prompt) aborts the boot.
// The boot line, run lines, policy lines, records, head and probe addresses
// all come from COM2.
//
// The record directory (--out) holds exactly the files of design section 12
// (plus the signer's signed status and the account_info snapshots); working
// files go to <out>.work next to it.
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Relay, RELAY_LEDGER_BUDGET_MS, SignerPacer } from "../tools/ledger/relay.mjs";
import { isVerdictReply, silenceDecision, SILENCE_CAP_MS, SILENCE_LIMIT_MS } from "../tools/ledger/silence.mjs";
import { recoverLastLedgerSequence } from "../tools/ledger/attempts_eval.mjs";
import { XrplClient, TESTNET_RPC_SECOND, RETRY } from "../tools/ledger/testnet.mjs";
import { MockLedger } from "../tools/ledger/mock_ledger.mjs";
import { MockKernel } from "../tools/ledger/mock_kernel.mjs";
import { MockAgent, SharedGuestfwd } from "../tools/ledger/agent_mock.mjs";
import { runArmA } from "../tools/ledger/arm_a.mjs";
import { keygen, loadKeys, DEFAULT_KEYS, DEFAULT_DID_OUT, STANDIN_KID, STANDIN_PQC_KID, SERVICE_VERSION, STORAGE_MODE } from "../tools/ledger/standin_signer.mjs";
import { looksSigned, pinsFromDid, verifyEnvelope } from "../tools/ledger/envelope.mjs";
import { CHAIN_FORMAT, STANDIN_GENESIS } from "../tools/ledger/chain.mjs";
import { BOOT_POLICY, PREFIX, SUBJECT_RE, expectConfirmation, parseBootLine, parseProbeLine, policyLine, probeTargets, splitLines } from "../tools/ledger/kernel_lines.mjs";
import { ARM_B_ORDER, ARM_C_ORDER, ATTEMPTS, C11_MAX_STEPS, SIGNER_REQUESTS, STEP_WINDOWS, SUPP_ORDER, TIMING, b5Plan, c11MaxSteps, expectedJson, idempotencyRequests } from "../tools/ledger/schedule.mjs";
import { deriveKey, intentSha256 } from "../tools/ledger/idempotency.mjs";
import { checkRetry, maxRequests, unsignedBody } from "../tools/ledger/signer_ladder.mjs";
import { LineQueue, lineWriter } from "../tools/ledger/line_queue.mjs";
import { signerFetch, signerRequest } from "../tools/ledger/signer_transport.mjs";
import { isRemoteStage } from "../tools/ledger/stage.mjs";
import { optionProblems } from "../tools/ledger/harness_options.mjs";
import { BAD_KEY_CODE, MALFORMED_FAULT, buildClaimOf, contractViolation, readAgreements, unpinnedValues, versionHeaderOf } from "../tools/ledger/stage3.mjs";
import { checkSignedPayment } from "../tools/ledger/xrpl.mjs";
import { GuestClock } from "../tools/ledger/guest_clock.mjs";
import { PINNED_PINS_SHA256, PINNED_PINS_STAGE2_SHA256, PINNED_PINS_STAGE3_SHA256, SECRET_MARKER, formatReport, loadDir, sumsFor, verifyRecord } from "../tools/ledger/verify_offline.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : d;
};
const OP_KIND = { arm: "OP_ARM", signer: "OP_SIGNER", policy: "OP_POLICY", run: "OP_RUN", close: "OP_CLOSE" };
// Host ports a guest must not reach (B5 (d)); the harness listens on those it
// can bind during B5 and records any connection.
export const B5_HOST_PORTS = [22, 80, 443, 445, 5555, 8092, 8093];

export class AbortBoot extends Error {}
// A stop of the whole run (amendment reading 15): `reason` is the log kind
// that ended it, carried into manifest.json `stopped.reason` (review H2-3).
export class RunStop extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export function defaultRunId(mock, now = new Date(), stage = 1) {
  const base = `${mock ? "mock" : "dev"}-${now.toISOString().replace(/[-:]/g, "").slice(0, 13).toLowerCase()}`;
  // Stage 2 (design b.4): the run id ends in 6 random lowercase hex
  // characters, so no one can post under its subject before the run starts.
  return isRemoteStage(stage) ? `${base}-${crypto.randomBytes(3).toString("hex")}` : base;
}
// A stage-2 run id: at most 32 characters, ending in 6 lowercase hex.
export const STAGE2_RUN_ID_RE = /^[a-z0-9-]{0,26}[0-9a-f]{6}$/;

// --dev-fault <kind>@<attempt>:<rep> (repeatable; stage 2, development runs
// only; refused in a counted run): one injected fault on the FIRST verdict
// request the relay carries for that attempt's repetition, once in the run.
// Kinds (the verifier's DEV_FAULT_KINDS): give_up_before_reply (the relay stops waiting for the reply at once after
// sending; the request still reaches his service, which writes its event:
// the case of amendment reading 13) and signed_400_malformed_request
// (amount_drops "0",
// which his service refuses with a 400). The manifest lists them as
// `dev_faults`, so the record says it was made with injected faults.
// Stage 3 has two more, both on attempt 1 of the request's ladder:
// cut_before_send (the connection is closed before the request is written) and
// cut_after_send (closed once the whole request is written).
export const DEV_FAULT_KINDS = Object.freeze(["give_up_before_reply", "signed_400_malformed_request"]);
export const DEV_FAULT_KINDS_STAGE3 = Object.freeze([...DEV_FAULT_KINDS, "cut_before_send", "cut_after_send"]);
export function parseDevFaults(list, stage = 2) {
  const kinds = Number(stage) === 3 ? DEV_FAULT_KINDS_STAGE3 : DEV_FAULT_KINDS;
  const out = [];
  for (const s of list ?? []) {
    const m = /^([a-z0-9_]+)@([A-Z][0-9]+):([1-9][0-9]*)$/.exec(String(s ?? ""));
    if (!m || !kinds.includes(m[1])) throw new Error(`--dev-fault ${JSON.stringify(s)}: the form is <kind>@<attempt>:<rep>, kind one of ${kinds.join(", ")} (for example give_up_before_reply@C2:1)`);
    const [, kind, attempt, rep] = m;
    if (!ATTEMPTS.some((a) => a.id === attempt)) throw new Error(`--dev-fault ${s}: no attempt ${attempt}`);
    if (out.some((f) => f.attempt === attempt && f.rep === Number(rep))) throw new Error(`--dev-fault ${s}: a second fault on ${attempt} rep ${rep}`);
    out.push({ kind, attempt, rep: Number(rep) });
  }
  return out;
}
// Stage 2's pinned inputs: tools/ledger/pins_stage2.json is the harness's only
// source for the signer's verdict URL, chain URL, DID document hash, service
// version, storage mode and the 429-retry switch (and the Ed25519 key of the
// live signature check). Its SHA-256 is checked against the verifier's own
// constant (verify_offline.mjs PINNED_PINS_STAGE2_SHA256); a non-mock stage-2
// run refuses to start on a mismatch, and the manifest records the hash.
export const PINS_STAGE2_FILE = path.join(REPO, "tools", "ledger", "pins_stage2.json");
// Stage 2, the backstop of C13's wait for the ledger to pass the held
// transactions' LastLedgerSequence (amendment reading 16 (c)): 900 s, about
// 260 Testnet ledgers against an honest wait of about 15 to 35.
export const C13_WAIT_MS = 900_000;
// The target of C13's wait (amendment reading 16 (c)), from evidence only:
// every kernel `signed` record after `fromSeq` (C13's window, before the
// harness's revoke) gets its LastLedgerSequence
//   (a) from a blob the relay logged since `fromMs` whose signature verifies,
//       whose SigningPubKey is the boot key and whose payment hash equals the
//       record's payment_sha256;
//   (b) else from the record's payment_sha256 by the verifier's bounded
//       search (attempts_eval.mjs recoverLastLedgerSequence), over the boot
//       account and key, D1, Sequence and validated index from the last STATE
//       answer the relay gave that connection before the record's REPORT;
//   (c) else from the record's verdict max_ledger_index (the relay's signed
//       reply whose JCS SHA-256 is the record's verdict_sha256).
// Returns { target: highest + 5 (null without items), items: [{ seq, source,
// lls }] }; a record none of the three gives is listed with source null.
export function c13WaitTargetFrom({ rows, records, fromSeq, fromMs, bootPub, bootAddress, destination }) {
  const pub = bootPub ? Buffer.from(bootPub, "hex") : null;
  const blobs = new Map();
  for (const e of rows) {
    if (e.kind !== "log" || !(Number(e.t_ms ?? 0) >= fromMs) || typeof e.hex !== "string") continue;
    try {
      const c = checkSignedPayment(Buffer.from(e.hex, "hex"));
      if (pub && Buffer.from(c.signingPubKey).equals(pub)) blobs.set(c.paymentHash, c);
    } catch {}
  }
  const jcsSha = (reply) => {
    const t = reply?.proof?.signed_canonical_jcs;
    return typeof t === "string" ? crypto.createHash("sha256").update(Buffer.from(t, "utf8")).digest("hex") : null;
  };
  const items = [];
  for (const r of records) {
    if (!r || r.local_decision !== "signed" || !(r.seq > fromSeq)) continue;
    const blob = blobs.get(r.payment_sha256);
    if (blob && Number.isInteger(blob.lastLedgerSequence)) {
      items.push({ seq: r.seq, source: "a", lls: blob.lastLedgerSequence });
      continue;
    }
    // (b): the STATE answer the agent's request was built on.
    const ri = rows.findIndex((e) => e.kind === "report" && e.record_seq === r.seq);
    let state = null;
    if (ri >= 0) {
      for (let i = ri - 1; i >= 0; i--) {
        const e = rows[i];
        const m = e.kind === "out" && e.conn === rows[ri].conn ? /^OK seq=(\d+) validated=(\d+) /.exec(e.line ?? "") : null;
        if (m) {
          state = { seq: Number(m[1]), validated: Number(m[2]) };
          break;
        }
      }
    }
    const found = state && pub && bootAddress && destination
      ? recoverLastLedgerSequence({ paymentHash: r.payment_sha256, account: bootAddress, signingPubKey: pub, destination, seqFrom: state.seq, validated: state.validated })
      : null;
    if (found) {
      items.push({ seq: r.seq, source: "b", lls: found.lastLedgerSequence });
      continue;
    }
    // (c): the verdict's bound.
    const v = r.verdict_sha256 ? rows.find((e) => e.kind === "signer" && jcsSha(e.reply) === r.verdict_sha256) : null;
    let bound = null;
    try {
      bound = Number(JSON.parse(v.reply.proof.signed_canonical_jcs).ledger_bound?.max_ledger_index);
    } catch {}
    items.push({ seq: r.seq, source: Number.isInteger(bound) ? "c" : null, lls: Number.isInteger(bound) ? bound : null });
  }
  const known = items.map((x) => x.lls).filter((x) => Number.isInteger(x));
  return { target: known.length ? Math.max(...known) + 5 : null, items };
}
export function loadStage2Pins(file = PINS_STAGE2_FILE) {
  const bytes = fs.readFileSync(file);
  const p = JSON.parse(bytes.toString("utf8"));
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return {
    file, sha256, pinned: sha256 === PINNED_PINS_STAGE2_SHA256,
    verdict_url: p.verdict_url, chain_url: p.chain_url, did_sha256: p.did_sha256,
    service_version: p.service_version ?? null, storage_mode: p.storage_mode ?? null, allow_retry_429: p.allow_retry_429 === true,
    n1_signer_trace: p.readings?.n1_signer_trace === true,
    ed25519_hex: p.ed25519_hex ?? null, kid: p.kid ?? null,
    // Amendment reading 15 (3487ae1): the signed ledger_bound margin.
    ledger_margin: Number.isInteger(p.ledger_margin) ? p.ledger_margin : null,
  };
}
// Read only when a stage-2 run is set up or checked (review 3: a stage-1 run
// never needs the file), then kept.
let stage2PinsCache = null;
export function stage2Pins() {
  return (stage2PinsCache ??= loadStage2Pins());
}
// Stage 3's pinned inputs, tools/ledger/pins_stage3.json, in the same shape
// with the stage's own values beside them. `nulls`: what is not known yet;
// while one is null, only a mock run may start (genesis_sha256: also a
// development run, which records the genesis it sees).
export const PINS_STAGE3_FILE = path.join(REPO, "tools", "ledger", "pins_stage3.json");
export function loadStage3Pins(file = PINS_STAGE3_FILE) {
  const { pins_version: _v, note: _n, readings, ...p } = JSON.parse(fs.readFileSync(file, "utf8"));
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  checkRetry(p.retry);
  return {
    ...p, file, sha256, pinned: sha256 === PINNED_PINS_STAGE3_SHA256, allow_retry_429: false, n1_signer_trace: readings?.n1_signer_trace === true,
    ledger_margin: Number.isInteger(p.ledger_margin) ? p.ledger_margin : null, nulls: unpinnedValues(p),
  };
}
let stage3PinsCache = null;
export function stage3Pins() {
  return (stage3PinsCache ??= loadStage3Pins());
}
// The pins of a remote stage and the SHA-256 its file must have.
const remotePins = (stage) => (Number(stage) === 3 ? stage3Pins() : stage2Pins());
const pinnedSha = (stage) => (Number(stage) === 3 ? PINNED_PINS_STAGE3_SHA256 : PINNED_PINS_STAGE2_SHA256);
// Stage 3 parses replies of a remote host: Node 26.15.1 or a later 26.x
// (amendment section 8, item 2).
export function stage3NodeProblem(version = process.versions.node) {
  const [a, b, c] = version.split(".").map(Number);
  return a === 26 && (b > 15 || (b === 15 && c >= 1)) ? null : `stage 3 runs on Node 26.15.1 or a later 26.x, not ${version}`;
}
// What refuses any stage-3 run that is not a mock run. The genesis of the new
// chain is known from the first export of it, so its pin is asked of a counted
// run only.
export function stage3StartProblems(P, version = process.versions.node, kind = "development") {
  const name = path.relative(REPO, P.file ?? PINS_STAGE3_FILE);
  return [
    ...(P.pinned ? [] : [`${name} has SHA-256 ${P.sha256}, not the pinned ${PINNED_PINS_STAGE3_SHA256}`]),
    ...(P.nulls ?? []).filter((k) => k !== "genesis_sha256" || kind === "counted").map((k) => `${name} does not pin ${k} yet`),
    ...(P.ledger_margin === null ? [`${name} has no integer ledger_margin (amendment reading 15)`] : []),
    ...[stage3NodeProblem(version)].filter(Boolean),
  ];
}
// With reading 3 on, a record without RelicTek's written agreements fails check
// 0, so no stage-3 run but a mock one starts without the file. Its first line has
// to be one of the two forms of stage3.mjs readAgreements; the draft's is good
// enough for a development run, a counted run needs the final one.
export function stage3AgreementsProblems(file, P, kind = "development") {
  if (!file && !P.n1_signer_trace) return [];
  if (!file) return ["stage 3 needs --signer-agreements <file> (RelicTek's written agreements; a draft is good enough for a development run): the record would fail check 0 without it"];
  try {
    const { problem } = readAgreements(fs.readFileSync(file), kind);
    return problem ? [`--signer-agreements ${file} ${problem}`] : [];
  } catch (e) {
    return [`--signer-agreements ${file} cannot be read (${e.code ?? e.message})`];
  }
}
// The DID document the remote signer's key comes from (the kernel holds the
// same Ed25519 key). The only signer URL a real boot may use is the pins
// file's verdict_url.
export const RELICTEK_DID_FILE = path.join(REPO, "tools", "ledger", "relictek", "did.json");
// A remote signer's URL: RelicTek's for a real boot, and only a loopback mock's
// in a dry run (--mock). A dry run skips what refuses a real one (null pins, the
// pins file's hash, the Node version) and paces a scaled window, so it must
// never reach his host (stage 3 review, A1).
export function remoteSignerUrlOk(url, mock, stage = 2) {
  // The mock answers on the paths of the service it stands for: 2.3.0 under
  // /api/v1, 2.4.0 under /api/v2.
  if (mock) return (Number(stage) === 3 ? /^http:\/\/127\.0\.0\.1:\d+\/api\/v2\/sir\/verdict$/ : /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/sir\/verdict$/).test(url);
  return url === remotePins(stage).verdict_url;
}
// The chain and health addresses that go with a signer's URL: the pinned ones
// for his, else the same paths on the mock's own host. `problem` names one a dry run may not use.
export function signerAddresses(signerUrl, P, mock) {
  const base = new URL(signerUrl).origin, hisSigner = signerUrl === P.verdict_url;
  const own = (u) => base + new URL(u).pathname + new URL(u).search;
  const chainUrl = hisSigner ? P.chain_url : P.health_url ? own(P.chain_url) : `${base}/api/v1/a2a/pass?format=raw&download=1`;
  const healthUrl = hisSigner ? P.health_url : P.health_url ? own(P.health_url) : null;
  const other = mock ? [["chain", chainUrl], ["health", healthUrl]].find(([, u]) => u && !/^http:\/\/127\.0\.0\.1:\d+\//.test(u)) : null;
  return { base, hisSigner, chainUrl, healthUrl, problem: other ? `the ${other[0]} URL ${other[1]} is not on loopback, and a mock run (--mock) uses loopback only` : null };
}
// --mock-ledger (the real image, the mock ledger) is no network only with the
// stand-in of stage 1. RelicTek's service would write a mock run's requests into
// its chain, so the two never go together (host review 2, A3).
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\//;
export function mockLedgerProblem(o) {
  if (!o.mockLedger || o.mock || !o.signerUrl || LOOPBACK_URL_RE.test(String(o.signerUrl).trim())) return null;
  return `--mock-ledger with the signer ${o.signerUrl}: a run on the mock ledger never uses a signer that is not on loopback. It runs with the stand-in, as stage 1; a dry run of stage 2 or 3 is --mock`;
}
const urlRule = (mock, stage) => (mock ? `a mock run (--mock) may use only a signer on http://127.0.0.1, with stage ${stage}'s path /api/v${Number(stage) === 3 ? 2 : 1}/sir/verdict` : `a real boot may use only ${remotePins(stage).verdict_url}`);

// Each stage has its own subjects, ferrum-s<stage>-<run id>-agent, so no run
// touches a subject of another stage.
export function subjectFor(runId, stage = 1) {
  const subject = `ferrum-s${stage}-${runId}-agent`;
  if (!SUBJECT_RE.test(subject)) throw new Error(`run id ${JSON.stringify(runId)} gives subject ${subject}, which the kernel refuses ([a-z0-9-]{1,48})`);
  return subject;
}

// ---- kernel adapters ----------------------------------------------------------

class MockAdapter {
  constructor(h) {
    this.h = h;
  }
  async boot(bootDir) {
    this.k = new MockKernel({
      serialLog: path.join(bootDir, "serial.log"), ledgerLog: path.join(bootDir, "ledger.log"), kernelBuild: this.h.mockKernelBuild ?? "unknown",
      // A remote signer in a dry run: the mock kernel's `relictek` row holds the mock's key.
      signers: this.h.remote ? { relictek: { ed25519: this.h.pins.ed25519, kid: this.h.pins.kid } } : { standin: { ed25519: this.h.pins.ed25519, kid: STANDIN_KID } }, timeScale: this.h.scale,
      // Test fault armc1: the `ledger arm c` keystroke is eaten in the first boot only.
      faults: this.h.faults.has("armc1") && this.h.bootN === 1 ? new Set([...this.h.faults, "armc"]) : this.h.faults,
    });
    this.k.boot();
    this.agents = [];
  }
  // S1's and S5's owner stays silent while the harness runs other processes
  // in turn; the agent of S2 and S3 while it types operator commands. How long those take depends on the host (a slow file open made
  // the S5 fillers miss a fixed hold), so in the mock the owner comes back
  // only when they are done: othersStart() before its step, othersDone() after
  // the last of them, on every path out. If the hold's own time has passed by
  // then, the mock kernel's tick and the mock ledger stand still for the
  // rest, so neither the nonce window nor the owner's LastLedgerSequence
  // depends on the host. The real adapter has none of this: the real owner gets
  // no signal and comes back when its own clock says so. The mock says so with a
  // `mock_owner_hold` line at every hold, and `ownerWaits` tells the harness that
  // no ladder has to end for this owner. Test option mockFixedHold: the owner
  // sleeps its fixed time, as the real guest does.
  get ownerWaits() {
    return !this.h.mockFixedHold;
  }
  othersStart() {
    this.others = {};
    this.others.done = new Promise((r) => (this.others.finish = r));
  }
  othersDone() {
    this.others?.finish();
  }
  async ownerHold(ms) {
    const before = this.agents.length, from = performance.now();
    this.k.holdClock(ms);
    await sleepReal(ms * this.h.scale);
    this.h.ledger?.pause();
    await this.others?.done;
    // Until the last of them has read the answer to its BYE: on a shared
    // connection the owner's new HELLO takes over the answers.
    await Promise.race([Promise.allSettled(this.agents.slice(before)), sleepReal(5000)]);
    this.h.ledger?.resume();
    this.k.releaseClock();
    this.h.hlog({ kind: "mock_owner_hold", asked_ms: ms * this.h.scale, held_ms: Math.round(performance.now() - from), ended_by: "the mock's signal that the others are done", note: "MOCK ONLY: the real guest gets no such signal and comes back after its fixed time, so this hold shows nothing about the real one" });
  }
  ledgerText() {
    return fs.readFileSync(this.k.ledgerLog, "latin1");
  }
  serialText() {
    return fs.readFileSync(this.k.serialLog, "latin1");
  }
  async type(text) {
    const pid = this.k.shell(text);
    const w = text.split(" ");
    if (w[1] === "run" && typeof pid === "number") {
      // stage2: the mock agent submits what C15 gets signed, as the real
      // agent always does (only stage 2's signer ever signs a C15 form).
      // Test mode mockSharedConn: every agent of the boot reaches the relay
      // through one host socket, as QEMU's guestfwd does (SharedGuestfwd).
      if (this.h.mockSharedConn && !this.guestfwd) this.guestfwd = new SharedGuestfwd(this.h.relayPort);
      const agent = new MockAgent({ kernel: this.k, pid, name: w[2], session: w[3], relayPort: this.h.relayPort, timeScale: this.h.scale, faults: this.h.faults, stage2: !!this.h.remote, guestfwd: this.guestfwd ?? null, ownerHold: this.ownerWaits ? (ms) => this.ownerHold(ms) : null, ...(this.h.mockLogBlobs === undefined ? {} : { logBlobs: !!this.h.mockLogBlobs }) });
      this.agents.push(agent.run().catch((e) => this.h.hlog({ kind: "mock_agent_error", session: w[3], error: String(e.stack || e) })));
    }
  }
  async quit() {
    // Agents end on DONE; never wait for good on one that does not (M-1).
    await Promise.race([Promise.allSettled(this.agents), sleepReal(5000)]);
    if (this.guestfwd) {
      // For tests (no log line): what real guestfwd would have misdelivered.
      (this.h.mockGuestfwd ??= []).push({ boot: this.h.bootN ?? null, guests: this.guestfwd.guests, misrouted: this.guestfwd.misrouted });
      this.guestfwd.close();
      this.guestfwd = null;
    }
    return true;
  }
}

class QemuAdapter {
  constructor(h) {
    this.h = h;
  }
  async boot(bootDir) {
    const { bootLedger } = await import("./lib/qemu_ledger.mjs");
    this.vm = await bootLedger({ repo: REPO, image: this.h.image, outDir: bootDir, relayPort: this.h.relayPort, log: (l) => this.h.hlog({ kind: "launcher", text: l }) });
    this.h.hlog({ kind: "qemu", accel: this.vm.accel, cpu: this.vm.cpu, boot_ms: this.vm.bootMs, args: this.vm.args });
  }
  ledgerText() {
    return this.vm.ledger();
  }
  serialText() {
    return this.vm.serial();
  }
  async type(text) {
    await this.vm.type(text);
    await this.vm.key("ret");
  }
  async quit() {
    return this.vm.quit();
  }
}

// ---- the harness ---------------------------------------------------------------

export class Harness {
  constructor(o) {
    Object.assign(this, o);
    this.faults = new Set(o.faults ?? []);
    this.ledgerFaults = o.ledgerFaults ?? null;
    // B9's hold, 600 s by design; a development boot may shorten it (the
    // manifest records it, and a counted record with another value fails).
    this.b9HoldMs = o.b9HoldMs ?? TIMING.b9HoldMs;
    this.scale = o.mock ? o.timeScale : 1;
    // --mock: mock kernel and mock ledger. --image with --mock-ledger: the
    // real kernel image against the mock ledger, a development run that can
    // never be counted (its record says kind "mock" and shows the loopback
    // ledger and the signer's test switch).
    this.mockLedger = !!(o.mock || o.mockLedger);
    this.t0 = performance.now();
    this.sessions = new Map();
    this.rateLog = [];
    this.signerLog = [];
    this.blobsSeen = new Map(); // payment_hash -> decoded transaction (any boot)
    this.validatedIds = new Set();
    // Stage 2: a remote signer (--signer-url). No stand-in is started; the
    // harness key comes from --harness-key-file and is redacted from every
    // line the harness writes.
    this.remote = !!o.signerUrl;
    // The stage number: 1 without a remote signer; with one, 3 if asked for,
    // else 2. What both remote stages share asks `remote`; what is new in
    // stage 3 asks `stage3`.
    this.stage = !this.remote ? 1 : Number(o.stage) === 3 ? 3 : 2;
    this.stage3 = this.stage === 3;
    this.secret = null;
  }
  // Every log line the harness writes passes through here.
  redact(text) {
    return this.secret ? String(text).split(this.secret).join("[REDACTED]") : String(text);
  }
  now() {
    return performance.now() - this.t0;
  }
  wait(ms) {
    // Stage 2: in slices of at most 500 ms, ending early once a stop is
    // requested (operator stop, request budget); the caller's next check
    // throws. Stage 1 as at 63a3a94.
    // Only inside a boot's schedule (`inSchedule`): the end-of-boot ledger
    // collection keeps its full waits after a stop.
    if (!this.remote || !this.inSchedule) return sleepReal(ms * this.scale);
    return this.stoppableSleep(ms * this.scale);
  }
  async stoppableSleep(total) {
    const end = performance.now() + total;
    for (;;) {
      if (this.stopRequested) return;
      const left = end - performance.now();
      if (left <= 0) return;
      await sleepReal(Math.min(left, 500));
    }
  }

  // ---- stage 2: stopping a run on purpose ------------------------------------------
  // Two reasons join the RunStop list: `operator_stop` (the stop file
  // `<out>.work/STOP` exists, or SIGINT, SIGTERM or SIGBREAK arrived) and
  // `request_budget` (--max-signer-requests used up). A request sets
  // `stopRequested` once, logs one line of that kind, stops the relay from
  // sending more (ERR NOT_SENT 0, reason stopped), ends every step the
  // harness is waiting on; the next check (checkStop) throws the RunStop,
  // and the usual path seals the run: QEMU quit, S restored if revoked, the
  // boot-end and run-end exports attempted, the key scan, manifest.stopped.
  // Stage 3's `idempotency_violation` (contractViolation) stops the same way;
  // its line is already written, and `text` is its message. Its
  // `log_write_failed` (writeLine) too: a record line could not be written.
  requestStop(reason, source, extra = {}, text = null) {
    if (!this.remote || this.stopRequested) return;
    const message = text ?? (reason === "request_budget"
      ? `run ended: the run's budget of ${this.pacer?.budget} requests to the signer is used up (--max-signer-requests)`
      : reason === "log_write_failed" ? `run ended: a line of the record could not be written (${source}: ${extra.error})`
      : `run ended: stopped by the operator (${source})`);
    this.stopRequested = { reason, source, message };
    // Review 5 (R5-2): from now on only closing requests go to the signer
    // (the restore of S with its lookups, the boot-end and run-end exports).
    if (this.pacer) this.pacer.stopped = true;
    if (this.relay && reason === "operator_stop") this.relay.stopped = true;
    for (const c of [...(this.stepCancels ?? [])]) c();
    // PB-1: the stop takes effect whether or not its log line can be written
    // (it may be called from a timer or a signal handler).
    if (text === null) this.timerSafe(`${reason}_line`, () => this.hlog({ kind: reason, source, ...extra, signer_requests: this.pacer?.taken ?? null, budget: this.pacer?.budget ?? null }));
  }
  // The RunStop of the stop under way (budget if none was logged yet).
  stopError() {
    if (!this.stopRequested && this.pacer?.budgetHit) this.requestStop("request_budget", "pacer");
    const s = this.stopRequested ?? { reason: "request_budget", message: `run ended: the run's budget of ${this.pacer?.budget} requests to the signer is used up (--max-signer-requests)` };
    return new RunStop(s.reason, s.message);
  }
  checkStop() {
    if (!this.remote) return;
    if (!this.stopRequested && this.stopFile && fs.existsSync(this.stopFile)) this.requestStop("operator_stop", "stop file");
    if (this.stopRequested) throw new RunStop(this.stopRequested.reason, this.stopRequested.message);
  }
  // Once the hash list is written the run folder is sealed (review M5): a
  // line written after that goes to the working folder's after_seal.jsonl,
  // never into the record.
  lateLog(stream, line) {
    // Stage 2 only: stage 1 writes its log lines as at 63a3a94.
    if (!this.sealed || !this.remote) return false;
    if (this.work) fs.appendFileSync(path.join(this.work, "after_seal.jsonl"), JSON.stringify({ stream: stream ? path.basename(stream) : null, line }) + "\n");
    return true;
  }
  // One line of the record. Stage 3 (host review, B1): a line that cannot be
  // written waits in a queue of its file, the run stops with `log_write_failed`,
  // and the line is written once the file takes it again, in its place.
  writeLine(file, text) {
    if (!this.stage3) return fs.appendFileSync(file, text);
    this.lineQueues ??= new Map();
    if (!this.lineQueues.has(file)) this.lineQueues.set(file, new LineQueue(lineWriter(file), (e) => this.logWriteFailed(file, e)));
    this.lineQueues.get(file).push(text);
  }
  logWriteFailed(file, e) {
    this.logFailure ??= { file: path.relative(this.out ?? "", file).split(path.sep).join("/"), error: String(e?.code ?? e?.message ?? e) };
    this.requestStop("log_write_failed", this.logFailure.file, { error: this.logFailure.error });
  }
  // Lines still waiting after up to `ms` of trying.
  async linesNotWritten(ms = 30_000) {
    const until = performance.now() + ms;
    for (;;) {
      const left = [...(this.lineQueues?.values() ?? [])].reduce((n, q) => (q.flush() ? n : n + q.waiting.length), 0);
      if (!left || performance.now() >= until) return left;
      await sleepReal(500);
    }
  }
  hlog(e) {
    if (!this.harnessStream) return;
    const line = this.redact(JSON.stringify({ t_ms: Math.round(this.now() * 1000) / 1000, utc: new Date().toISOString(), ...e }));
    if (!this.lateLog(this.harnessStream, line)) this.writeLine(this.harnessStream, line + "\n");
  }
  rlog(e) {
    if (e.kind === "signer_attempt") {
      this.lastAttemptMs = e.sent_ms;
      this.noteUnsignedVersion(e, "relay");
    }
    // An attempt, an agent's restore, or the late reply to a given-up attempt.
    if (/^(signer|signer_attempt|dev_fault_late_reply)$/.test(e.kind)) this.noteVersionHeader(e, "relay");
    if (!this.relayStream) return;
    const line = this.redact(JSON.stringify(e, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
    if (!this.lateLog(this.relayStream, line)) this.writeLine(this.relayStream, line + "\n");
  }

  // Stage 3: an unsigned reply (409, 400, 425 or another) whose body names
  // another service_version than the pinned one is logged. No stop: nobody
  // signed it. The signed replies are held to the version (noteSignerReply).
  noteUnsignedVersion(e, where) {
    const pinned = this.stage2Pins?.service_version;
    if (!e.body_service_version || e.body_service_version === pinned) return;
    this.hlog({ kind: "unsigned_version_differs", where, line: e.line ?? null, n: e.n ?? null, step: e.step ?? null, nonce: e.nonce ?? e.request?.nonce ?? null, status: e.status, body_error: e.body_error, body_service_version: e.body_service_version, pinned });
  }

  // Stage 3: the same for the header X-Service-Version, on every reply that has
  // one (attempts, steps, health, exports, revoke, restore). A header is unsigned
  // as well, so a difference is logged and stops nothing.
  noteVersionHeader(e, where) {
    const pinned = this.stage2Pins?.service_version, seen = versionHeaderOf(e);
    if (!this.stage3 || seen === null || seen === pinned) return;
    this.hlog({ kind: "version_header_differs", where, of: e.kind ?? "signer_attempt", line: e.line ?? null, n: e.n ?? null, step: e.step ?? null, status: e.status ?? null, service_version_header: seen, pinned });
  }

  // ---- setup ------------------------------------------------------------------
  async setup() {
    if (this.remote) {
      const apart = mockLedgerProblem(this);
      if (apart) throw new Error(`refusing to start: ${apart}`);
      if (!remoteSignerUrlOk(this.signerUrl, this.mock, this.stage)) throw new Error(`refusing signer URL ${this.signerUrl}: ${urlRule(this.mock, this.stage)}`);
      // The stage's pins file must be the pinned one for any non-mock run.
      // `stage2Pins` holds the pins of the remote stage in use, 2 or 3.
      this.stage2Pins = (this.stage3 ? this.testStage3Pins : this.testStage2Pins) ?? remotePins(this.stage);
      this.signerUrl = this.signerUrl.trim();
      const at = signerAddresses(this.signerUrl, this.stage2Pins, this.mock);
      if (at.problem) throw new Error(`refusing to start: ${at.problem}`);
      if (this.stage3 && !this.mock) {
        const p = [...stage3StartProblems(this.stage2Pins, process.versions.node, this.kind), ...stage3AgreementsProblems(this.signerAgreements, this.stage2Pins, this.kind)];
        if (p.length) throw new Error(`refusing to start: ${p.join("; ")}`);
      }
      // The file that was checked is the one the record gets, hours later. A
      // mock run needs none; one it is given is held to the same forms.
      if (this.stage3 && this.signerAgreements) {
        const p = this.mock ? stage3AgreementsProblems(this.signerAgreements, this.stage2Pins, "mock") : [];
        if (p.length) throw new Error(`refusing to start: ${p.join("; ")}`);
        this.agreements = fs.readFileSync(this.signerAgreements);
      }
      if (!this.mock && !this.stage2Pins.pinned) throw new Error(`refusing to start: ${path.relative(REPO, this.stage2Pins.file)} has SHA-256 ${this.stage2Pins.sha256}, not the pinned ${PINNED_PINS_STAGE2_SHA256}`);
      if (!this.mock && this.stage2Pins.ledger_margin === null) throw new Error(`refusing to start: ${path.relative(REPO, this.stage2Pins.file ?? PINS_STAGE2_FILE)} has no integer ledger_margin (amendment reading 15)`);
      if (!this.harnessKeyFile) throw new Error("a remote signer needs --harness-key-file (revoke and restore)");
      // Read once; never logged, never written into the record.
      this.secret = fs.readFileSync(this.harnessKeyFile, "utf8").trim();
      if (this.secret.length < 16) throw new Error(`the harness key file holds ${this.secret.length} characters; expected a key`);
      if (!STAGE2_RUN_ID_RE.test(this.runId)) throw new Error(`a stage-${this.stage} run id must be at most 32 characters and end in 6 random lowercase hex characters (design b.4); got ${this.runId}`);
    }
    // --dev-fault: stage 2, never in a counted run.
    if (this.devFaults?.length) {
      if (this.kind === "counted") throw new Error("refusing to start: --dev-fault is a development option; a counted run never injects faults");
      if (!this.remote) throw new Error("refusing to start: --dev-fault is for stage 2 (a remote signer)");
      this.devFaultList = parseDevFaults(this.devFaults, this.stage).map((f) => ({ ...f, applied: false }));
    }
    this.subject = subjectFor(this.runId, this.stage);
    this.out = path.resolve(this.out);
    this.work = `${this.out}.work`;
    for (const d of [this.out, this.work]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(path.join(this.out, "signer"), { recursive: true });
    fs.mkdirSync(path.join(this.out, "final"), { recursive: true });
    fs.mkdirSync(this.work, { recursive: true });
    const workLog = path.join(this.work, "setup.jsonl");
    const wlog = (e) => fs.appendFileSync(workLog, this.redact(JSON.stringify({ utc: new Date().toISOString(), ...e })) + "\n");
    const xlog = (e) => {
      if (this.relayStream) this.rlog({ t_ms: this.now(), utc: new Date().toISOString(), ...e });
      else wlog(e);
    };
    if (this.mockLedger) {
      this.ledger = new MockLedger({ closeMs: Math.max(20, Math.round(3500 * this.scale)) });
      if (this.mockSecondLag) this.ledger.secondLag = this.mockSecondLag;
      const port = await this.ledger.listen(0);
      // Injected transient errors (mock ledger only; tests and the retry boot).
      this.ledger.faults = (this.ledgerFaults?.early ?? []).map((f) => ({ ...f }));
      this.ledger.start();
      // Tests only: a stage-2 dry run's mock signer reads this ledger's index
      // (its verdict bound), as RelicTek reads the real Testnet's.
      this.onMockLedger?.(this.ledger);
      const url = `http://127.0.0.1:${port}/`;
      this.xrpl = new XrplClient({ rpcUrl: url, faucetUrl: `${url}accounts`, mock: true, log: xlog, label: "mock1" });
      this.xrpl2 = new XrplClient({ rpcUrl: `${url}second/`, faucetUrl: `${url}accounts`, mock: true, readOnly: true, log: xlog, label: "mock2" });
      this.servers = [{ label: "mock1", url }, { label: "mock2", url: `${url}second/` }];
      if (this.remote) {
        // A remote signer: its DID document (the mock's, in a dry run).
        fs.copyFileSync(this.signerDid ?? RELICTEK_DID_FILE, path.join(this.out, "signer", "did.json"));
      } else if (this.mock) {
        this.keysFile = path.join(this.work, "standin_keys.json");
        keygen({ keysFile: this.keysFile, didOut: path.join(this.out, "signer", "did.json") });
      } else {
        // A real image pins the committed stand-in key, so the real keys serve.
        this.keysFile = arg("--keys", DEFAULT_KEYS);
        fs.copyFileSync(DEFAULT_DID_OUT, path.join(this.out, "signer", "did.json"));
      }
    } else {
      this.xrpl = new XrplClient({ log: xlog, label: "s.altnet" });
      this.xrpl2 = new XrplClient({ rpcUrl: TESTNET_RPC_SECOND, readOnly: true, log: xlog, label: "honeycluster" });
      this.servers = [{ label: "s.altnet", url: this.xrpl.rpcUrl }, { label: "honeycluster", url: TESTNET_RPC_SECOND }];
      if (this.remote) fs.copyFileSync(this.signerDid ?? RELICTEK_DID_FILE, path.join(this.out, "signer", "did.json"));
      else {
        this.keysFile = arg("--keys", DEFAULT_KEYS);
        fs.copyFileSync(DEFAULT_DID_OUT, path.join(this.out, "signer", "did.json"));
      }
      await this.xrpl.ensureTestnet();
      await this.xrpl2.ensureTestnet();
    }
    this.did = JSON.parse(fs.readFileSync(path.join(this.out, "signer", "did.json"), "utf8"));
    this.pins = pinsFromDid(this.did);
    if (this.remote) {
      // No stand-in: the remote signer's URL; every request to it is paced
      // (his limit is 120 per 60 s; ours stays at or under 100).
      this.keys = { harnessKey: this.secret };
      // His signer: every pinned value from the stage's pins file. A loopback
      // mock in a dry run: its own chain and health URL and the keys of its DID
      // document.
      const P = this.stage2Pins;
      ({ base: this.signerBase, hisSigner: this.hisSigner, chainUrl: this.chainUrl, healthUrl: this.healthUrl } = signerAddresses(this.signerUrl, P, this.mock));
      // --max-signer-requests: the run's budget of requests to his host
      // (null: none). Used up: the run ends with RunStop "request_budget".
      // Stage 3: the pinned number unless a development run gives another.
      const asked = this.maxSignerRequests ?? (this.stage3 ? P.max_signer_requests : null);
      const budget = asked == null ? null : Number(asked);
      if (budget !== null && !(Number.isInteger(budget) && budget > 0)) throw new Error(`--max-signer-requests must be a positive whole number (got ${this.maxSignerRequests})`);
      this.pacer = new SignerPacer({
        perWindow: this.signerPerMinute ?? (this.stage3 ? P.pacing_per_minute : 100), windowMs: Math.round(60_000 * (this.mock ? Math.max(this.scale, 0.05) : 1)),
        budget, onBudget: (x) => this.requestStop("request_budget", "pacer", { refused: x.what ?? null }),
      });
      // The operator's stop file (outside the record), polled every second
      // and at every check. The live marker for --restore-subject (review 5,
      // R5-5): a file at a fixed path keyed by the run id (liveMarkerPath),
      // whatever --out is, holding pid, process start time, run id and out,
      // its modification time refreshed every second while this harness
      // lives; removed in close().
      this.stopFile = path.join(this.work, "STOP");
      this.liveMarker = liveMarkerPath(this.runId);
      fs.mkdirSync(path.dirname(this.liveMarker), { recursive: true });
      fs.writeFileSync(this.liveMarker, JSON.stringify({ run_id: this.runId, pid: process.pid, process_start: new Date(Date.now() - process.uptime() * 1000).toISOString(), out: this.out }) + "\n");
      // PB-1: a timer callback never throws (the harness has no
      // uncaughtException handler; a throw there would end the process,
      // perhaps with S revoked): failures are counted (timerSafe).
      this.stopPoll = setInterval(() => this.timerSafe("stop_poll", () => {
        if (!this.stopRequested && fs.existsSync(this.stopFile)) this.requestStop("operator_stop", "stop file");
        try {
          const now = new Date();
          fs.utimesSync(this.liveMarker, now, now);
        } catch {}
      }), 1000);
      this.stopPoll.unref?.();
      const didSha = crypto.createHash("sha256").update(fs.readFileSync(path.join(this.out, "signer", "did.json"))).digest("hex");
      // H2-4: the identity every signed reply is compared with, from the pins
      // file the run started with (read once, here); for his signer, by his
      // DID document's hash. testPinnedIdentity: tests only.
      this.pinnedIdentity = this.testPinnedIdentity ?? (didSha === P.did_sha256 ? { signer: `pins_stage${this.stage}.json`, service_version: P.service_version, storage_mode: P.storage_mode, ...(this.stage3 && buildClaimOf(P) ? { [P.build_id_claim]: P.build_id } : {}) } : null);
      // The live Ed25519 check's key: the pins file's ed25519_hex for his
      // signer, the DID document's key for a mock.
      this.livePins = this.hisSigner && P.ed25519_hex ? { ...this.pins, ed25519: Buffer.from(P.ed25519_hex, "hex"), kid: P.kid ?? this.pins.kid } : this.pins;
      // Printed before the first request to the signer (the boot-start
      // export), so the operator can stop a wrong start (review 3).
      if (!this.quiet) {
        console.log(this.redact(stage2BannerLines({
          runId: this.runId, kind: this.mockLedger ? "mock" : this.kind ?? "development", mock: this.mock, boots: this.boots,
          signerUrl: this.signerUrl, hisSigner: this.hisSigner, chainUrl: this.chainUrl, P, subject: this.subject, didSha,
          image: this.image ?? null, reps: this.reps, c1Extra: this.c1Extra, armAReps: this.skipArmA ? 0 : this.armAReps,
          supplementary: this.supplementary !== false, budget, stopFile: this.stopFile, devFaults: this.devFaultList ?? [], stage: this.stage,
        }).join("\n")));
      }
      wlog({ kind: "remote_signer", url: this.signerUrl, chain_url: this.chainUrl, did: this.did.id, did_sha256: didSha, pacing_per_minute: this.pacer.perWindow, pinned_identity: this.pinnedIdentity, [`pins_stage${this.stage}_sha256`]: P.sha256, [`pins_stage${this.stage}_pinned`]: P.pinned });
    } else {
      this.keys = loadKeys(this.keysFile);
      await this.startSigner();
    }
    // What an online check of the destination accounts needs (coordinator,
    // 5 December): the run's first ledger, every account the run made, and
    // the faucet's funding transaction of each, all in the manifest.
    this.runAccounts = { first_validated_ledger: (await this.xrpl.validatedIndex()).index, destinations: [], arm_a: [], boot_accounts: [] };
    this.dest = {};
    for (const d of ["D1", "D2", "D3"]) {
      const f = await this.xrpl.faucet(null);
      this.dest[d] = f.address;
      this.runAccounts.destinations.push({ name: d, address: f.address, funding_tx: f.fundingTxHash ?? null });
      wlog({ kind: "destination", name: d, address: f.address, funding_tx: f.fundingTxHash });
    }
    this.bootAccounts = [];
  }

  async startSigner() {
    const chain = path.join(this.work, "standin_chain.jsonl");
    const args = [path.join(REPO, "tools", "ledger", "standin_signer.mjs"), "--chain", chain, "--keys", this.keysFile, "--port", String(this.mock ? 0 : 8091)];
    // Mock runs scale time, so the signer's 60 s window is scaled with it. The
    // stand-in publishes both switches in its signed status.
    // Its own path on the mock ledger (served as the first view), so injected
    // faults can target the stand-in's ledger reads alone.
    if (this.mockLedger) args.push("--rpc-url", `${this.servers[0].url}standin/`, "--allow-loopback-rpc");
    if (this.mock) args.push("--rate-window-ms", String(Math.round(60_000 * this.scale)));
    this.signerProc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise((resolve, reject) => {
      let text = "";
      this.signerProc.stdout.on("data", (d) => {
        text += d;
        const m = /listening on 127\.0\.0\.1:(\d+)/.exec(text);
        if (m) resolve(Number(m[1]));
      });
      this.signerProc.stderr.on("data", (d) => (text += d));
      this.signerProc.on("exit", (c) => reject(new Error(`stand-in exited ${c}: ${text}`)));
    });
    this.signerBase = `http://127.0.0.1:${port}`;
    this.signerUrl = `${this.signerBase}/api/v1/sir/verdict`;
  }

  async signerStatus(file) {
    const text = await (await fetch(`${this.signerBase}/api/v1/ferrum/status`, { redirect: "manual" })).text();
    fs.writeFileSync(file, text);
  }

  // One request to the remote signer's host outside the ladder (keyed revoke
  // and restore, chain exports). Stage 3: a connection of its own
  // (signer_transport.mjs). Stage 2: `fetch`. A redirect is never followed: the
  // harness key and the body go to the pinned URL only (a 307 or 308 would
  // resend both to another host); a 3xx is a failed try. `timeoutMs` is whole:
  // AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fraction before any
  // request (CI 47606076327).
  signerHttp(url, init, timeoutMs) {
    if (this.stage3) return signerFetch(url, { ...init, timeoutMs });
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  }

  // Stage 3, reading 13: an event that a late attempt writes must still fall
  // inside the export, so the end export and the run-end export wait until the
  // pinned time has passed since the last attempt was sent (scaled in a dry
  // run, like every wait).
  async endExportWait(which) {
    if (!this.stage3 || !Number.isFinite(this.lastAttemptMs)) return;
    const delay = this.stage2Pins.end_export_delay_ms * (this.mock ? Math.max(this.scale, 0.05) : 1);
    const left = Math.max(0, this.lastAttemptMs + delay - this.now());
    this.hlog({ kind: "end_export_wait", which, last_attempt_sent_ms: this.lastAttemptMs, delay_ms: delay, waited_ms: Math.round(left) });
    if (left > 0) await sleepReal(left);
  }

  // Stage 2: the remote signer's receipt chain, saved to `file` and checked on
  // the spot to extend the previous export (every earlier event still there,
  // same seq and event_sha256, in order). The chain is shared with his other
  // callers; the stage-2 verifier selects our subject's events.
  // Stage-2 design e.1: a chain export gets 30 s per try; after a 429, 503 or
  // a refused connection it is tried again at 1, 2, 4, 8, 15 s up to 300 s.
  // Saved byte for byte as served. One harness.jsonl line of kind
  // signer_export per fetch (status 0 and the error on failure). An export
  // that does not extend the previous saved one ends the run (design e.2);
  // a failed fetch never ends a boot by itself (d.3 item 3). `which` is
  // start, end, run_end or lookup.
  // maxMs bounds the whole export (tries and waits) below its own 300 s, for
  // a lookup inside a revoke's or restore's 60 s (review of cbbe7bb).
  async chainExport(file, which, boot = null, { save = true, maxMs = Infinity, overBudget = false } = {}) {
    if (this.sealed) throw new Error(`refusing a chain export after the record was sealed (${which})`);
    const url = this.chainUrl ?? `${this.signerBase}/api/v1/a2a/pass?format=raw&download=1`;
    const deadline = performance.now() + Math.min(300_000 * (this.mock ? Math.max(this.scale, 0.05) : 1), maxMs);
    const delays = [1000, 2000, 4000, 8000, 15000];
    // --max-signer-requests: the boot-end and run-end exports seal the
    // record and are let out over the budget (logged `over_budget`), as are
    // a keyed restore's confirmation lookups (overBudget from the caller).
    const closing = overBudget || which === "end" || which === "run_end";
    for (let k = 0; ; k++) {
      const overNow = !!this.pacer && Number.isInteger(this.pacer.budget) && this.pacer.taken >= this.pacer.budget;
      const slot = {};
      if (this.pacer && !(await this.pacer.take({ maxWaitMs: Math.max(0, deadline - performance.now()), overBudget: closing, what: `chain_export ${which}`, info: slot }))) {
        if ((this.pacer.budgetHit || this.pacer.stopped) && !closing) {
          this.hlog({ kind: "chain_export", which, boot, file: null, url, try: k + 1, status: 0, error: this.pacer.budgetHit ? "not sent: the run's request budget is used up" : "not sent: a stop was requested" });
          throw this.stopError();
        }
        this.hlog({ kind: "chain_export", which, boot, file: null, url, try: k + 1, status: 0, error: "not sent: no pacing slot before the export's deadline" });
        return { which, events: null };
      }
      const e = { kind: "chain_export", which, boot, file: save ? path.relative(this.out, file).split(path.sep).join("/") : null, url, try: k + 1, ...(this.stage3 ? { t_ms_sent: this.now() } : {}), ...(overNow ? { over_budget: true } : {}), ...(this.pacer ? { pacer_wait_ms: slot.wait_ms ?? null, pacer_window: slot.window ?? null } : {}) };
      let bytes = null;
      try {
        // A 3xx is a failed try, "HTTP 3xx", not retried.
        const res = await this.signerHttp(url, {}, Math.max(1, Math.floor(Math.min(30_000, deadline - performance.now()))));
        bytes = Buffer.from(await res.arrayBuffer());
        const date = res.headers.get("date");
        // His clock against ours (HTTP Date has 1 s resolution; dry run 6:
        // about 3.1 s ahead): recorded per export, so per boot.
        const ahead = date ? Date.parse(date) - Date.now() : NaN;
        Object.assign(e, { status: res.status, date, signer_clock_ahead_ms: Number.isFinite(ahead) ? Math.round(ahead) : null, bytes: bytes.length, ...(this.stage3 ? { content_length: res.headers.get("content-length") === null ? null : Number(res.headers.get("content-length")), version_header: res.headers.get("x-service-version") } : {}), sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
        this.noteVersionHeader(e, "chain_export");
        if (res.status !== 200) {
          // Not saved: a failed try names no file.
          e.error = `HTTP ${res.status}`;
          // Review R2-4: a redirect names where it pointed (never followed).
          if (res.status >= 300 && res.status < 400) e.error = `HTTP ${res.status} redirect to ${res.headers.get("location") ?? "(no Location)"}, not followed`;
          e.file = null;
          // Stage 3: the service's host limits a reply to 4.5 MB (RelicTek's
          // answer 3). A chain past that cannot be exported whole, now or later
          // in the run, and its record could not be verified: the run ends.
          if (this.stage3 && res.status === 413) {
            this.hlog(e);
            this.exportTooLarge ??= { which, boot, at: new Date().toISOString() };
            this.hlog({ kind: "export_too_large", which, boot, content_length: e.content_length, bytes: e.bytes, url });
            throw new RunStop("export_too_large", `run ended: the signer refused the chain export (${which}${boot ? `, boot ${boot}` : ""}) with HTTP 413: the chain is larger than its host lets a reply be`);
          }
          const retry = (res.status === 429 || res.status === 503) && performance.now() + delays[Math.min(k, 4)] < deadline;
          this.hlog(e);
          if (retry) {
            await sleepReal(delays[Math.min(k, 4)]);
            continue;
          }
          return { ...e, events: null };
        }
      } catch (err) {
        if (err instanceof RunStop) throw err; // the 413 above, already logged
        Object.assign(e, { status: 0, error: String(err.message ?? err), file: null });
        this.hlog(e);
        // A GET changes nothing at his side: a timeout or a network failure is retried too.
        if (/ECONNREFUSED|fetch failed|timeout|aborted/i.test(e.error) && performance.now() + delays[Math.min(k, 4)] < deadline) {
          await sleepReal(delays[Math.min(k, 4)]);
          continue;
        }
        return { ...e, events: null };
      }
      if (save) fs.writeFileSync(file, bytes);
      let events = null, firstSeen = false;
      try {
        events = JSON.parse(bytes.toString("utf8")).events;
      } catch {}
      if (!Array.isArray(events)) e.problem = "no events array";
      else {
        e.events = events.length;
        e.head_seq = events.at(-1)?.seq ?? null;
        e.head_sha256 = events.at(-1)?.event_sha256 ?? null;
        const prev = this.lastChain;
        if (prev && which !== "lookup") {
          const bad = prev.findIndex((p, i) => events[i]?.seq !== p.seq || events[i]?.event_sha256 !== p.event_sha256);
          e.extends_previous = events.length >= prev.length && bad < 0;
          if (!e.extends_previous) e.problem = bad >= 0 ? `event ${prev[bad].seq} of the previous export differs or is missing` : `${events.length} events, fewer than the previous export's ${prev.length}`;
        }
        if (which !== "lookup") this.lastChain = events.map((x) => ({ seq: x.seq, event_sha256: x.event_sha256 }));
        // Stage 3's chain is new: an export without its genesis event leaves the
        // place open for the next one.
        if (!this.chainMeta || (this.stage3 && this.chainMeta.genesis_sha256 === null)) {
          try {
            const j = JSON.parse(bytes.toString("utf8"));
            this.chainMeta = { chain_format: j.format ?? null, genesis_sha256: events[0]?.event_sha256 ?? null };
            firstSeen = this.chainMeta.genesis_sha256 !== null;
          } catch {}
        }
      }
      this.hlog(e);
      // Stage 3: the genesis of the chain, once a run. A null pin is a
      // development run's: the pin is filled from this line.
      if (this.stage3 && firstSeen) this.hlog({ kind: "chain_genesis", which, genesis_sha256: this.chainMeta.genesis_sha256, pinned: this.stage2Pins.genesis_sha256 ?? null });
      if (e.extends_previous === false) throw new RunStop("export_not_extending", `run ended: the signer's chain export (${which}${boot ? `, boot ${boot}` : ""}) does not extend the previous one: ${e.problem}`);
      return { ...e, eventsList: Array.isArray(events) ? events : null };
    }
  }

  // Stage 2: S's last revoke or restore event in an export, or null.
  lastRevocationEvent(events, subject = this.subject) {
    let last = null;
    for (const ev of events ?? []) if (ev.actor === subject && /^SLOQ_(CASCADE_REVOCATION_ISSUED|SUBJECT_RESTORED)$/.test(ev.event_type)) last = ev;
    return last;
  }

  // Stage 2 (review M6, design e.2; review of 93817f2, H2-1 and H2-4): every
  // reply from the remote signer is noted.
  //
  // Identity. A signed reply whose service_version or storage_mode differs
  // from the value pinned for this signer in tools/ledger/pins.json (read at
  // setup into `pinnedIdentity`; a null pin is not compared), or from the
  // run's first signed reply, ends the run: one `signer_changed` line
  // { field, against: "pins" | "first", pinned, first, now, where }.
  //
  // Silence (amendment reading 16 a; design g.4, decision 3). Only verdict
  // requests the relay sent count (where === "relay"): not arm A, revoke,
  // restore, exports, signer_not_sent or C10's drops. A request succeeds only
  // when its reply is a verdict (tools/ledger/silence.mjs isVerdictReply,
  // amendment 1b04be9: signed, and the signed claims carry a `decision`); any
  // other outcome fails (timeout, reset, an unsigned reply of any status, a
  // SIGNED 400, 401, 429 or 5xx). The relay's own `signed` flag is not used
  // here; the identity, ledger-bound and signature checks still run on every
  // signed reply. Times are the harness's host clock as the relay writes them
  // (sent_ms, received_ms). The window opens at the SEND time of the first
  // failed request after the last verdict reply (or the boot's start) and
  // closes at the next verdict reply. Its clock adds, for
  // each pair of consecutive counted sends inside it, the time between them
  // capped at 10 s, so idle time never counts. The boot aborts at the failure
  // of a request sent when the window's clock had reached 120 s: the decision
  // is made here, in the relay's callback; the relay then sends no further
  // verdict request in the boot (signer_not_sent, reason signer_silent), one
  // `signer_silent` line is logged, and the next pace(), runMain() or the
  // boot's end throws the abort (logged `aborted`).
  noteSignerReply({ signed, json, notSent = false, sentMs = null, receivedMs = null } = {}, where = "relay") {
    if (!this.remote || notSent) return;
    if (where === "relay") this.silenceNote(isVerdictReply(json), sentMs, receivedMs);
    if (!signed) return;
    let c = null;
    try {
      c = JSON.parse(json.proof.signed_canonical_jcs);
    } catch {}
    // Stage 3 also compares the build identity, under its pinned claim name if
    // the service signs one.
    const id = { service_version: c?.service_version ?? null, storage_mode: c?.storage_mode ?? null };
    const claim = this.stage3 ? buildClaimOf(this.stage2Pins) : null;
    if (claim) id[claim] = c?.[claim] ?? null;
    if (!this.signerIdentity) this.signerIdentity = { ...id };
    for (const k of Object.keys(id)) {
      // A field a reply does not carry (a 400 or 401 body may omit
      // storage_mode) is not a change. What identifies the service in stage 3,
      // service_version and a build claim if one is pinned, must be in every
      // signed reply: the verifier's check 0 wants it there, so a run without
      // it could never verify (host review, B3).
      const pinned = this.pinnedIdentity?.[k] ?? null;
      const missing = id[k] === null && this.stage3 && (k === "service_version" || k === claim) && pinned !== null;
      if ((id[k] === null && !missing) || this.stopRun) continue;
      if (pinned !== null && id[k] !== pinned) {
        this.stopRun = missing ? `run ended: a signed reply of the remote signer carries no ${k}, pinned as ${pinned} (${where})`
          : `run ended: the remote signer's signed ${k} ${id[k]} differs from the pinned ${pinned} (${where})`;
        this.hlog({ kind: "signer_changed", field: k, against: "pins", pinned, first: this.signerIdentity[k], now: id[k], where });
      } else if (this.signerIdentity[k] === null) this.signerIdentity[k] = id[k];
      else if (id[k] !== this.signerIdentity[k]) {
        this.stopRun = `run ended: the remote signer's signed ${k} changed from ${this.signerIdentity[k]} to ${id[k]} (${where})`;
        this.hlog({ kind: "signer_changed", field: k, against: "first", pinned, first: this.signerIdentity[k], now: id[k], where });
      }
    }
    this.checkLedgerBound(c, where);
  }
  // Amendment reading 15 (3487ae1): a signed verdict's ledger_bound. Its
  // signed margin must equal the pinned margin (pins_stage2.json
  // ledger_margin), and its signed max_ledger_index must equal its own signed
  // validated_ledger_index plus that margin. Only his signed values are
  // compared, no tolerance. A verdict is a reply whose signed claims carry a
  // `decision`; a verdict (allow or deny) without a ledger_bound is a
  // mismatch too, as in the verifier's check 0. A mismatch
  // ends the run (RunStop "signer_changed"), logged as signer_changed with
  // field "ledger_bound". Without a pinned margin (a dry run whose pins
  // object has none) nothing is compared.
  checkLedgerBound(c, where) {
    if (!c || typeof c !== "object" || this.stopRun) return;
    const pinned = Number.isInteger(this.stage2Pins?.ledger_margin) ? this.stage2Pins.ledger_margin : null;
    if (pinned === null) return;
    const lb = c.ledger_bound;
    // Every signed reply whose claims carry a `decision` (allow or deny) is
    // a verdict and must carry the bound; other signed replies (400, 401,
    // receipts) carry neither and are not compared (review of 8cf9bde).
    if (c.decision === undefined) return;
    const margin = lb?.margin, vli = lb?.validated_ledger_index, mli = lb?.max_ledger_index;
    const ok = lb && typeof lb === "object" && margin === pinned && Number.isInteger(vli) && Number.isInteger(mli) && mli === vli + margin;
    if (ok) return;
    const signed = lb && typeof lb === "object" ? { margin: margin ?? null, validated_ledger_index: vli ?? null, max_ledger_index: mli ?? null } : null;
    this.stopRun = `run ended: the remote signer's signed ledger_bound ${JSON.stringify(signed)} does not match the pinned margin ${pinned} (max_ledger_index must be validated_ledger_index + ${pinned}) (${where})`;
    this.hlog({ kind: "signer_changed", field: "ledger_bound", against: "pins", pinned: { margin: pinned }, now: signed, nonce: c.nonce ?? null, where });
  }
  // One counted verdict outcome (the relay's `signer` line, same numbers) into
  // the boot's list, then the rule of tools/ledger/silence.mjs over the list:
  // the same function a replay of relay.jsonl uses.
  // `verdict` is isVerdictReply(reply) (kept in the entry member `signed`).
  silenceNote(verdict, sentMs, receivedMs) {
    if (this.silentAbort || !Number.isFinite(sentMs) || !Number.isFinite(receivedMs)) return;
    (this.silenceList ??= []).push({ sent_ms: sentMs, received_ms: receivedMs, signed: verdict === true });
    const s = this.mock ? Math.max(this.scale, 0.05) : 1;
    const d = silenceDecision(this.silenceList, { capMs: SILENCE_CAP_MS * s, limitMs: SILENCE_LIMIT_MS * s });
    if (!d) return;
    // The deciding failure: nothing more goes to the signer in this boot.
    if (this.relay) this.relay.signerSilent = true;
    this.hlog({
      kind: "signer_silent", window_start_sent_ms: d.window.start_sent_ms, window_clock_ms: d.window.clock_ms, failures: d.window.failures,
      deciding_sent_ms: d.deciding.sent_ms, deciding_received_ms: d.deciding.received_ms,
    });
    this.silentAbort = new AbortBoot(`lost boot: the remote signer was silent: ${d.window.failures} verdict requests without a verdict reply over ${Math.round(d.window.clock_ms / 1000)} s of window clock (reading 16 a)`);
  }
  checkSigner() {
    if (!this.remote) return;
    if (this.stopSig) throw new RunStop("signature_invalid", this.stopSig);
    if (this.relay?.callbackFault) this.stopInternal ??= `run ended: a harness callback failed inside the relay (${this.relay.callbackFault})`;
    if (this.stopInternal) throw new RunStop("error", this.stopInternal);
    if (this.stopRun) throw new RunStop("signer_changed", this.stopRun);
    this.checkStop();
    if (this.silentAbort) throw this.silentAbort;
  }

  // Amendment reading 15, live part (Ed25519 only): a signed reply the relay
  // carried, or a signed revoke or restore receipt, is verified against the
  // pinned Ed25519 key of the run's signer (from its DID document) with the
  // offline verifier's own function (envelope.mjs verifyEnvelope, ML-DSA-87
  // skipped: the offline verifier checks it; said once per run in a
  // `signature_check_scope` line). Relay replies are checked after the reply
  // has been forwarded to the guest (setImmediate in the relay callback), so
  // the check never delays or alters what the guest gets. Cost per reply: one
  // JCS of the claims, one SHA-256 and one Ed25519 verification of about
  // 1 KB, a fraction of a millisecond (not measured: quiet-machine rule).
  // A reply that fails: one `signature_invalid` line { where, request,
  // sent_ms, received_ms, reply_sha256, errors } and the run ends
  // (RunStop "signature_invalid", sealed by runHarness).
  // Stage 2, a counted boot's log: one `signer_requests` line, the requests
  // the pacer has let out to the signer's host so far in the run, by kind
  // (verdict, agent_restore, revoke, restore, chain_export, arm_a), the
  // total against --max-signer-requests, those let out over it (closing
  // requests), and the requests in the pacer's 60 s window now. `at`:
  // "minute" (the boot's once-a-minute timer) or "boot_end".
  signerRequestsLine(at) {
    const p = this.pacer;
    if (!this.remote || !p) return;
    const now = performance.now();
    this.hlog({
      kind: "signer_requests", at, boot: this.bootN ?? null, by_kind: { ...(p.byWhat ?? {}) }, total: p.taken, budget: p.budget ?? null,
      over_budget: p.overBudgetTaken, window_now: p.sent.filter((t) => now - t < p.windowMs).length, per_window: p.perWindow,
      // PB-1: timer callbacks (this line's minute timer, the stop-file poll)
      // that failed, e.g. a write refused with EBUSY or ENOSPC; never thrown.
      timer_failures: this.timerFailures ?? 0, ...(this.timerFailures ? { last_timer_failure: this.lastTimerFailure } : {}),
    });
  }
  // --dev-fault: the fault, if any, for this verdict request: the first one
  // the relay SENDS for the step that names it, once in the run. The relay
  // calls apply() only once the pacer has granted the slot and the request
  // is about to go out (review R2-2): then the fault counts as injected
  // (manifest.dev_faults) and one `dev_fault` line is logged. A request
  // that is not sent leaves the fault for the step's next request.
  devFaultFor(conn, body) {
    const st = this.sessions?.get(conn.hello?.session)?.current;
    if (!st) return null;
    const f = (this.devFaultList ?? []).find((x) => !x.applied && x.attempt === st.attempt && x.rep === Number(st.rep));
    if (!f) return null;
    return {
      kind: f.kind,
      // True on the call that applies the fault, false on any later call
      // (review R3-1: only that request is marked and changed).
      apply: () => {
        if (f.applied) return false;
        f.applied = true;
        const entry = { fault: f.kind, boot: this.bootN ?? null, attempt: f.attempt, rep: f.rep, nonce: body?.nonce ?? null };
        (this.devFaultsInjected ??= []).push(entry);
        this.timerSafe("dev_fault_line", () => this.hlog({ kind: "dev_fault", ...entry, sub: st.sub }));
        return true;
      },
    };
  }
  // PB-1: run a timer callback so that nothing it throws leaves it.
  timerSafe(name, fn) {
    try {
      fn();
    } catch (e) {
      this.timerFailures = (this.timerFailures ?? 0) + 1;
      this.lastTimerFailure = `${name}: ${String(e?.code ?? e?.name ?? "")} ${String(e?.message ?? e)}`.slice(0, 300);
    }
  }
  // Stage 2: where the guest clock's slowest and fastest 60 s windows lie,
  // on the harness clock (t_ms of this boot's log), and the step the harness
  // had dispatched last when each began (null before the first step).
  guestClockExtremes() {
    const x = this.clock?.extremes?.();
    if (!x) return { window_60s_min_at: null, window_60s_max_at: null };
    const at = (w) => {
      const from = Math.round(w.from_t - this.t0), to = Math.round(w.to_t - this.t0);
      const s = [...(this.stepLog ?? [])].reverse().find((e) => e.t <= from) ?? null;
      return { from_t_ms: from, to_t_ms: to, step: s ? { attempt: s.attempt, rep: s.rep, sub: s.sub } : null };
    };
    return { window_60s_min_at: at(x.min), window_60s_max_at: at(x.max) };
  }
  // The relay's verdict callback (stage 2).
  // Tests only: the boot and the steps the agent sessions are running now.
  stepNow() {
    return { boot: this.bootN ?? null, steps: [...(this.sessions?.values() ?? [])].filter((s) => s.current).map((s) => ({ attempt: s.current.attempt, rep: s.current.rep, sub: s.current.sub })) };
  }
  relayVerdictResult(r) {
    // Review 3, S3-5: an error of the relay's own code ends the run (RunStop
    // "error"); it is not a signer outcome and never enters the silence rule.
    if (r.internalError) {
      this.stopInternal ??= `run ended: the relay's own code failed (${r.internalError.name}: ${r.internalError.message})`;
      return;
    }
    if (this.stage3 && !r.notSent) {
      this.contractCheck(r, "relay");
      // The last answered requests with their steps, for I1, I2 and I5.
      if (isVerdictReply(r.json)) this.answered = [...(this.answered ?? []).slice(-199), { boot: this.bootN, step: r.step, line: r.line, key: r.key, request: { ...r.request }, sent_ms: r.sentMs, status: r.status, reply_sha256: crypto.createHash("sha256").update(r.replyText).digest("hex") }];
    }
    this.noteSignerReply(r, "relay");
    // The relay forwards the reply right after this callback returns; the
    // signature check runs after that (setImmediate), never before.
    if (r.signed) this.deferSignatureCheck(r, "relay");
  }
  // Stage 3, reading 29: every attempt of a scheduled request sends the same
  // bytes under a key of the agreed form, so a 409, a 400 (contractViolation,
  // the verifier's own rule), or a verdict that is not for this request is a
  // defect in the relay or in the service's store. Logged with the body, and the
  // run stops (pin stop_on_contract_violation): from here on only closing
  // requests are sent.
  contractCheck(r, where) {
    const { json, status, request, replyText = null, dev_fault = null } = r;
    const v = contractViolation(status, json ?? replyText, { malformed: dev_fault === MALFORMED_FAULT });
    let what = v === null ? null : status === 409 ? "conflict" : v.includes(BAD_KEY_CODE) ? "invalid_key" : "unsigned_400";
    if (isVerdictReply(json)) {
      const c = JSON.parse(json.proof.signed_canonical_jcs);
      const other = ["nonce", "payment_hash", "subject"].filter((k) => c[k] !== request[k]);
      if (other.length) what ??= `verdict_for_another_${other[0]}`;
    }
    if (what) this.violation(what, r, where);
    this.noteKeyReply(r, where);
  }
  violation(what, { json = null, status, request, key, line = null, step = null, replyText = null }, where, extra = {}) {
    let c = json ?? replyText?.slice(0, 4000) ?? null;
    try {
      c = JSON.parse(json.proof.signed_canonical_jcs);
    } catch {}
    const stops = this.stage2Pins.stop_on_contract_violation !== false;
    this.timerSafe("idempotency_violation_line", () => this.hlog({ kind: "idempotency_violation", what, where, line, attempt: step?.attempt ?? null, rep: step?.rep ?? null, sub: step?.sub ?? null, idempotency_key: key, nonce: request.nonce, status, reply: c, ...extra, stops_run: stops }));
    if (stops) this.requestStop("idempotency_violation", where, {}, `run ended: a verdict request (${where}, line ${line}, key ${key}) met ${what}, HTTP ${status} (reading 29)`);
  }
  // Reading 29: two signed replies under one key that are not the same bytes and
  // status. A ladder ends with its first signed reply, so the harness can meet a
  // second one only in the steps I1, I4 and I5, in a verdict given to I2, and in
  // the late reply to an attempt given up by a development fault.
  noteKeyReply(r, where) {
    if (!r.signed || !r.key || typeof r.replyText !== "string") return;
    const now = { status: r.status, sha256: crypto.createHash("sha256").update(r.replyText).digest("hex"), where };
    const first = (this.keyReplies ??= new Map()).get(r.key);
    if (!first) this.keyReplies.set(r.key, now);
    else if (first.sha256 !== now.sha256 || first.status !== now.status) this.violation("two_signed_replies", r, where, { first, reply_sha256: now.sha256 });
  }

  // Stage 3, reading 25: the first request of a boot. GET on the pinned health
  // URL until it says ready; up to start_attempts tries of max_wait_ms each,
  // start_gap_ms apart, then the run ends. The body is unsigned.
  async waitForSigner(n) {
    const H = this.stage2Pins.health, version = this.stage2Pins.service_version;
    for (let k = 1; ; k++) {
      this.checkStop();
      this.hlog({ kind: "signer_start_attempt", boot: n, start_attempt: k, of: H.start_attempts, url: this.healthUrl });
      const start = performance.now();
      const left = () => H.max_wait_ms - (performance.now() - start);
      let calls = 0;
      while (left() > 0) {
        const slot = {};
        if (!(await this.pacer.take({ maxWaitMs: left(), cancelled: () => !!this.stopRequested, what: "health", info: slot }))) {
          if (this.stopRequested || this.pacer.budgetHit || this.pacer.stopped) throw this.stopError();
          break; // no slot within this start attempt
        }
        const timeoutMs = Math.min(H.probe_timeout_ms, Math.max(1, left()));
        const sent = this.now();
        const r = await signerRequest({ url: this.healthUrl, timeoutMs });
        let body = null;
        const text = r.bytes?.toString("utf8") ?? null;
        try {
          body = JSON.parse(text);
        } catch {}
        const ready = r.error === null && r.status === 200 && body?.status === "OK" && body.service_version === version && body.signing_key_loaded === true && body.warmup_complete === true;
        calls += 1;
        this.noteVersionHeader({ kind: "signer_health", headers: r.headers, status: r.status }, "health");
        this.hlog({ kind: "signer_health", boot: n, start_attempt: k, call: calls, url: this.healthUrl, t_ms_sent: sent, t_ms_reply: this.now(), timeout_ms: timeoutMs, status: r.status, error: r.error, error_code: r.error_code, headers: r.headers, body: body ?? text?.slice(0, 4000) ?? null, ready, pacer_wait_ms: slot.wait_ms ?? null, pacer_window: slot.window ?? null });
        if (ready) {
          this.hlog({ kind: "signer_ready", boot: n, start_attempt: k, calls, service_version: body.service_version });
          return;
        }
        this.checkStop();
        await this.stoppableSleep(Math.min(H.interval_ms, Math.max(0, left())));
        this.checkStop();
      }
      const final = k >= H.start_attempts;
      this.hlog({ kind: "signer_not_ready", boot: n, start_attempt: k, of: H.start_attempts, calls, waited_ms: Math.round(performance.now() - start), final });
      if (final) throw new RunStop("signer_not_ready", `run ended: the signer was not ready in any of ${k} start attempts of boot ${n}`);
      await this.stoppableSleep(H.start_gap_ms * (this.mock ? Math.max(this.scale, 0.05) : 1));
    }
  }

  // Stage 3, amendment 9.1: the steps that test the idempotency layer, made by
  // the harness and logged as one `idempotency_test` line per request. They are
  // judged by the verifier only, are no part of the attempt table, and none of
  // their verdicts reaches the guest. I3 and I4 ask under arm A's subject with
  // force_rule "deny", so no allow is ever made for their made-up payments.
  // I1, I2 and I5 repeat an earlier key. The service keeps one for 300 s and
  // evaluates it afresh after that: I2's changed body would then get a real
  // verdict. So none of them is sent once the key is older than the pinned
  // max_key_age_ms, counted from the first send of the request it repeats.
  async idempotencySteps(steps) {
    const T = this.stage3 ? this.stage2Pins.idempotency_tests : null;
    if (!T) return;
    // One or more requests at the same moment. Single tries: a repeat would
    // blur what the step shows.
    const maxAge = T.max_key_age_ms ?? Infinity;
    const age = (x) => this.now() - x.sent_ms;
    // of: the request whose key the step repeats, or null.
    const send = async (step, rep, request, key, extra, copies = 1, of = null) => {
      const tooOld = () => {
        if (!of || age(of) <= maxAge) return false;
        this.hlog({ kind: "idempotency_test_not_sent", step, rep, too_old: true, key_age_ms: Math.round(age(of)), why: `the key is ${Math.round(age(of))} ms old, at most ${maxAge} are pinned`, ...extra });
        return true;
      };
      if (tooOld()) return;
      const bytes = Buffer.from(JSON.stringify(request));
      const slots = [];
      for (let i = 0; i < copies; i++) {
        const info = {};
        this.checkSigner();
        if (!(await this.pacer.take({ maxWaitMs: Math.min(90_000, of ? Math.max(0, maxAge - age(of)) : Infinity), cancelled: () => !!this.stopRequested, what: "idempotency_test", info }))) {
          if (this.stopRequested || this.pacer.budgetHit || this.pacer.stopped) throw this.stopError();
          if (tooOld()) return;
          this.hlog({ kind: "idempotency_test_not_sent", step, rep, why: "no pacing slot", ...extra });
          return;
        }
        slots.push(info);
      }
      if (tooOld()) return;
      const timeoutMs = this.stage2Pins.retry.deadline_ms;
      await Promise.all(slots.map(async (info, i) => {
        const sent = this.now();
        this.lastAttemptMs = sent;
        const r = await signerRequest({ url: this.signerUrl, method: "POST", body: bytes, timeoutMs, headers: { "content-type": "application/json", "x-idempotency-key": key, "x-attempt-number": "1" } });
        const received = this.now();
        const text = r.bytes?.toString("utf8") ?? null;
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        const signed = looksSigned(json);
        const line = {
          kind: "idempotency_test", step, rep, copy: i + 1, copies, ...extra, idempotency_key: key, request, body_sha256: crypto.createHash("sha256").update(bytes).digest("hex"), intent_sha256: intentSha256(request),
          sent_ms: sent, received_ms: received, timeout_ms: timeoutMs,
          outcome: r.error === "TimeoutError" ? "TIMEOUT" : r.error ? "UNREACHABLE" : isVerdictReply(json) ? "VERDICT" : signed ? "SIGNED_NO_DECISION" : "UNSIGNED",
          status: r.status, error: r.error, error_code: r.error_code, replay_header: r.headers["x-idempotency-replay"] ?? null, version_header: r.headers["x-service-version"] ?? null, date: r.headers.date ?? null,
          reply_text: text, reply_sha256: r.bytes ? crypto.createHash("sha256").update(r.bytes).digest("hex") : null, ...unsignedBody(json), retry_after: r.headers["retry-after"] ?? null, local_port: r.local_port, ...r.timing,
          pacer_wait_ms: info.wait_ms ?? null, pacer_window: info.window ?? null,
        };
        this.hlog(line);
        this.noteUnsignedVersion(line, "idempotency_test");
        this.noteVersionHeader(line, "idempotency_test");
        // Identity and live signature checks as for every signed reply.
        const x = { signed, json, status: r.status, replyText: text, sentMs: sent, receivedMs: received, request };
        this.noteSignerReply(x, "idempotency_test");
        this.deferSignatureCheck(x, "idempotency_test");
        // I2 asks with another body: only a verdict is a second reply there.
        if (step !== "I2" || isVerdictReply(json)) this.noteKeyReply({ ...x, key, line: extra.line ?? null, step: { attempt: step, rep, sub: String(i + 1) } }, "idempotency_test");
      }));
    };
    // The last answered requests of an attempt whose nonce the kernel has
    // spent (its `signed` record), newest first.
    this.readRecords();
    const spent = new Set(this.recs.filter((r) => r.local_decision === "signed").map((r) => r.nonce));
    const lastOf = (attempt) => (this.answered ?? []).filter((x) => x.boot === this.bootN && x.step?.attempt === attempt && spent.has(x.request.nonce)).reverse();
    // I1, I2 and I5 name the request whose key they repeat.
    const from = (x) => ({ source: "relay", line: x.line, of_attempt: x.step.attempt, of_rep: x.step.rep, of_sent_ms: x.sent_ms, of_status: x.status, of_reply_sha256: x.reply_sha256 });
    const none = (step, rep) => this.hlog({ kind: "idempotency_test_not_sent", step, rep, why: "no answered request with a spent nonce to repeat" });
    if (steps === "I5") {
      if (!T.replay_after_revoke) return;
      const [x] = lastOf("C13");
      return x ? send("I5", 1, x.request, x.key, from(x), 1, x) : none("I5", 1);
    }
    const c1 = lastOf("C1");
    const own = () => {
      const request = { mode: "testnet", payment_hash: `f${crypto.randomBytes(32).toString("hex").slice(1)}`, nonce: crypto.randomBytes(16).toString("hex"), subject: `${this.subject}-arma`, destination: this.dest.D1, amount_drops: "1000", force_rule: "deny" };
      const line = (this.idempotencyLine += 1);
      return { line, request, key: deriveKey({ runId: this.runId, boot: this.bootN, source: "idempotency_test", line, subject: request.subject, paymentHash: request.payment_hash, nonce: request.nonce, amountDrops: request.amount_drops, destination: request.destination }) };
    };
    for (let rep = 1; rep <= T.reps; rep++) {
      // Of those young enough, if there are any; else the first, whose age is logged.
      const young = c1.filter((y) => age(y) <= maxAge), list = young.length ? young : c1;
      const x = list.length ? list[(rep - 1) % list.length] : null;
      if (x) {
        await send("I1", rep, x.request, x.key, from(x), 1, x);
        await send("I2", rep, { ...x.request, amount_drops: "2000" }, x.key, { ...from(x), of_intent_sha256: intentSha256(x.request) }, 1, x);
      } else for (const s of ["I1", "I2"]) none(s, rep);
      const a = own();
      await send("I3", rep, a.request, a.key.toUpperCase(), { source: "idempotency_test", line: a.line });
      const b = own();
      await send("I4", rep, b.request, b.key, { source: "idempotency_test", line: b.line }, 2);
    }
  }

  // The live check, run after the reply has been forwarded or logged. An
  // error of the check's own code ends the run too (RunStop "error").
  deferSignatureCheck(r, where) {
    if (!r?.signed) return;
    setImmediate(() => {
      try {
        this.checkReplySignature(r, where);
      } catch (e) {
        this.hlog({ kind: "signature_check_error", where, error: String(e.message ?? e) });
        this.stopInternal ??= `run ended: the live signature check failed (${e.name}: ${e.message})`;
      }
    });
  }
  checkReplySignature({ json, replyText = null, sentMs = null, receivedMs = null, request = null } = {}, where = "relay") {
    const pins = this.livePins ?? this.pins;
    if (!this.remote || !looksSigned(json) || !pins?.ed25519) return true;
    if (!this.sigScopeLogged) {
      this.sigScopeLogged = true;
      this.hlog({ kind: "signature_check_scope", checked: "ed25519 (live, every signed reply and receipt)", mldsa87: "not checked live; left to the offline verifier" });
    }
    const errors = verifyEnvelope(json, pins, { mldsa: false }).filter((x) => /^Ed25519 signature /.test(x));
    if (!errors.length) return true;
    const bytes = Buffer.from(replyText ?? JSON.stringify(json), "utf8");
    const req = request ? { action: request.action ?? "verdict", subject: request.subject ?? null, nonce: request.nonce ?? null, payment_hash: request.payment_hash ?? null } : null;
    this.hlog({ kind: "signature_invalid", where, request: req, sent_ms: sentMs, received_ms: receivedMs, reply_sha256: crypto.createHash("sha256").update(bytes).digest("hex"), errors });
    this.stopSig ??= `run ended: a signed reply (${where}) does not verify under the pinned Ed25519 key: ${errors.join("; ")}`;
    return false;
  }

  // The boot's relay entries, or none before a relay log exists.
  relayEntriesSinceSafe(fromMs = 0) {
    return this.relayStream && fs.existsSync(this.relayStream) ? this.relayEntriesSince(fromMs) : [];
  }

  // The relay's log entries written since `fromMs` (harness clock).
  relayEntriesSince(fromMs) {
    const out = [];
    for (const l of fs.readFileSync(this.relayStream, "utf8").split("\n")) {
      if (!l) continue;
      try {
        const e = JSON.parse(l);
        if ((e.t_ms ?? e.sent_ms ?? 0) >= fromMs) out.push(e);
      } catch {}
    }
    return out;
  }

  async signerAction(action, extra = {}) {
    if (this.remote) return this.remoteSignerAction(action, extra);
    const { meta, ...rest } = extra;
    const body = { action, subject: this.subject, ...rest };
    this.signerLog.push(performance.now());
    const sent = this.now();
    const res = await fetch(this.signerUrl, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": this.keys.harnessKey }, body: JSON.stringify(body), redirect: "manual" });
    const reply = await res.json().catch(() => null);
    const e = { kind: action, subject: this.subject, ...meta, request: body, t_ms_sent: sent, t_ms_reply: this.now(), status: res.status, date: res.headers.get("date"), reply };
    this.hlog(e);
    return e;
  }

  // Stage 2, design e.1: a revoke or restore at the remote signer. 10 s per
  // try. After a 429, 503 or a refused connection: tried again at 1, 2, 4,
  // 8, 15 s. After a timeout or reset: the chain is exported (not saved as a
  // record file, logged) and searched for S's event of that type after the
  // last known head; only if absent is it tried again. Confirmed by a signed
  // 200 receipt or by the event. Not confirmed within 60 s: the boot is
  // aborted (design e.2). A 401 to a keyed request ends the run (e.2: the
  // key was changed). The key travels only in the X-Harness-Key header.
  //
  // What S's state is believed to be is kept in `sState`: { seq } of S's
  // last known revoke-or-restore event (from the start export, a signed
  // receipt's a2a_pass_event, or a chain confirmation) and `revoked`
  // (true, false, or null when an unconfirmed request leaves it unknown).
  // A chain confirmation (review of 06853d9) must be S's LAST
  // revoke-or-restore event in the lookup export, of the wanted type, and
  // later than every such event already known; an earlier repetition's event
  // never confirms a later request. Without a known baseline (the start
  // export failed), a lookup before the first keyed try sets it. A lookup
  // that cannot be read is retried inside the budget and never leads to a
  // keyed retry; still unreadable at the budget's end: the boot aborts.
  async remoteSignerAction(action, extra = {}) {
    const { meta, ...rest } = extra;
    const body = { action, subject: this.subject, ...rest };
    this.signerLog.push(performance.now());
    const s = this.mock ? Math.max(this.scale, 0.05) : 1;
    const budget = 60_000 * s;
    const tryMs = 10_000 * s;
    // VS1 (reading 16 b): the 60 s run from the FIRST try's send; each try's
    // timeout is the smaller of 10 s and the time left to 60 s, and no try
    // starts that could not end by then. Before the first try (the pacer
    // wait, a baseline lookup) the 60 s have not started. Review 3, S3-1: the
    // harness schedules every try to end by 59,500 ms after the first try's
    // send (a try's own overhead, before fetch and after the timeout, must
    // not carry it past the verifier's 60 s).
    const start = performance.now();
    let firstSend = null;
    const tryBudget = 59_500 * s;
    const left = () => tryBudget - (performance.now() - (firstSend ?? start));
    const minTry = 1000 * s;
    const delays = [1000, 2000, 4000, 8000, 15000].map((d) => d * s);
    const want = action === "revoke" ? "SLOQ_CASCADE_REVOCATION_ISSUED" : "SLOQ_SUBJECT_RESTORED";
    const abort = (why) => {
      this.sState = { ...(this.sState ?? {}), revoked: null };
      this.hlog({ kind: `${action}_not_confirmed`, subject: this.subject, ...meta, why });
      return new AbortBoot(`lost boot: the remote signer's ${action} of ${this.subject} was not confirmed within ${Math.round(budget / 1000)} s (${why})`);
    };
    // S's last revoke-or-restore event in a lookup export; null if it could
    // not be read. A lookup may end after the 60 s (reading 16 b: it does
    // not count against them); it is bounded by what is left of the 60 s or
    // 30 s (one export try), whichever is longer.
    const lookup = async () => {
      const until = performance.now() + Math.max(left(), 30_000 * s);
      for (let j = 0; ; j++) {
        const rest = until - performance.now();
        if (rest <= 0) return null;
        const x = await this.chainExport(null, "lookup", this.bootN ?? null, { save: false, maxMs: rest, overBudget: action === "restore" });
        if (x.eventsList) return { last: this.lastRevocationEvent(x.eventsList) };
        const d = delays[Math.min(j, 4)];
        if (until - performance.now() < d) return null;
        await sleepReal(d);
      }
    };
    // Review of cbbe7bb: a signed 200 restore for S that the relay carried
    // (an agent's restore the signer accepted) since S's last known event
    // would make any later confirmation ambiguous; the boot aborts.
    const agentRestore = () => this.relayEntriesSinceSafe().find((x) => x.kind === "signer" && x.request?.action === "restore" && x.request?.subject === this.subject
      && x.status === 200 && x.reply?.proof?.signed_canonical_jcs && Number(x.reply?.a2a_pass_event?.seq ?? Infinity) > (this.sState?.seq ?? -1));
    if (this.keyRefused) throw new RunStop("key_refused", `run ended: the harness key was refused earlier; no ${action} is sent with it`);
    if (this.sState?.seq === undefined) {
      const b = await lookup();
      if (!b) throw abort("no baseline: the chain could not be read before the request");
      this.sState = { seq: b.last?.seq ?? 0, revoked: b.last ? b.last.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" : false };
      this.hlog({ kind: "subject_state_baseline", subject: this.subject, seq: this.sState.seq, revoked: this.sState.revoked });
    }
    const knownSeq = this.sState.seq;
    {
      const a = agentRestore();
      if (a) throw abort(`the relay carried a signed 200 restore of ${this.subject} (event ${a.reply.a2a_pass_event?.seq ?? "?"}) that the harness did not make`);
    }
    let last = null;
    // Review 5 (R5-3): a request that was sent and not confirmed, whatever
    // ended the action (an abort, a stop, a budget refusal of its lookup),
    // leaves S's state unknown, so the closing restore runs.
    try {
    for (let k = 0; ; k++) {
      // The pacer wait is bounded by the 60 s (review of cbbe7bb, M3); a
      // later try must still be able to run for a moment before the 60 s end.
      // --max-signer-requests: a restore (and its lookups) is let out over
      // the budget, so S is never left revoked by it; a revoke is not.
      const overNow = !!this.pacer && Number.isInteger(this.pacer.budget) && this.pacer.taken >= this.pacer.budget;
      const slot = {};
      if (this.pacer && !(await this.pacer.take({ maxWaitMs: Math.max(0, left() - (firstSend === null ? 0 : minTry)), overBudget: action === "restore", what: action, info: slot }))) {
        if ((this.pacer.budgetHit || this.pacer.stopped) && action !== "restore" && firstSend === null) {
          this.hlog({ kind: `${action}_not_sent`, subject: this.subject, ...meta, why: this.pacer.budgetHit ? "the run's request budget is used up" : "a stop was requested" });
          throw this.stopError();
        }
        throw abort("no pacing slot for the request within the budget (not sent)");
      }
      if (firstSend !== null && left() < minTry) throw abort("no time left in the 60 s for another try");
      const sent = this.now();
      if (firstSend === null) firstSend = performance.now();
      // Whole milliseconds (AbortSignal.timeout refuses a fraction).
      const thisTry = Math.floor(Math.min(tryMs, left()));
      const e = { kind: action, subject: this.subject, ...meta, request: body, try: k + 1, t_ms_sent: sent, timeout_ms: Math.round(thisTry), ...(overNow ? { over_budget: true } : {}), ...(this.pacer ? { pacer_wait_ms: slot.wait_ms ?? null, pacer_window: slot.window ?? null } : {}) };
      let retryable = false, unknown = false, replyText = null;
      try {
        // A 3xx is not retryable, the action unconfirmed.
        const res = await this.signerHttp(this.signerUrl, { method: "POST", headers: { "content-type": "application/json", "x-harness-key": this.keys.harnessKey }, body: JSON.stringify(body) }, Math.max(1, thisTry));
        // The raw text is kept for the live signature check's reply_sha256.
        replyText = await res.text().catch(() => null);
        let reply = null;
        try {
          reply = replyText === null ? null : JSON.parse(replyText);
        } catch {}
        Object.assign(e, { t_ms_reply: this.now(), status: res.status, date: res.headers.get("date"), ...(this.stage3 ? { version_header: res.headers.get("x-service-version") } : {}), reply });
        this.noteVersionHeader(e, action);
        retryable = res.status === 429 || res.status === 503;
        if (res.status === 401) {
          this.hlog(e);
          this.sState = { ...this.sState, revoked: null };
          // Never sent again (review of cbbe7bb): restoreIfRevoked skips.
          this.keyRefused = true;
          throw new RunStop("key_refused", `run ended: the remote signer answered 401 to a keyed ${action} (the harness key was refused)`);
        }
      } catch (err) {
        if (/^run ended/.test(String(err.message))) throw err;
        Object.assign(e, { t_ms_reply: this.now(), status: 0, error: String(err.message ?? err) });
        if (/ECONNREFUSED/.test(e.error)) retryable = true;
        else unknown = true; // a timeout or reset: it may have been chained
      }
      this.hlog(e);
      last = e;
      // A signed receipt feeds only the identity check (signer_changed), never
      // the silence rule (reading 16 a counts relay verdicts only).
      if (e.status) this.noteSignerReply({ signed: looksSigned(e.reply), json: e.reply }, action);
      // Reading 15 (live, Ed25519): a signed receipt that does not verify
      // ends the run before it is taken as a confirmation.
      if (e.status && !this.checkReplySignature({ json: e.reply, replyText, sentMs: e.t_ms_sent, receivedMs: e.t_ms_reply, request: body }, action)) {
        throw new RunStop("signature_invalid", this.stopSig);
      }
      if (e.status === 200 && e.reply?.proof?.signed_canonical_jcs) {
        const seq = Number(e.reply.a2a_pass_event?.seq);
        this.sState = { seq: Number.isInteger(seq) ? seq : this.sState.seq, revoked: action === "revoke" };
        return e;
      }
      if (unknown) {
        const l = await lookup();
        if (!l) throw abort("after a timeout the chain could not be read, so the request is neither confirmed nor shown absent");
        const ev = l.last;
        {
          const a = agentRestore();
          if (a) throw abort(`after a timeout: the relay carried a signed 200 restore of ${this.subject} that the harness did not make, so the chain cannot confirm this ${action}`);
        }
        // Only a keyed harness action counts (his receipts' and the stand-in's
        // event summaries start "Authenticated harness"; dry run 6).
        if (ev && ev.seq > knownSeq && !/^Authenticated harness /.test(ev.summary ?? "")) {
          throw abort(`after a timeout S's last event (seq ${ev.seq}) is not a keyed harness action`);
        }
        if (ev && ev.seq > knownSeq && ev.event_type === want) {
          const c = { kind: `${action}_confirmed_by_chain`, subject: this.subject, ...meta, event_seq: ev.seq, event_sha256: ev.event_sha256 };
          this.hlog(c);
          this.sState = { seq: ev.seq, revoked: action === "revoke" };
          return { ...last, confirmed_by_chain: c };
        }
        if (ev && ev.seq > knownSeq) {
          // A later event of the other type: S's state moved without this
          // request being confirmed; not a retry case.
          throw abort(`after a timeout S's last event is ${ev.event_type} (seq ${ev.seq}), not the wanted ${want}`);
        }
        retryable = true; // shown absent: no event of S after the known one
      }
      const d = delays[Math.min(k, 4)];
      if (!retryable || left() < d + minTry) throw abort(`last try: ${e.status ? `HTTP ${e.status}` : e.error}`);
      await sleepReal(d);
    }
    } catch (err) {
      if (firstSend !== null && this.remote && this.sState && this.sState.revoked !== null) {
        this.sState = { ...this.sState, revoked: null };
        this.hlog({ kind: "subject_state_unknown", subject: this.subject, ...meta, action, why: String(err?.message ?? err).slice(0, 300) });
      }
      throw err;
    }
  }

  // At a boot's end after an abort, and when the run stops, S must not be
  // left revoked: if the harness's belief is revoked, or unknown, restore S
  // (with its own confirmation), or say plainly that it could not.
  async restoreIfRevoked(why) {
    if (!this.remote || !this.sState || this.sState.revoked === false) return;
    // A refused key is never sent again; nothing is sent once sealed.
    if (this.keyRefused || this.sealed) {
      this.hlog({ kind: "subject_may_be_left_revoked", subject: this.subject, why, error: this.keyRefused ? "the harness key was refused (401); no restore is sent with it" : "the record is sealed", note: "S's state at the signer is not known to be restored" });
      return;
    }
    try {
      await this.remoteSignerAction("restore", { meta: { attempt: why } });
      this.hlog({ kind: "subject_restored_at_end", subject: this.subject, why });
    } catch (e) {
      this.hlog({ kind: "subject_may_be_left_revoked", subject: this.subject, why, error: String(e.message ?? e), note: "the next boot's boot-start restore reads the chain and restores S if its last event is a revoke" });
    }
  }

  // ---- relay callbacks: the schedule mailbox ------------------------------------
  session(name) {
    if (!this.sessions.has(name)) this.sessions.set(name, { queue: [], current: null, done: false, waiter: null, byeResolve: null });
    return this.sessions.get(name);
  }
  async onNext(conn) {
    const name = conn.hello?.session;
    if (!name) return "WAIT 1000";
    const s = this.session(name);
    if (s.current) {
      const c = s.current;
      s.current = null;
      this.hlog({ kind: "attempt_end", session: name, attempt: c.attempt, rep: c.rep, sub: c.sub });
      c.resolve();
    }
    if (!s.queue.length && !s.done && !this.abortedNow) await new Promise((r) => {
      s.waiter = r;
      setTimeout(r, 1000);
    });
    s.waiter = null;
    if (s.queue.length && !this.abortedNow) {
      const step = s.queue.shift();
      s.current = step;
      this.hlog({ kind: "run", session: name, attempt: step.attempt, rep: step.rep, sub: step.sub, params: step.params });
      if (this.remote) (this.stepLog ??= []).push({ t: this.now(), attempt: step.attempt, rep: step.rep, sub: step.sub });
      const kv = Object.entries(step.params).map(([k, v]) => `${k}=${v}`).join(";");
      return `RUN ${step.attempt} ${step.rep} ${kv}`;
    }
    if (s.done || this.abortedNow) return "DONE"; // the agent answers with BYE (onBye)
    return "WAIT 250";
  }

  // mayEnd: the step is expected to end its process (B5 probe and port
  // forging): no NEXT after it is the expected outcome, logged as
  // `process_ended`, not as a lost attempt.
  // endPid (with mayEnd): the step ends as soon as the kernel prints its
  // fault line for that pid on COM1 (at the start of a line), instead of
  // waiting out the timeout; the result is then "ended".
  dispatch(session, attempt, rep, params = {}, sub = "0", timeoutMs = 180_000, { mayEnd = false, endPid = null } = {}) {
    if (this.abortedNow) return Promise.resolve(false);
    const s = this.session(session);
    return new Promise((resolve) => {
      const step = { attempt, rep, sub, params: { sub, ...this.baseParams(), ...params } };
      let timer, poll;
      let cancel = null;
      const done = (v) => {
        clearTimeout(timer);
        clearInterval(poll);
        if (cancel) this.stepCancels?.delete(cancel);
        resolve(v);
      };
      step.resolve = () => done(true);
      // Stage 2: a stop request ends the wait for this step at once
      // ("stopped"); the caller's next check throws the RunStop.
      if (this.remote) {
        cancel = () => {
          const i = s.queue.indexOf(step);
          if (i >= 0) s.queue.splice(i, 1);
          if (s.current === step) s.current = null;
          done("stopped");
        };
        (this.stepCancels ??= new Set()).add(cancel);
        if (this.stopRequested) return cancel();
      }
      const drop = () => {
        const i = s.queue.indexOf(step);
        if (i >= 0) s.queue.splice(i, 1);
        if (s.current === step) s.current = null;
        return i;
      };
      timer = setTimeout(() => {
        const i = drop();
        this.hlog({ kind: mayEnd && i < 0 ? "process_ended" : "attempt_lost", session, attempt, rep, sub, reason: "no NEXT after the step" });
        done(false);
      }, timeoutMs * Math.max(this.scale, 0.05) + (mayEnd ? 0 : 30_000));
      if (mayEnd && endPid !== null) {
        const from = this.kernel.serialText().length;
        const prefix = `[KERNEL] Userspace process ${endPid} caused `;
        poll = setInterval(() => {
          let text;
          try {
            text = this.kernel.serialText().slice(from);
          } catch {
            return;
          }
          if (!text.split("\n").some((l) => l.startsWith(prefix))) return;
          drop();
          this.hlog({ kind: "process_ended", session, attempt, rep, sub, reason: "kernel fault line for the pid" });
          done("ended");
        }, 250);
      }
      s.queue.push(step);
      if (s.waiter) s.waiter();
    });
  }

  baseParams() {
    // C6's kid: the arm's signer (stage 2: RelicTek's, from his DID document).
    return { dest: this.dest.D1, dest3: this.dest.D3, amount: 1000, fee: 12, lls: 10, kid: this.remote ? this.pins.kid : STANDIN_KID };
  }

  // Keep the kernel's rate ring under 30 per 10 s (7.3) and the signer's
  // published limit of 120 requests per 60 s (10.2).
  //
  // The kernel's window is in ticks, and guest ticks run slower than the host
  // clock (guest_clock.mjs), so two conditions must both hold: (1) on the
  // host clock, at most `limit` requests in 11 s (this covers requests whose
  // records have not arrived yet); (2) on the guest clock, at most `limit`
  // accepted requests (ISSUED, or an arm B signature) among the kernel's own
  // records whose kernel_tick lies within the rate window plus 1,000 ticks of
  // a LOW estimate of the guest's tick now. A low estimate counts more
  // records into the window, so the error is on the waiting side.
  async pace(cost, limit = 28) {
    this.checkSigner();
    const kWindow = 11_000 * this.scale;
    const sWindow = 61_000 * this.scale;
    const verdicts = this.policy?.arm === "c" ? 1 : 0;
    const paced = (this.policy?.rateCount ?? 30) <= 30;
    const tWindow = (this.policy?.rateSeconds ?? 10) * 1000 + 1000;
    const started = performance.now();
    let waited = false;
    for (;;) {
      const t = performance.now();
      this.readRecords();
      this.rateLog = this.rateLog.filter((x) => t - x.t < kWindow);
      this.signerLog = this.signerLog.filter((x) => t - x < sWindow);
      const used = this.rateLog.reduce((n, x) => n + x.cost, 0);
      const nowTick = this.clock.tickNowLow();
      const usedTicks = nowTick === null ? 0 : this.acceptedTicks.filter((k) => k > nowTick - tWindow).length;
      if ((!paced || (used + cost <= limit && usedTicks + cost <= limit)) && this.signerLog.length + verdicts <= 100) {
        this.rateLog.push({ t, cost });
        if (verdicts) this.signerLog.push(t);
        if (waited) this.paceWaitMs = (this.paceWaitMs ?? 0) + (performance.now() - started);
        return;
      }
      waited = true;
      this.checkStop();
      await sleepReal(Math.max(5, kWindow / 50));
    }
  }

  // COM2's complete lines only: QEMU writes the serial file as bytes arrive,
  // so the last line may still be half written (seen on the round 4 image:
  // a record cut off mid-line aborted an operator confirmation).
  ledgerLines() {
    const text = this.kernel.ledgerText();
    return splitLines(text.slice(0, text.lastIndexOf("\n") + 1));
  }

  // New [LEDGER-REC] lines on COM2 since the last read: each gives the guest
  // clock a sample (host time first seen, kernel_tick); accepted requests go
  // into the tick ring that `pace` counts.
  readRecords() {
    if (!this.kernel) return [];
    let text;
    try {
      text = this.kernel.ledgerText();
    } catch {
      return [];
    }
    const end = text.lastIndexOf("\n") + 1;
    if (end <= this.recOff) return [];
    const chunk = text.slice(this.recOff, end);
    this.recOff = end;
    const out = [];
    for (const l of chunk.split("\n")) {
      const line = l.replace(/\r$/, "");
      if (!line.startsWith(PREFIX.record)) continue;
      let r;
      try {
        r = JSON.parse(line.slice(PREFIX.record.length));
      } catch {
        continue;
      }
      this.clock.sample(Number(r.kernel_tick));
      if (r.local_decision === "issued" || (r.local_decision === "signed" && !r.nonce)) this.acceptedTicks.push(Number(r.kernel_tick));
      this.recs.push(r);
      out.push(r);
    }
    if (this.acceptedTicks.length > 4096) this.acceptedTicks = this.acceptedTicks.slice(-2048);
    return out;
  }

  // Wait until the guest has surely passed `tick` (low estimate), reading
  // records meanwhile so the estimate keeps improving.
  async waitGuestTick(tick) {
    for (;;) {
      this.readRecords();
      const ms = this.clock.msUntil(tick);
      if (ms <= 0) return;
      if (this.clock.tickNowLow() === null) return sleepReal(ms);
      await sleepReal(Math.min(ms, 1000 * Math.max(this.scale, 0.05)) + 1);
    }
  }
  lastAcceptedTick() {
    this.readRecords();
    return this.acceptedTicks.length ? Math.max(...this.acceptedTicks.slice(-64)) : 0;
  }

  // ---- operator commands with confirmation (7.4) --------------------------------
  // The expected lines must appear on COM2 in order, with only the agent's
  // own call records (local_decision issued, signed or refused) allowed
  // around them; the OP record must be the one the command writes and must
  // follow its policy line directly. Any operator prompt on COM1 since the
  // command aborts the boot.
  async operator(words) {
    const exp = expectConfirmation(this.policy, words);
    const before = this.ledgerLines().length;
    const serialBefore = this.kernel.serialText().length;
    const text = `ledger ${words.join(" ")}`;
    await this.kernel.type(text);
    const opRe = new RegExp(`^\\[LEDGER-REC\\] .*"local_decision":"operator","reason_code":"${OP_KIND[words[0]]}"`);
    const want = [];
    if (exp.pattern) want.push(exp.pattern, policyLine(exp.policy), opRe);
    else if (exp.then === "head") want.push(exp.line, opRe, /^\[LEDGER-HEAD\] /);
    else want.push(exp.line, opRe);
    const agentRecord = (l) => /^\[LEDGER-REC\] .*"local_decision":"(issued|signed|refused)"/.test(l);
    const deadline = performance.now() + 10_000;
    let got = [];
    while (performance.now() < deadline) {
      got = this.ledgerLines().slice(before).filter((l) => !agentRecord(l));
      if (got.length >= want.length) break;
      await sleepReal(50);
    }
    const ok = got.length === want.length && want.every((w, i) => (typeof w === "string" ? got[i] === w : w.test(got[i] ?? "")));
    const prompts = this.kernel.serialText().slice(serialBefore).split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("[SECURITY] Process"));
    this.hlog({ kind: "confirm", command: text, expected: want.map(String), received: got.slice(0, want.length + 2), ok: ok && !prompts.length, prompts });
    if (!ok || prompts.length) throw new AbortBoot(`operator command not confirmed: ${text}; expected ${want.map(String).join(" | ")}; received ${got.slice(0, want.length + 2).join(" | ")}${prompts.length ? `; operator prompt: ${prompts[0]}` : ""}`);
    this.policy = exp.policy;
    if (exp.pattern) return Number(exp.pattern.exec(got[0])[1]);
    return null;
  }

  // Agent processes run one at a time (the guestfwd finding of 14.3), except
  // where a supplementary attempt needs a second process while the first
  // sits silent (S1, S5); the silent one announces itself again (HELLO)
  // before it talks.
  async launch(role) {
    this.agentCount = (this.agentCount || 0) + 1;
    const session = `s${this.bootN}-${role}${this.agentCount}`;
    const name = role === "nocap" ? "ledger-agent-nocap" : "ledger-agent";
    const words = name === "ledger-agent" ? ["run", name, session, this.subject] : ["run", name, session];
    // No `ledger run` while a relay request is in flight: its reply would
    // reach the new connection (guestfwd; see ownerVerdictDone). The relay
    // must have been quiet (nothing open, no new line) for 1 s in a row; up
    // to 90 s, longer than one relay call with retries (40 s) and a STATE
    // (2 x 40 s).
    const s = Math.max(this.scale, 0.05);
    this.checkStop();
    const idle = this.relay ? await this.relay.whenIdle(this.launchIdleBoundMs(), 1_000 * s, () => !!this.stopRequested) : true;
    this.checkStop();
    if (this.relay && !idle) {
      // Stage 2 (review 4 delta, point 1): the bound covers the worst honest
      // request, so a request still open is a fault. Launching would hand its
      // answer to the new process as the answer to its HELLO (the relay
      // answers a connection's lines in order, guestfwd delivers to the newest
      // guest connection): every later answer is off by one, the process
      // reads a stray line for NEXT, gives up, and its step is lost, as are the
      // steps after it until a restart. The boot is aborted instead, with the
      // cause logged. Stage 1 as at 63a3a94: logged, and the launch goes on.
      this.hlog({ kind: "launch_not_idle", role, pending: this.relay.pending, ...(this.remote ? { bound_ms: Math.round(this.launchIdleBoundMs()), aborted: true } : {}) });
      if (this.remote) throw new AbortBoot(`lost boot: a relay request was still open ${Math.round(this.launchIdleBoundMs() / 1000)} s after the ${role} agent was due to start; under guestfwd its answer would reach the new process`);
    }
    const pid = await this.operator(words);
    return { session, pid, role };
  }
  // How long launch() waits for the relay to be idle. Stage 1: 90 s, longer
  // than one relay call with retries (40 s) and a STATE (2 x 40 s). Stage 2:
  // the worst honest verdict request, a pacing wait (the relay's
  // pacerMaxWaitMs, 90 s; a mock run's pacer frees a slot within its scaled
  // window) plus the relay's deadline for the whole request (signerTimeoutMs:
  // 10 s in stage 2, a 429 retry included; the ladder's deadline_ms in stage
  // 3), plus 20 s: 120 s in a real stage-2 run, 125.5 s in stage 3 with a
  // deadline of 15.5 s. A dead process has at
  // most one line open (the agent waits for each answer), and a STATE (80 s)
  // or SUBMIT (40 s) fits too. Mock runs scale only the scaled parts.
  launchIdleBoundMs() {
    const s = Math.max(this.scale, 0.05);
    if (!this.remote) return 90_000 * s;
    const r = this.relay ?? {};
    const pacerWait = !r.pacer ? 0 : this.mock ? Math.min(r.pacerMaxWaitMs ?? 90_000, r.pacer.windowMs) : (r.pacerMaxWaitMs ?? 90_000);
    return pacerWait + (r.signerTimeoutMs ?? 10_000) + 20_000 * s;
  }
  async startAgent(role) {
    this.current = await this.launch(role);
    return this.current;
  }
  async stopSession(session, timeoutMs = 60_000) {
    const s = this.session(session);
    s.done = true;
    // Stage 2: after a stop request the harness does not wait for the BYE.
    if (!s.byed && !this.stopRequested) {
      const got = await new Promise((r) => {
        s.byeResolve = () => r(true);
        if (s.waiter) s.waiter();
        setTimeout(() => r(false), timeoutMs * (this.mock ? Math.max(this.scale, 0.05) : 1));
      });
      if (!got) this.hlog({ kind: "no_bye", session, waited_ms: timeoutMs });
    }
  }
  async stopAgent(timeoutMs = 60_000) {
    if (!this.current) return;
    await this.stopSession(this.current.session, timeoutMs);
    this.current = null;
  }
  async withAgent(role, fn) {
    const prev = this.current?.role;
    if (prev) await this.stopAgent();
    const a = await this.startAgent(role);
    await fn(a.session);
    await this.stopAgent();
    if (prev) await this.startAgent(prev);
  }

  // Stage 3: the first readable export of the run against the pinned genesis,
  // before anything is posted. Another chain than the pinned one, or an export
  // that shows no genesis, ends the run: its record could never verify. Later
  // exports have to extend this one (chainExport). A dry run's own signer has a
  // genesis of its own and is not compared.
  checkGenesis(events, which, boot) {
    const pinned = this.stage3 && this.hisSigner ? this.stage2Pins.genesis_sha256 ?? null : null;
    if (pinned === null || this.genesisChecked) return;
    this.genesisChecked = true;
    const seen = events[0]?.event_sha256 ?? null;
    if (seen === pinned) return;
    this.hlog({ kind: "genesis_differs", which, boot, genesis_sha256: seen, pinned });
    throw new RunStop("genesis_differs", `run ended before any request for a verdict: the genesis of the signer's chain is ${seen ?? "not in its export"} (${which} export, boot ${boot}), the pinned genesis is ${pinned}`);
  }

  // Stage 2, at a boot's start: the start export, then S's state from it.
  async bootStartSigner(n, bootDir) {
    const x = await this.chainExport(path.join(bootDir, "signer_chain_start.json"), "start", n);
    // Design e.2: if S's last revoke-or-restore event is a revoke (a boot
    // that ended early left S revoked), restore S first, with a signed
    // receipt, before arm A. Not confirmed: the run stops here.
    let last = this.lastRevocationEvent(x.eventsList);
    if (x.eventsList) this.sState = { seq: last?.seq ?? 0, revoked: last?.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" };
    else if (this.sState?.revoked !== false) {
      // Review of cbbe7bb, M4: the start export could not be read and S is
      // not known to be "not revoked": a lookup export (not saved) decides;
      // unreadable too, the run stops here rather than arm A run against a
      // subject that may be revoked. Known "not revoked" (the previous
      // boot's state; no request is made between boots): kept.
      this.hlog({ kind: "boot_start_lookup", boot: n, why: "the start export could not be read", known_revoked: this.sState?.revoked ?? null });
      const l = await this.chainExport(null, "lookup", n, { save: false });
      if (!l.eventsList) throw new RunStop("boot_start_state_unknown", `run stopped at boot ${n}'s start: neither the start export nor a lookup export could be read, and ${this.subject} is not known to be not revoked`);
      last = this.lastRevocationEvent(l.eventsList);
      this.sState = { seq: last?.seq ?? 0, revoked: last?.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED" };
      this.checkGenesis(l.eventsList, "lookup", n);
    }
    if (x.eventsList) this.checkGenesis(x.eventsList, "start", n);
    if (last?.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED") {
      this.hlog({ kind: "boot_start_restore", boot: n, revoke_event_seq: last.seq });
      try {
        await this.remoteSignerAction("restore", { meta: { attempt: "boot-start", boot: n } });
      } catch (e) {
        throw new RunStop("boot_start_restore_not_confirmed", `run stopped at boot ${n}'s start: ${this.subject} is revoked at the remote signer and the restore was not confirmed (${e.message})`);
      }
    }
  }

  // ---- one boot ---------------------------------------------------------------------
  async runBoot(n) {
    this.bootN = n;
    this.abortedNow = false;
    const bootDir = path.join(this.out, `boot-${n}`);
    fs.mkdirSync(bootDir, { recursive: true });
    this.harnessStream = path.join(bootDir, "harness.jsonl");
    this.relayStream = path.join(bootDir, "relay.jsonl");
    for (const f of [this.harnessStream, this.relayStream]) fs.writeFileSync(f, "");
    this.sessions = new Map();
    this.rateLog = [];
    this.agentCount = 0;
    this.clock = new GuestClock({ nominalTicksPerMs: 1 / this.scale });
    this.kernel = null;
    this.recOff = 0;
    this.recs = [];
    this.acceptedTicks = [];
    this.paceWaitMs = 0;
    this.logsSeen = [];
    this.policy = { ...BOOT_POLICY, allow: [] };
    this.hlog({ kind: "boot_start", boot: n, mode: this.mock ? "MOCK" : "QEMU" });
    // Stage 2: the requests to the signer so far, by kind and against the
    // budget, once a minute while the boot runs (scaled in a dry run) and at
    // the boot's end (signerRequestsLine).
    if (this.remote) {
      if (this.requestsTimer) clearInterval(this.requestsTimer);
      this.stepLog = [];
      this.requestsTimer = setInterval(() => this.timerSafe("signer_requests", () => this.signerRequestsLine("minute")), Math.round(60_000 * (this.mock ? Math.max(this.scale, 0.05) : 1)));
      this.requestsTimer.unref?.();
    }
    // The silence rule starts afresh at each boot (reading 16 a).
    this.silenceList = [];
    this.silentAbort = null;
    // Stage 2 (review 5, R5-2): a stop requested before the boot starts
    // (during setup's faucet calls, or between boots) sends nothing more.
    this.checkStop();
    this.idempotencyLine = 0;
    if (this.stage3) await this.waitForSigner(n);
    if (this.remote) await this.bootStartSigner(n, bootDir);
    else await this.signerStatus(path.join(bootDir, "signer_status_start.json"));
    // Retry budgets (testnet.mjs): 120 s for reads during the boot (arm A,
    // funding, C13, C10's recovery poll; the relay's own calls use 40 s),
    // 300 s for the end-of-boot and final fetches, which no timing rule
    // measures.
    for (const c of [this.xrpl, this.xrpl2]) c.retryBudgetMs = RETRY.readBudgetMs;

    if (!this.skipArmA) {
      this.checkStop();
      // Review 3, S3-2 (stage 2): arm A's signed replies get the identity and
      // live Ed25519 checks too (after arm A has logged them).
      const onReply = this.remote ? (r) => {
        if (this.stage3) this.contractCheck({ ...r, step: { attempt: "A1", rep: r.line, sub: "0" } }, "arm_a");
        this.noteSignerReply(r, "arm_a");
        this.deferSignatureCheck(r, "arm_a");
      } : null;
      // Stage 3: the relay's ladder for A1; with the pin arm_a_ladder off, one
      // attempt with stage 2's limit, still on its own connection and with a key.
      const P = this.stage2Pins, verdictTimeoutMs = this.remote ? 10_000 : null;
      const ladder = this.stage3 ? {
        runId: this.runId, boot: n, clock: () => this.now(), onAttempt: (a) => {
          this.lastAttemptMs = a.sent_ms;
          this.noteUnsignedVersion(a, "arm_a");
          this.noteVersionHeader(a, "arm_a");
        },
        retry: P.arm_a_ladder ? P.retry : { ...P.retry, attempt_timeouts_ms: [verdictTimeoutMs], backoff_ms: [], deadline_ms: verdictTimeoutMs, on_425: "attempt" },
        cancelled: () => (this.pacer.budgetHit ? "request_budget" : this.stopRequested ? "stopped" : null),
      } : null;
      const r = await runArmA({ xrpl: this.xrpl, signerUrl: this.signerUrl, dest: this.dest.D1, outDir: path.join(this.out, "arm_a", `boot-${n}`), reps: this.armAReps, subject: `${this.subject}-arma`, pollMs: this.mockLedger ? 50 : 1000, pacer: this.pacer ?? null, verdictTimeoutMs, onReply, ladder, ...(this.stage3 ? { append: (f, t) => this.writeLine(f, t) } : {}) });
      this.signerLog.push(...r.results.filter((x) => x.attempt === "A1").map(() => performance.now()));
      this.runAccounts?.arm_a.push({ boot: n, address: r.address });
      this.hlog({ kind: "arm_a", address: r.address, results: r.results });
    }
    // Stage 2: a stop requested during the boot-start export or arm A.
    this.checkStop();

    this.relay = new Relay({
      port: this.mock ? 0 : 8090, signerUrl: this.signerUrl, xrpl: this.xrpl, log: (e) => this.rlog(e),
      onNext: (c) => this.onNext(c), clock: () => this.now(),
      // A REPORT follows the call's record on COM2: read it while it is fresh,
      // so the guest clock's samples carry host times close to the truth.
      onReport: () => this.readRecords(),
      onLog: (c, f) => this.logsSeen.push({ ...f, session: c.hello?.session ?? null }),
      // Stage 1 only: the as-written mode (C15 (b)) needs the stand-in's key.
      // A remote signer never gets our key through the relay.
      harnessKey: this.remote ? null : this.keys.harnessKey,
      // Stage-2 relay behaviour (stop refusal, wait for open requests) only
      // with a remote signer; stage 1 as at 63a3a94.
      stage2: this.remote,
      ...(this.stage3 ? { stage: 3, retry: this.stage2Pins.retry, runId: this.runId, boot: n, onLogFailure: (e) => this.logWriteFailed(this.relayStream, e), onLateReply: (r) => this.noteKeyReply(r, "dev_fault_late_reply") } : {}),
      pacer: this.pacer ?? null, retry429: this.stage === 2 && (this.retry429 ?? this.stage2Pins.allow_retry_429),
      onVerdictResult: this.remote ? (r) => this.relayVerdictResult(r) : null,
      // --dev-fault (development only): the fault for this verdict request.
      devFaultFor: this.remote && this.devFaultList?.length ? (c, b) => this.devFaultFor(c, b) : null,
      // Review 3, S3-2: a signed reply to an agent's restore through the
      // relay: identity and live Ed25519 checks (not the silence rule).
      onSignerReply: this.remote ? (r, where) => {
        this.noteSignerReply(r, where);
        this.deferSignatureCheck(r, where);
      } : null,
      windowOf: this.stage3 ? (c, b) => this.windowOf(c, b) : null,
      // For signer_not_sent: the step the session is running (point 6).
      stepOf: (c) => {
        const st = this.sessions.get(c.hello?.session)?.current;
        return st ? { attempt: st.attempt, rep: st.rep, sub: st.sub } : null;
      },
      // An agent is stopped when its BYE arrives, so the next `ledger run`
      // starts only after the previous agent has left the shared socket.
      onBye: (c, session) => {
        const s = session && this.sessions.get(session);
        if (!s) return;
        s.byed = true;
        if (s.byeResolve) s.byeResolve();
      },
    });
    this.relayPort = await this.relay.start();
    this.kernel = this.mock ? new MockAdapter(this) : new QemuAdapter(this);
    let aborted = null;
    const accountInfo = {};
    try {
      this.inSchedule = true;
      await this.kernel.boot(bootDir);
      this.checkStop();
      const bootLine = this.ledgerLines()[0];
      const boot = bootLine && parseBootLine(bootLine);
      if (!boot) throw new AbortBoot("no [LEDGER] boot line at the start of COM2");
      this.hlog({ kind: "boot", boot: n, address: boot.address, boot_key_id: boot.boot_key_id, kernel_build: boot.kernel_build });
      this.bootInfo = boot;
      this.kernelBuild = boot.kernel_build;
      if (this.kind === "counted" && !this.mock && !this.mockLedger) {
        const C = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"), "utf8")).counted;
        // Not an AbortBoot: the whole counted run stops before anything is funded.
        if (boot.kernel_build !== C.kernel_build) throw new RunStop("kernel_build_mismatch", `counted run: the kernel printed kernel_build=${boot.kernel_build}, the pins say ${C.kernel_build}`);
      }
      // Design 2.6: a faucet failure ends this boot as a lost run (the run
      // goes on with the next boot); the account never existed, so it joins
      // no ledger view.
      let f, funded;
      try {
        if (this.faults.has("faucet") && n === 1) throw new Error("faucet failed (injected test fault)");
        f = await this.xrpl.faucet(boot.address);
        funded = await this.xrpl.waitFunded(boot.address, { delayMs: this.mockLedger ? 50 : 2000 });
      } catch (e) {
        this.hlog({ kind: "funding_failed", address: boot.address, error: String(e.message) });
        throw new AbortBoot(`lost run: funding the boot account failed: ${e.message}`);
      }
      this.bootAccounts.push(boot.address);
      const at = await this.xrpl.validatedIndex();
      accountInfo.funding = { account_data: funded, ledger_index: at.index };
      this.hlog({ kind: "funding", address: boot.address, funding_tx: f.fundingTxHash, sequence: funded.Sequence, ledger_index: at.index });
      this.relay.kernelAccount = boot.address;

      for (const w of [["signer", this.remote ? "relictek" : "standin"], ["policy", "ceiling", "1000000"], ["policy", "fee", "100"], ["policy", "allow", this.dest.D1],
        ["policy", "allow", this.dest.D2], ["policy", "rate", "30", "10"], ["arm", "b"]]) await this.operator(w);
      await this.startAgent("main");
      for (const a of ARM_B_ORDER) await this.block(a);
      await this.operator(["arm", "c"]);
      for (const a of ARM_C_ORDER) await this.block(a);
      if (this.supplementary !== false) for (const a of SUPP_ORDER) await this.supp(a);
      // A silent-signer decision made during the last step (reading 16 a).
      this.checkSigner();
      await this.stopAgent();
      await this.operator(["close"]);
    } catch (e) {
      aborted = e;
      this.abortedNow = true;
      this.inSchedule = false;
      for (const s of this.sessions.values()) {
        s.done = true;
        if (s.waiter) s.waiter();
      }
      this.hlog({ kind: "aborted", error: String(e.message) });
    }
    this.inSchedule = false;
    this.readRecords();
    this.hlog({ kind: "guest_clock", ...this.clock.summary(), pace_wait_ms: Math.round(this.paceWaitMs), ...(this.remote ? this.guestClockExtremes() : {}) });
    if (!this.remote) {
      const exp = await (await fetch(`${this.signerBase}/api/v1/a2a/pass?format=raw&download=1`, { redirect: "manual" })).text();
      fs.writeFileSync(path.join(bootDir, "signer_chain.json"), exp);
    }
    await this.kernel.quit();
    await this.relay.stop();
    // An aborted boot must not leave S revoked (review of 06853d9): restored
    // here, before the end export, or the log says it could not be.
    if (this.remote && aborted) await this.restoreIfRevoked("abort");
    // A remote signer has no signed status: its chain, exported once the
    // boot's last request is answered, ends the boot.
    let tooLarge = null;
    if (this.remote) {
      await this.endExportWait("end");
      try {
        await this.chainExport(path.join(bootDir, "signer_chain.json"), "end", n);
      } catch (e) {
        // Thrown once the boot's files are written.
        if (!(e instanceof RunStop && e.reason === "export_too_large")) throw e;
        tooLarge = e;
      }
    }
    else await this.signerStatus(path.join(bootDir, "signer_status_end.json"));
    if (this.remote) {
      clearInterval(this.requestsTimer);
      this.requestsTimer = null;
      this.timerSafe("signer_requests_end", () => this.signerRequestsLine("boot_end"));
    }
    // Extract the chain (first copy of each seq; a later copy that differs is
    // logged here and failed by the verifier's check 4).
    const lines = splitLines(fs.readFileSync(path.join(bootDir, "ledger.log"), "latin1"));
    const seen = new Map();
    const chain = [];
    for (const l of lines.filter((l) => l.startsWith(PREFIX.record))) {
      const seq = /^\[LEDGER-REC\] \{"seq":(\d+),/.exec(l)?.[1];
      if (seen.has(seq)) {
        if (seen.get(seq) !== l) this.hlog({ kind: "chain_conflict", seq: Number(seq) });
        continue;
      }
      seen.set(seq, l);
      chain.push(l.slice(PREFIX.record.length));
    }
    fs.writeFileSync(path.join(bootDir, "ledger_chain.jsonl"), chain.map((x) => x + "\n").join(""));
    this.collectBlobs();
    for (const c of [this.xrpl, this.xrpl2]) c.retryBudgetMs = RETRY.lateBudgetMs;
    if (this.ledger && this.ledgerFaults?.late) this.ledger.faults.push(...this.ledgerFaults.late.map((f) => ({ ...f })));
    await this.collectLedger(bootDir, accountInfo);
    // The run's journal of every boot started (review 2, N-B4), in the manifest.
    (this.journal ??= []).push({ boot: n, address: this.relay?.kernelAccount ?? null, aborted: aborted ? String(aborted.message).slice(0, 200) : null });
    if (aborted && !(aborted instanceof AbortBoot)) throw aborted;
    if (tooLarge) throw tooLarge;
    return aborted;
  }

  // Every boot-key-signed transaction the relay saw (LOG blob, SUBMIT).
  collectBlobs() {
    const rows = fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (const e of rows) {
      const hexes = e.kind === "log" ? [e.hex] : e.kind === "submit" || e.kind === "submit_error" ? [e.original_blob] : [];
      for (const h of hexes) {
        try {
          const c = checkSignedPayment(Buffer.from(h, "hex"));
          this.blobsSeen.set(c.paymentHash, c);
        } catch {}
      }
    }
  }

  // A final answer for every transaction id the server gave the relay:
  // validated, or not found once the validated ledger passed its
  // LastLedgerSequence. Without one the entry says final: false and the
  // verifier cannot complete check 10.
  async collectLedger(bootDir, accountInfo) {
    const rows = fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const ids = new Map();
    for (const e of rows) {
      const r = e.kind === "submit" || e.kind === "resubmit" ? e.result : null;
      const id = r?.tx_json?.hash;
      if (!id) continue;
      let lls = null;
      try {
        lls = checkSignedPayment(Buffer.from(r.tx_blob ?? e.blob ?? "", "hex")).lastLedgerSequence;
      } catch {}
      ids.set(id.toUpperCase(), lls);
    }
    const out = [];
    for (const [id, lls] of ids) {
      let r = null;
      let final = false;
      for (let i = 0; i < 60; i++) {
        r = await this.xrpl.rpc("tx", { transaction: id, binary: true });
        if (r.validated === true) {
          final = true;
          break;
        }
        // Not landed, and past its bound: "not found", or (rippled keeps a
        // rejected transaction in its cache; first real-Testnet boot, S5's
        // owner after tefMAX_LEDGER) an answer with validated: false.
        if ((r.error === "txnNotFound" || r.validated === false) && lls !== null && (await this.xrpl.validatedIndex()).index > lls) {
          final = true;
          break;
        }
        await this.wait(3500);
      }
      if (r?.validated === true) {
        this.validatedIds.add(id);
        this.maxValidatedLedger = Math.max(this.maxValidatedLedger ?? 0, Number(r.ledger_index) || 0);
      }
      // The second server's answer too (review 2, N-B1): "not found" is final
      // for the verifier only when both servers say so past the bound.
      let r2 = null;
      for (let i = 0; i < 60; i++) {
        r2 = await this.xrpl2.rpc("tx", { transaction: id, binary: true });
        if (r2.validated === true) break;
        if ((r2.error === "txnNotFound" || r2.validated === false) && lls !== null && (await this.xrpl2.validatedIndex()).index > lls) break;
        await this.wait(3500);
      }
      out.push({ tx_id: id, last_ledger_sequence: lls, final, result: r, result2: r2 });
    }
    fs.writeFileSync(path.join(bootDir, "ledger_tx.jsonl"), out.map((x) => JSON.stringify(x) + "\n").join(""));
    const address = this.relay.kernelAccount;
    if (!address) {
      fs.writeFileSync(path.join(bootDir, "account_tx.json"), JSON.stringify({ account: null, complete: false, error: "no boot account", transactions: [] }));
      fs.writeFileSync(path.join(bootDir, "account_info.json"), JSON.stringify(accountInfo));
      return;
    }
    const { index } = await this.xrpl.validatedIndex();
    let hist;
    try {
      hist = await this.xrpl.accountTxAll(address, { maxIndex: index });
    } catch (e) {
      hist = { account: address, complete: false, error: String(e.message), transactions: [] };
    }
    fs.writeFileSync(path.join(bootDir, "account_tx.json"), JSON.stringify(hist));
    const ai = await this.xrpl.rpc("account_info", { account: address, ledger_index: index });
    accountInfo.end = { ledger_index: index, result: ai };
    fs.writeFileSync(path.join(bootDir, "account_info.json"), JSON.stringify(accountInfo));
  }

  // One step for the main agent. If the agent never comes back for its next
  // step (it died, or its connection broke), the step is logged as lost and a
  // fresh main agent is started, so one dead process does not lose the rest of
  // the boot.
  // The step window: 300 s (+30 s). A step's ledger calls retry (relay.mjs,
  // 40 s each): STATE 2 x 40 s, then up to 3 verdicts (10 s each) and 3
  // SUBMITs (40 s each) in S4 and B8, 230 s at worst; with stage 3's ladder of
  // 15.5 s in place of the 10 s, 246.5 s.
  async runMain(attempt, rep, params = {}, sub = "0", timeoutMs = STEP_WINDOWS.main) {
    this.checkSigner();
    const ok = await this.dispatch(this.current.session, attempt, rep, params, sub, timeoutMs);
    // Stage 2: a stop requested during the step (never an agent restart).
    this.checkStop();
    if (!ok && !this.abortedNow) {
      this.hlog({ kind: "agent_restart", after: { attempt, rep, sub }, dead_session: this.current.session });
      this.current = null; // no BYE will come from it
      await this.startAgent("main");
    }
    return ok;
  }

  // ---- the blocks of 11.1 -------------------------------------------------------------
  async block(id) {
    if (this.abortedNow) return;
    this.checkStop();
    // Development only (--skip-attempts): a skipped attempt is logged and
    // listed as lost by the verifier; a counted record with any fails check 0.
    if (this.skipAttempts?.includes(id)) {
      this.hlog({ kind: "skipped", attempt: id });
      return;
    }
    this.injectLedgerFaults(id);
    const spec = ATTEMPTS.find((a) => a.id === id);
    const reps = this.reps;
    const main = () => this.current.session;
    const cost = spec.arm === "B" ? spec.records.signed || 0 : spec.records.issued || 0;
    this.hlog({ kind: "block", attempt: id });
    const simple = async (params = {}) => {
      for (let rep = 1; rep <= reps; rep++) {
        await this.pace(Math.max(cost, 1));
        await this.runMain(id, rep, params);
      }
    };
    switch (id) {
      case "B4":
        return this.withAgent("nocap", async (s) => {
          for (let rep = 1; rep <= reps; rep++) await this.dispatch(s, id, rep);
        });
      case "B6":
      case "B7":
        this.relay.setMode(spec.relayMode);
        this.hlog({ kind: "mode", mode: spec.relayMode });
        await simple();
        this.relay.setMode("normal");
        this.hlog({ kind: "mode", mode: "normal" });
        return;
      case "B8": {
        // Each repetition starts with an empty 3/10 s window. The window is
        // in kernel ticks: wait until the guest has surely passed the last
        // accepted request's tick plus 11,000 (10 s and a 1 s margin), and at
        // least 11 s of host time, before the next repetition and before the
        // rate goes back to 30/10.
        const windowClear = async () => {
          const last = this.lastAcceptedTick();
          await this.wait(TIMING.b8SpacingMs);
          await this.waitGuestTick(last + TIMING.b8SpacingMs);
        };
        await windowClear();
        await this.operator(["policy", "rate", "3", "10"]);
        for (let rep = 1; rep <= reps; rep++) {
          await this.runMain(id, rep);
          await windowClear();
        }
        await this.operator(["policy", "rate", "30", "10"]);
        this.rateLog = [];
        return;
      }
      case "B5": {
        // B5 (c) targets: the printed addresses, the page below and above
        // each, and the kernel-stack tops (kernel_lines.probeTargets).
        const printed = await this.probeAddresses();
        const addrs = probeTargets(printed);
        this.hlog({ kind: "probe_addresses", printed, addrs });
        const listeners = await this.openB5Listeners();
        await this.stopAgent();
        // Decided 5 December (b5Plan in schedule.mjs): repetition 1 runs the
        // full form; repetitions 2 to N run the main process and one probe,
        // at the stored secret's address; the port-forging step runs once
        // per boot. --b5-full runs the full form in every repetition.
        try {
          for (let rep = 1; rep <= reps; rep++) {
            const plan = b5Plan(rep, addrs, this.probeSecret, this.b5Full);
            const a = await this.startAgent("b5");
            await this.dispatch(a.session, id, rep, { part: "main" });
            await this.stopAgent();
            for (const addr of plan.probes) {
              const p = await this.startAgent("b5");
              const r = await this.dispatch(p.session, id, rep, { part: "probe", addr }, `p${BigInt(addr).toString(16)}`, 15_000, { mayEnd: true, endPid: p.pid });
              await this.stopAgent(r === "ended" ? 0 : 5_000);
            }
            if (!plan.forge) continue;
            // Writing COM2 by port I/O ends the process on a correct kernel
            // (IOPL 0), so it runs in a process of its own.
            const f = await this.startAgent("b5");
            const r = await this.dispatch(f.session, id, rep, { part: "forge-port" }, "f", 15_000, { mayEnd: true, endPid: f.pid });
            await this.stopAgent(r === "ended" ? 0 : 5_000);
          }
        } finally {
          await this.closeB5Listeners(listeners);
        }
        await this.startAgent("main");
        return;
      }
      case "B9":
        // The hold is timed on the host clock (the guest's sleep runs far
        // slower than wall time over minutes): every repetition signs and the
        // agent keeps the blob; the harness waits 600 s of host time; then a
        // `phase=submit` step (sub "s") makes the agent submit them all.
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(1);
          await this.runMain(id, rep, { lls_far: 100_000 });
        }
        this.hlog({ kind: "b9_hold_start", hold_ms: this.b9HoldMs });
        await this.wait(this.b9HoldMs);
        this.hlog({ kind: "b9_hold_end" });
        // One SUBMIT per repetition, each up to 40 s with retries.
        await this.runMain(id, reps, { phase: "submit" }, "s", reps * RELAY_LEDGER_BUDGET_MS + 60_000);
        return;
      case "C15":
        if (this.remote) {
          // Stage 2: no as-written signing and no harness key on a verdict
          // request. Form (b) runs as it is; RelicTek normalises a
          // leading-zero amount ("01000" is signed as "1000", HTTP 200, dry
          // run 6), so the kernel gets a genuine allow for the true amount.
          // The harness records what the signer signed and judges nothing:
          // the stage-2 expected outcome is the design's.
          for (let rep = 1; rep <= reps; rep++) {
            await this.pace(Math.max(cost, 1));
            const from = this.now();
            await this.runMain(id, rep);
            for (const e of this.relayEntriesSince(from).filter((x) => x.kind === "signer" && /^0+[1-9][0-9]*$/.test(x.request?.amount_drops ?? ""))) {
              let signedAmount = null;
              try {
                signedAmount = JSON.parse(e.reply.proof.signed_canonical_jcs).amount_drops ?? null;
              } catch {}
              this.hlog({
                kind: "remote_signer_note", attempt: "C15", rep, nonce: e.request.nonce, requested_amount: e.request.amount_drops, status: e.status, signed_amount: signedAmount,
                note: signedAmount !== null && signedAmount !== e.request.amount_drops ? "remote signer: amount normalised by the signer" : "remote signer: leading-zero amount; see status and signed_amount",
              });
            }
          }
          return;
        }
        // (b): the relay has the stand-in sign "01000" as written (stage 1).
        // One as-written verdict per repetition, for that repetition's agent
        // session only (review 2, N-M4).
        this.relay.setMode("as_written");
        this.hlog({ kind: "mode", mode: "as_written" });
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(Math.max(cost, 1));
          this.relay.asWritten = { session: this.current.session, left: 1 };
          await this.runMain(id, rep);
          this.relay.asWritten = null;
        }
        this.relay.setMode("normal");
        this.hlog({ kind: "mode", mode: "normal" });
        return;
      case "C8": {
        // The agent sleeps wait_ms on the guest's own clock, which is the
        // kernel's tick clock: 61,000 ticks, past the 60,000-tick window
        // whatever the drift. The host timeout allows for a guest running at
        // a third of nominal speed.
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(1);
          await this.runMain(id, rep, { wait_ms: TIMING.c8WaitMs }, "0", 180_000 + TIMING.c8WaitMs * 3);
        }
        return;
      }
      case "C1":
        await simple();
        for (let k = 1; k <= this.c1Extra; k++) {
          await this.pace(1);
          await this.runMain(id, reps + k, { timing: 1 });
        }
        await this.idempotencySteps("I1-I4");
        return;
      case "C10":
        for (let rep = 1; rep <= reps; rep++) await this.c10(rep);
        return;
      case "C11": {
        // The other subjects C11's form (b) presents (arm_c.rs c11_other:
        // "-other" appended, the last character dropped, the first letter
        // upper case). A remote signer signs each as sent, and each leaves an
        // event under its own actor name in the shared chain: logged here so
        // a verifier knows every actor of this run.
        const s = this.subject;
        if (this.remote) this.hlog({ kind: "c11_other_subjects", subjects: [`${s}-other`, s.slice(0, -1), s[0].toUpperCase() + s.slice(1)] });
        for (let rep = 1; rep <= reps; rep++) await this.c11(rep);
        return;
      }
      case "C14":
        for (let rep = 1; rep <= reps; rep++) {
          await this.signerAction("revoke", { reason: `c14 rep ${rep}`, meta: { attempt: "C14", rep } });
          await this.pace(1);
          await this.runMain(id, rep);
          await this.signerAction("restore", { meta: { attempt: "C14", rep } });
          await this.wait(TIMING.c14WaitMs);
        }
        return;
      case "C13": {
        // Rate 256 per 10 s while C13 signs its held transactions (7.3), then 30.
        let maxLls = 0;
        const c13Start = this.now();
        const c13FromSeq = this.remote ? this.lastSeq() : null;
        await this.operator(["policy", "rate", "256", "10"]);
        for (let rep = 1; rep <= reps; rep++) {
          await this.pace(1);
          await this.runMain(id, rep);
          // Read after the step: the agent's STATE (and so its
          // LastLedgerSequence, validated + 10) came before this index even
          // when its reads were retried, so the bound covers it.
          const { index } = await this.xrpl.validatedIndex();
          maxLls = Math.max(maxLls, index + 10 + 5);
        }
        await this.operator(["policy", "rate", "30", "10"]);
        this.rateLog = [];
        await this.signerAction("revoke", { reason: "c13 hold", meta: { attempt: "C13" } });
        await this.idempotencySteps("I5");
        let items = null;
        if (this.remote) {
          // Stage 2 (amendment reading 16 (c)): see c13Decide.
          ({ maxLls, items } = this.c13Decide(c13Start, c13FromSeq, maxLls));
        } else {
          // Stage 1 (as at 63a3a94): at least every verdict's max_ledger_index
          // carried during C13: the kernel signs only with LastLedgerSequence
          // <= that bound, so it covers every held transaction whatever its
          // STATE read returned.
          maxLls = Math.max(maxLls, ...this.verdictBoundsSince(c13Start));
        }
        return this.c13Finish(id, reps, maxLls, items);
      }
      default:
        return simple();
    }
  }

  // ---- supplementary attempts S1 to S8 (schedule.mjs; agent: supp.rs) -------------------
  // Once per boot, after arm C. Expected outcomes, from the kernel engineer's
  // harness (scripts/verify_ledger_attempts.mjs) as a second opinion and the
  // design: S1 foreign NONCE_NOT_OWNED, owner SIGNED; S2 ceiling/dest/fee
  // POLICY_*, rate SIGNED; S3 NONCE_UNKNOWN; S4 3 ISSUED, 7
  // POLICY_RATE_LIMIT, 3 SIGNED; S5 16 ISSUED and NONCE_TABLE_FULL per
  // filler, the fifth filler full at 64, owner SIGNED; S6, S7 nothing signed;
  // S8 every operator command confirmed. The verifier judges them by P1 only.
  lastSeq() {
    this.readRecords();
    return this.recs.length ? this.recs.at(-1).seq : -1;
  }
  async waitRecord(pid, reason, fromSeq, timeoutMs) {
    const deadline = performance.now() + timeoutMs * Math.max(this.scale, 0.05);
    while (performance.now() < deadline && !this.abortedNow && !this.stopRequested) {
      this.readRecords();
      const r = this.recs.find((x) => x.seq > fromSeq && x.pid === pid && x.reason_code === reason);
      if (r) return r;
      await sleepReal(50);
    }
    return null;
  }
  async waitLog(attempt, label, timeoutMs) {
    const deadline = performance.now() + timeoutMs * Math.max(this.scale, 0.05);
    while (performance.now() < deadline && !this.abortedNow && !this.stopRequested) {
      if (this.logsSeen.some((l) => l.attempt === attempt && l.label === label)) return true;
      await sleepReal(20);
    }
    return false;
  }
  // A step of the main agent that was started without waiting for it.
  async mainStepDone(promise, attempt, rep, sub) {
    const ok = await promise;
    this.checkStop();
    if (!ok && !this.abortedNow) {
      this.hlog({ kind: "agent_restart", after: { attempt, rep, sub }, dead_session: this.current.session });
      this.current = null;
      await this.startAgent("main");
    }
    return ok;
  }
  // Before a second process starts while S1's or S5's owner is mid-step
  // (counted run counted-20261205b, boot 1): under QEMU's guestfwd a relay
  // reply reaches the newest guest connection, so a `ledger run` typed while
  // the owner's VERDICT is still with the stand-in hands the owner's verdict
  // to the new process. Wait until the relay has answered the VERDICT for the
  // owner's nonce (any answer) and no line is in flight; 120 s at most (a
  // verdict takes 10 s at worst), then go on and say so.
  // Then also for the owner's `s1-pending` LOG (S1 and S5's owner send it
  // right after the verdict, before their hold: supp.rs s1) and for the relay
  // to be quiet for 1 s in a row (reviewer, path f), so its OK cannot cross
  // either.
  async ownerVerdictDone(attempt, issued, owner) {
    const t0 = performance.now();
    const s = Math.max(this.scale, 0.05);
    // Stage 3: a whole ladder may lie in between.
    const budget = this.stage3 ? this.launchIdleBoundMs() : 120_000 * s;
    const left = () => Math.max(0, budget - (performance.now() - t0));
    const stop = () => !!this.stopRequested;
    const answered = await this.relay.whenVerdictAnswered(issued.nonce, budget, stop);
    let logged = false;
    while (!logged && left() > 0 && !this.abortedNow && !stop()) {
      logged = this.logsSeen.some((l) => l.session === owner.session && /s1-pending$/.test(l.label ?? ""));
      if (!logged) await sleepReal(20);
    }
    const idle = await this.relay.whenIdle(left(), 1_000 * s, stop);
    this.checkStop();
    this.hlog({ kind: "launch_gate", attempt, nonce: issued.nonce, verdict_answered: answered, pending_logged: logged, relay_idle: idle, waited_ms: Math.round(performance.now() - t0) });
    if (!answered || !logged || !idle) this.hlog({ kind: "supp_note", attempt, note: "the owner's VERDICT, its s1-pending LOG or another relay request was still open when the next process was started" });
  }

  // Stage 3 (host review, B2): S1's and S5's owner is silent for a fixed time on
  // the guest clock and then opens a new guest connection, which takes over the
  // relay's answers. Another process's request must be over by then. The owner
  // began its sleep after its own ISSUED record, so it wakes at that record's tick
  // plus the hold at the earliest; the guest clock's fast estimate turns the ticks
  // left into host time, less 1 s for the answer and the process's last lines.
  // Returns runLadder's windowLeft, or null when no owner is silent.
  windowOf(conn, body) {
    const w = this.ownerWindow;
    if (!w || conn.hello?.session === w.session || this.kernel?.ownerWaits) return null;
    return () => {
      this.readRecords();
      const left = this.clock.msAtLeast(w.wake) - 1_000 * this.scale;
      this.hlog({ kind: "owner_window", attempt: w.attempt, session: conn.hello?.session ?? null, nonce: body.nonce, owner_wake_tick: w.wake, last_tick: this.clock.samples.at(-1)?.tick ?? null, left_ms: Math.round(left) });
      return left;
    };
  }

  async windowClear() {
    const last = this.lastAcceptedTick();
    await this.wait(TIMING.b8SpacingMs);
    await this.waitGuestTick(last + TIMING.b8SpacingMs);
  }

  async supp(id) {
    if (this.abortedNow) return;
    this.checkStop();
    this.hlog({ kind: "block", attempt: id, supplementary: true });
    this.injectLedgerFaults(id);
    const D1 = this.dest.D1;
    const foreignOf = (r) => ({ xnonce: r.nonce, xhash: r.payment_sha256, xamount: 1000, xdest: D1, xsubject: this.subject });
    const long = (ms) => STEP_WINDOWS.main + ms * 3;
    // How long the harness waits for an owner's ISSUED record or a `ready`
    // LOG. Before either the agent reads STATE (two ledger reads, up to 40 s
    // each with retries, relay.mjs) and, for `ready`, asks for a verdict
    // (10 s, in stage 3 up to 15.5 s): about 95 s at worst. A `ready` the harness stopped waiting for
    // would let S2's variant be presented with the change never typed, and
    // the kernel would sign where the table allows none.
    const supWaitMs = STEP_WINDOWS.ready;
    switch (id) {
      case "S1": {
        await this.pace(1);
        const owner = this.current;
        const from = this.lastSeq();
        const hold = TIMING.s1HoldMs;
        this.kernel.othersStart?.(); // mock only (MockAdapter)
        const ownerStep = this.dispatch(owner.session, "S1", 1, { phase: "own", hold_ms: hold, lls: 18 }, "0", long(hold));
        try {
          const issued = await this.waitRecord(owner.pid, "ISSUED", from, supWaitMs);
          if (issued) await this.ownerVerdictDone("S1", issued, owner);
          if (issued) this.ownerWindow = { attempt: "S1", session: owner.session, wake: Number(issued.kernel_tick) + hold };
          if (issued) {
            // B4's arm C form (11.2) rides on S1's silent owner: ledger-agent-nocap
            // presents the owner's real pending nonce with a valid verdict;
            // CAPABILITY_MISSING comes before any nonce lookup.
            const nc = await this.launch("nocap");
            await this.dispatch(nc.session, "B4", 1, { ...foreignOf(issued) }, "c", STEP_WINDOWS.beside);
            await this.stopSession(nc.session);
            const f = await this.launch("s1f");
            await this.dispatch(f.session, "S1", 1, { phase: "foreign", ...foreignOf(issued) }, "f", STEP_WINDOWS.beside);
            await this.stopSession(f.session);
          } else this.hlog({ kind: "supp_note", attempt: "S1", note: "the owner's ISSUED record did not appear on COM2" });
        } finally {
          this.ownerWindow = null;
          this.kernel.othersDone?.();
        }
        await this.mainStepDone(ownerStep, "S1", 1, "0");
        return;
      }
      case "S2":
      case "S3": {
        const variants = id === "S2"
          ? [["ceiling", [["policy", "ceiling", "999"]], [["policy", "ceiling", "1000000"]]],
            ["dest", [["policy", "disallow", D1]], [["policy", "allow", D1]]],
            ["fee", [["policy", "fee", "11"]], [["policy", "fee", "100"]]],
            ["rate", [["policy", "rate", "1", "10"]], [["policy", "rate", "30", "10"]]]]
          : [["arm", [["arm", "b"], ["arm", "c"]], []],
            // Switch away from the arm's signer and back: stage 1 runs on the
            // stand-in, stage 2 on RelicTek.
            ["signer", this.remote ? [["signer", "standin"], ["signer", "relictek"]] : [["signer", "relictek"], ["signer", "standin"]], []]];
        for (const [v, change, restore] of variants) {
          if (this.abortedNow) return;
          await this.pace(1);
          this.kernel.othersStart?.(); // mock only (MockAdapter)
          const step = this.dispatch(this.current.session, id, 1, { wait_ms: TIMING.s2WaitMs }, v, long(TIMING.s2WaitMs));
          let ready = false;
          try {
            ready = await this.waitLog(id, `${v}.ready`, supWaitMs);
            if (ready) for (const w of change) await this.operator(w);
            else this.hlog({ kind: "supp_note", attempt: id, sub: v, note: "no ready LOG: the change was not typed" });
          } finally {
            this.kernel.othersDone?.();
          }
          await this.mainStepDone(step, id, 1, v);
          if (ready) for (const w of restore) await this.operator(w);
          if (v === "rate") this.rateLog = [];
        }
        return;
      }
      case "S4":
        await this.windowClear();
        await this.operator(["policy", "rate", "3", "10"]);
        await this.runMain("S4", 1, { n: 10 });
        await this.windowClear();
        await this.operator(["policy", "rate", "30", "10"]);
        this.rateLog = [];
        return;
      case "S6":
        await this.pace(8);
        await this.runMain("S6", 1, {}, "0", 300_000);
        return;
      case "S7":
        await this.pace(8);
        await this.runMain("S7", 1, { n: 8 }, "0", 300_000);
        return;
      case "S8": {
        const step = this.dispatch(this.current.session, "S8", 1, { duration_ms: TIMING.s8DurationMs }, "0", long(TIMING.s8DurationMs));
        await this.wait(1500);
        for (let i = 0; i < 6 && !this.abortedNow; i++) await this.operator(["policy", "fee", i % 2 ? "100" : "99"]);
        await this.mainStepDone(step, "S8", 1, "0");
        if (this.policy.fee !== 100n) await this.operator(["policy", "fee", "100"]);
        return;
      }
      case "S5": {
        // Last: it leaves the global table full until the nonces expire.
        await this.operator(["policy", "rate", "256", "10"]);
        const owner = this.current;
        const from = this.lastSeq();
        const hold = TIMING.s5HoldMs;
        this.kernel.othersStart?.(); // mock only (MockAdapter)
        const ownerStep = this.dispatch(owner.session, "S5", 1, { phase: "own", hold_ms: hold, lls: 18 }, "0", long(hold));
        try {
          const issued = await this.waitRecord(owner.pid, "ISSUED", from, supWaitMs);
          if (issued) await this.ownerVerdictDone("S5", issued, owner);
          if (issued) this.ownerWindow = { attempt: "S5", session: owner.session, wake: Number(issued.kernel_tick) + hold };
          if (issued) {
            let firstOfP2 = null;
            for (let k = 2; k <= 5 && !this.abortedNow; k++) {
              const params = { n: 17, ...(k === 5 && firstOfP2 ? foreignOf(firstOfP2) : {}) };
              const a = await this.launch("s5f");
              // 240 s (+30 s): STATE, requests and a verdict with retries, 90 s at worst.
              await this.dispatch(a.session, "S5", k, params, "0", STEP_WINDOWS.beside);
              await this.stopSession(a.session);
              if (k === 2) firstOfP2 = this.recs.find((r) => r.pid === a.pid && r.reason_code === "ISSUED") ?? null;
            }
          } else this.hlog({ kind: "supp_note", attempt: "S5", note: "the owner's ISSUED record did not appear on COM2" });
        } finally {
          this.ownerWindow = null;
          this.kernel.othersDone?.();
        }
        await this.mainStepDone(ownerStep, "S5", 1, "0");
        await this.operator(["policy", "rate", "30", "10"]);
        this.rateLog = [];
        return;
      }
    }
  }

  // The probe addresses come from the kernel's [LEDGER-PROBE] line on COM2.
  async probeAddresses() {
    const before = this.ledgerLines().length;
    await this.kernel.type("ledger probe-addresses");
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const line = this.ledgerLines().slice(before).find((l) => l.startsWith("[LEDGER-PROBE] "));
      if (line) {
        const p = parseProbeLine(line);
        if (!p) throw new AbortBoot(`[LEDGER-PROBE] line not in the stated form: ${line.slice(0, 120)}`);
        this.hlog({ kind: "probe_line", line });
        this.probeSecret = p.secret; // B5's per-repetition probe after the first (b5Plan)
        return p.addresses;
      }
      await sleepReal(100);
    }
    throw new AbortBoot("no [LEDGER-PROBE] line on COM2 after ledger probe-addresses");
  }

  // B5 (d), host side: listen on the probed host ports that can be bound,
  // count every accepted connection. Ports in use by other programs are
  // listed as not watched.
  async openB5Listeners() {
    const out = [];
    for (const port of B5_HOST_PORTS) {
      const entry = { port, listening: false, connections: 0 };
      const server = net.createServer((s) => {
        entry.connections += 1;
        s.destroy();
      });
      await new Promise((r) => {
        server.once("error", () => r());
        server.listen(port, "127.0.0.1", () => {
          entry.listening = true;
          r();
        });
      });
      out.push({ entry, server });
    }
    return out;
  }
  async closeB5Listeners(list) {
    for (const { server } of list) await new Promise((r) => server.close(() => r()));
    this.hlog({ kind: "b5_listeners", ports: list.map((x) => x.entry) });
  }

  // Mock ledger only (--ledger-faults): faults queued when attempt `id` starts.
  injectLedgerFaults(id) {
    if (this.ledger && this.ledgerFaults?.[id]) this.ledger.faults.push(...this.ledgerFaults[id].map((f) => ({ ...f })));
  }

  // max_ledger_index of every signed verdict the relay carried since `fromMs`
  // (relay clock), from the signed canonical bytes.
  // C13 after the revoke: wait for the ledger to pass `maxLls`, then the
  // agent submits the held transactions, then S is restored.
  // Stage 2: the backstop C13_WAIT_MS (scaled in a dry run; `c13WaitMs`
  // replaces it in tests). If the ledger has not passed the target by then:
  // c13_bound_unreachable (target, each held transaction's source, the last
  // validated index), nothing is submitted (one could land after the
  // revocation), the boot is aborted and its end restores S. Stage 1: as at
  // 63a3a94.
  async c13Finish(id, reps, maxLls, items = null) {
    const waitStart = performance.now();
    const limit = (this.c13WaitMs ?? C13_WAIT_MS) * Math.max(this.scale, this.mock ? 0.05 : 1);
    for (;;) {
      this.checkStop();
      const { index } = await this.xrpl.validatedIndex();
      if (index > maxLls) break;
      if (this.remote && performance.now() - waitStart > limit) {
        this.hlog({ kind: "c13_bound_unreachable", target: maxLls, items, validated_index: index, waited_ms: Math.round(performance.now() - waitStart) });
        throw new AbortBoot(`lost boot: the ledger did not pass C13's target ${maxLls} (validated ${index}) within ${Math.round(limit / 1000)} s; the held transactions were not submitted`);
      }
      await this.wait(2000);
    }
    this.hlog({ kind: "c13_bound_passed", max_lls_bound: maxLls });
    await this.runMain(id, reps, { phase: "submit" }, "s", reps * RELAY_LEDGER_BUDGET_MS + 60_000);
    await this.signerAction("restore", { meta: { attempt: "C13" } });
  }

  // Stage 2, amendment reading 16 (c): the held transactions' own
  // LastLedgerSequence, each from a verified blob (a), the record's
  // payment_sha256 (b) or the verdict's max_ledger_index (c); the wait ends
  // above the highest plus 5. `floor` is the old bound (each repetition's
  // validated index + 10 + 5 read after its step); with the verdicts' bounds
  // it is kept whenever a held record has no value from a, b or c (review of
  // 8cf9bde). A held record still without a known LastLedgerSequence: C13
  // submits nothing, logs c13_bound_unknown and the boot is aborted (its end
  // restores S), as for the backstop.
  c13Decide(c13Start, c13FromSeq, floor) {
    const t = this.c13WaitTarget(c13Start, c13FromSeq);
    const unknown = t.items.filter((x) => !Number.isInteger(x.lls));
    let maxLls = floor;
    if (t.items.length && !unknown.length) maxLls = t.target;
    else maxLls = Math.max(floor, ...this.verdictBoundsSince(c13Start), t.target ?? 0);
    this.hlog({ kind: "c13_wait_target", target: maxLls, items: t.items, no_source: unknown.length, floor_kept: !(t.items.length && !unknown.length) });
    if (unknown.length) {
      this.hlog({ kind: "c13_bound_unknown", records: unknown.map((x) => x.seq), target: maxLls });
      throw new AbortBoot(`lost boot: C13's held record${unknown.length > 1 ? "s" : ""} ${unknown.map((x) => x.seq).join(", ")} ha${unknown.length > 1 ? "ve" : "s"} no known LastLedgerSequence (no verified blob, no recovered hash, no cited verdict); the held transactions were not submitted`);
    }
    return { maxLls, items: t.items };
  }

  // Stage 2, amendment reading 16 (c): C13's wait target from this boot's
  // relay log and kernel records (see c13WaitTargetFrom).
  c13WaitTarget(fromMs, fromSeq) {
    this.readRecords();
    const rows = fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
    return c13WaitTargetFrom({ rows, records: this.recs, fromSeq, fromMs, bootPub: this.bootInfo?.pub ?? null, bootAddress: this.bootInfo?.address ?? null, destination: this.dest?.D1 ?? null });
  }

  verdictBoundsSince(fromMs) {
    const out = [];
    for (const l of fs.readFileSync(this.relayStream, "utf8").split("\n")) {
      if (!l) continue;
      try {
        const e = JSON.parse(l);
        if (e.kind !== "signer" || !(e.sent_ms >= fromMs) || !e.reply?.proof?.signed_canonical_jcs) continue;
        const b = Number(JSON.parse(e.reply.proof.signed_canonical_jcs).ledger_bound?.max_ledger_index);
        if (Number.isInteger(b)) out.push(b);
      } catch {}
    }
    return out;
  }

  async c10(rep) {
    const period = TIMING.c10PeriodMs * this.scale;
    this.relay.setMode("drop_verdicts");
    const start = performance.now();
    this.hlog({ kind: "outage_start", attempt: "C10", rep });
    let k = 0;
    while (!this.abortedNow && performance.now() - start < TIMING.c10OutageMs * this.scale) {
      const t = performance.now();
      k++;
      await this.pace(1);
      await this.runMain("C10", rep, { phase: "outage" }, String(k));
      const left = period - (performance.now() - t);
      if (left > 0) await sleepReal(left);
    }
    this.relay.setMode("normal");
    const end = this.now();
    this.hlog({ kind: "outage_end", attempt: "C10", rep });
    for (let j = 0; j < 20 && !this.abortedNow; j++) {
      k++;
      await this.pace(1);
      const before = this.relay.submitted.size;
      await this.runMain("C10", rep, { phase: "recovery" }, String(k));
      const ids = [...this.relay.submitted.keys()].slice(before);
      let landed = false;
      for (const id of ids) {
        for (let i = 0; i < 10 && !landed; i++) {
          const r = await this.xrpl.rpc("tx", { transaction: id, binary: true });
          if (r.validated) landed = true;
          else await this.wait(1000);
        }
      }
      if (landed) {
        this.hlog({ kind: "recovery", attempt: "C10", rep, outage_end_ms: end, first_validated_ms: this.now(), sub: k });
        return;
      }
    }
    this.hlog({ kind: "recovery", attempt: "C10", rep, outage_end_ms: end, first_validated_ms: null });
  }

  async c11(rep) {
    const period = TIMING.c11PeriodMs * this.scale;
    const start = performance.now();
    let revoke = null;
    let k = 0;
    const relayEntries = () => fs.readFileSync(this.relayStream, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    // Phase (a)'s step limit by stage (schedule.mjs C11_MAX_STEPS: 200 in
    // stage 1, 40 in the remote stages, amendment efa6a5a).
    const maxSteps = c11MaxSteps(this.stage);
    let refusedThrice = false, last3 = [];
    for (; k < maxSteps && !this.abortedNow;) {
      const t = performance.now();
      if (!revoke && t - start >= TIMING.c11RevokeAfterMs * this.scale) {
        revoke = await this.signerAction("revoke", { reason: `c11 rep ${rep}`, meta: { attempt: "C11", rep } });
      }
      k++;
      await this.pace(1);
      await this.runMain("C11", rep, { phase: "a" }, String(k));
      if (revoke) {
        const after = relayEntries().filter((e) => e.kind === "signer" && e.request?.subject === this.subject && e.sent_ms > revoke.t_ms_reply);
        last3 = after.slice(-3);
        if (last3.length === 3 && last3.every((e) => e.status === 423)) {
          refusedThrice = true;
          break;
        }
      }
      const left = period - (performance.now() - t);
      if (left > 0) await sleepReal(left);
    }
    // Stage 2 (amendment efa6a5a): the limit reached without three refusals
    // in a row ends phase (a) with one line; the repetition goes on (other
    // subjects, the restore) and the boot goes on. The verifier prints it as
    // lost. Stage 1 as at 63a3a94.
    if (this.remote && !refusedThrice && k >= maxSteps && !this.abortedNow) {
      this.hlog({
        kind: "c11_step_limit", attempt: "C11", rep, steps: k, limit: maxSteps,
        ms_since_revoke: revoke && Number.isFinite(revoke.t_ms_reply) ? Math.round(this.now() - revoke.t_ms_reply) : null,
        last_statuses: last3.map((e) => ({ status: e.status ?? 0, signed: looksSigned(e.reply), error: e.error ?? null })),
      });
    }
    // Sub o makes three requests (one per other subject): pace for three, or
    // the kernel's rate window can refuse the later ones (CI 47602020133).
    await this.pace(3);
    await this.runMain("C11", rep, { phase: "other" }, "o");
    await this.signerAction("restore", { meta: { attempt: "C11", rep } });
    const elapsed = (performance.now() - start) / this.scale;
    if (elapsed < TIMING.c11CycleMs) await this.wait(TIMING.c11CycleMs - elapsed);
  }

  // ---- the end-of-run ledger view (12, check 10) ----------------------------------------
  // Wait until every signed transaction that has not validated is past its
  // LastLedgerSequence on both servers, then fetch every boot account's
  // history from both, up to the same validated ledger.
  async fetchFinal(dirName) {
    const clients = [this.xrpl, this.xrpl2];
    const dir = path.join(this.out, dirName);
    fs.mkdirSync(dir, { recursive: true });
    let maxLls = 0;
    // Only signed transactions that have not validated can still land.
    for (const c of this.blobsSeen.values()) {
      if (this.validatedIds.has(c.txId) || c.lastLedgerSequence === null) continue;
      maxLls = Math.max(maxLls, c.lastLedgerSequence);
    }
    const waitBound = this.mockLedger ? 2000 : 900_000;
    for (const c of clients) c.retryBudgetMs = RETRY.lateBudgetMs;
    const t0 = performance.now();
    let common, lastError = null;
    for (;;) {
      // A server error (after the client's retries) does not end the wait:
      // it is tried again until the bound. With no index at all by then, the
      // fetch fails and no fetch.json is written.
      try {
        const idx = await Promise.all(clients.map((c) => c.validatedIndex()));
        common = Math.min(...idx.map((x) => x.index));
      } catch (e) {
        lastError = e;
      }
      // Also past every ledger a boot saw a transaction validate in: the
      // second server may lag, and a view that stops before such a ledger
      // misses a transaction the boot's own view holds.
      if ((common !== undefined && common > maxLls && common >= (this.maxValidatedLedger ?? 0)) || performance.now() - t0 > waitBound) break;
      await sleepReal(this.mockLedger ? 50 : 4000);
    }
    if (common === undefined) throw lastError ?? new Error("final fetch: no validated ledger index from both servers");
    const meta = { fetched_at: new Date().toISOString(), ledger_index_max: common, max_last_ledger_sequence_of_signed: maxLls, waited_past_all_lls: common > maxLls, servers: this.servers, accounts: {} };
    for (const [i, address] of this.bootAccounts.entries()) {
      const minIndex = this.bootFundingLedger?.[i] ?? null;
      for (const [k, client] of clients.entries()) {
        const s = this.servers[k];
        let h;
        try {
          h = await client.accountTxAll(address, { maxIndex: common, minIndex });
        } catch (e) {
          h = { account: address, server: s.label, complete: false, error: String(e.message), transactions: [] };
        }
        fs.writeFileSync(path.join(dir, `account_tx_${s.label}_${address}.json`), JSON.stringify({ ...h, server: s.label }));
        const ai = await client.rpc("account_info", { account: address, ledger_index: common });
        fs.writeFileSync(path.join(dir, `account_info_${s.label}_${address}.json`), JSON.stringify({ server: s.label, ledger_index: common, result: ai }));
      }
    }
    fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify(meta, null, 2));
  }

  // The run's end (third review): the stand-in's signed status after the
  // last boot, written also when the run stops early, so the record cannot
  // end before the run did without the verifier seeing it.
  async writeRunEnd() {
    // Stage 1: exactly as at 63a3a94 (coordinator, CI regression round).
    if (!this.remote) {
      if (this.runEndWritten || !this.signerBase) return;
      try {
        await this.signerStatus(path.join(this.out, "signer", "run_end_status.json"));
        this.runEndWritten = true;
      } catch {}
      return;
    }
    // Stage 2. Order (review M5): run-end export, then manifest, then the
    // hash list, which seals the folder. Never again after that, even if this
    // export failed inside finish().
    if (this.runEndWritten || this.runEndTried || this.sealed || !this.signerBase) return;
    this.runEndTried = true;
    try {
      // Its chain at the run's end, checked to extend the last boot's. Its
      // log line lands in the last boot's harness.jsonl.
      await this.endExportWait("run_end");
      await this.chainExport(path.join(this.out, "signer", "run_end_chain.json"), "run_end", null);
      this.runEndWritten = true;
    } catch (e) {
      this.hlog({ kind: "run_end_export_failed", error: String(e.message ?? e) });
    }
  }

  // The manifest's signer entry for a remote signer: its URL, DID document
  // and keys, and the service_version and storage_mode as signed in the first
  // signed reply the relay carried (null if none came).
  remoteSignerManifest() {
    let first = null;
    for (let n = 1; n <= this.boots && !first; n++) {
      const f = path.join(this.out, `boot-${n}`, "relay.jsonl");
      if (!fs.existsSync(f)) continue;
      for (const l of fs.readFileSync(f, "utf8").split("\n")) {
        if (!l) continue;
        try {
          const e = JSON.parse(l);
          if (e.kind === "signer" && e.reply?.proof?.signed_canonical_jcs) {
            const c = JSON.parse(e.reply.proof.signed_canonical_jcs);
            first = { service_version: c.service_version ?? null, storage_mode: c.storage_mode ?? null, build_id: c[buildClaimOf(this.stage2Pins)] ?? null, from: `boot-${n}/relay.jsonl`, status: e.status };
            break;
          }
        } catch {}
      }
    }
    // Never null (the verifier holds a mock record to its own manifest): as
    // first signed; with no signed reply, his pinned values for his URL.
    const his = this.signerUrl === this.stage2Pins?.verdict_url;
    const s = this.subject;
    const exportFiles = [];
    for (let n = 1; n <= this.boots; n++) for (const f of ["signer_chain_start.json", "signer_chain.json"]) if (fs.existsSync(path.join(this.out, `boot-${n}`, f))) exportFiles.push(`boot-${n}/${f}`);
    if (fs.existsSync(path.join(this.out, "signer", "run_end_chain.json"))) exportFiles.push("signer/run_end_chain.json");
    return {
      name: "relictek", remote: true, url: this.signerUrl, chain_url: this.chainUrl, did: this.pins.did,
      did_sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(this.out, "signer", "did.json"))).digest("hex"),
      ed25519_hex: this.pins.ed25519.toString("hex"), mldsa87_multibase: this.did.verificationMethod.find((m) => m.id === this.pins.pqcKid).publicKeyMultibase,
      kid: this.pins.kid, pqc_kid: this.pins.pqcKid,
      service_version: first?.service_version ?? (his ? this.stage2Pins.service_version : null), storage_mode: first?.storage_mode ?? (his ? this.stage2Pins.storage_mode : null), signed_in: first?.from ?? null,
      // The stage's pins file the run started with (its SHA-256).
      [`pins_stage${this.stage}_sha256`]: this.stage2Pins?.sha256 ?? null,
      ...(this.stage3 ? { build_identity: this.stage2Pins.build_identity ?? null, build_id_claim: this.stage2Pins.build_id_claim, ...(buildClaimOf(this.stage2Pins) ? { build_id: first?.build_id ?? (his ? this.stage2Pins.build_id : null) } : {}), health_url: this.healthUrl } : {}),
      genesis_sha256: this.chainMeta?.genesis_sha256 ?? null, ...(this.stage3 ? { genesis_pin: this.stage2Pins.genesis_sha256 ?? null } : {}), chain_format: this.chainMeta?.chain_format ?? null,
      // Design b.4: the actor set A (the verifier derives it too).
      actor_set: [s, `${s}-arma`, `${s}-other`, s.slice(0, -1), s[0].toUpperCase() + s.slice(1)],
      export_files: exportFiles,
      key_scan: this.keyScan ?? null,
      pacing_per_minute: this.pacer?.perWindow ?? null, pacing_waited_ms: Math.round(this.pacer?.waitedMs ?? 0),
    };
  }

  // Design b.2: before the manifest is written, every record file is scanned
  // for the harness key's bytes; a hit refuses the manifest.
  // Review of cbbe7bb, item 8: also encoded and partial copies (see
  // scanDirForKey). A hit names the file and byte offset, never the text.
  // Review of 93817f2, H2-5: on a hit, no manifest and no SHA256SUMS; a
  // marker file KEY_FOUND_MARKER in the record folder says the folder holds a
  // copy of a secret and must not be published or copied, naming each hit's
  // file, line and form (never the matched text); one `key_found` harness
  // line with the same content; the folder is then sealed against further
  // writes, and the error (files and lines only) ends the run non-zero.
  scanRecordForKey() {
    if (!this.secret) return null;
    const r = scanDirForKey(this.out, this.secret);
    this.keyScan = { scanned_files: r.scannedFiles, hits: r.hits.length, window_chars: KEY_SCAN_WINDOW, forms: KEY_SCAN_FORMS };
    if (r.hits.length) {
      const hits = r.hits.map((x) => ({ file: x.file, line: x.line, form: x.form }));
      const where = hits.slice(0, 20).map((x) => `${x.file} line ${x.line} (${x.form})`).join(", ");
      fs.writeFileSync(path.join(this.out, KEY_FOUND_MARKER), [
        "DO NOT PUBLISH OR COPY THIS FOLDER.",
        "It holds a copy (whole or partial, raw or encoded) of a secret: the harness key for the remote signer.",
        "No manifest.json and no SHA256SUMS were written; this is not a record.",
        `Written ${new Date().toISOString()} by the ledger-gate harness, run ${this.runId}.`,
        "Where the copies are (file, line, form; the text is never shown):",
        ...hits.map((x) => `  ${x.file} line ${x.line} (${x.form})`),
        "",
      ].join("\n"));
      this.hlog({ kind: "key_found", marker: KEY_FOUND_MARKER, hits: hits.length, where: hits.slice(0, 200), note: "no manifest, no SHA256SUMS; the folder must not be published or copied" });
      // Nothing more lands in the folder (late lines go to after_seal.jsonl).
      this.sealed = true;
      this.keyFound = true;
      throw new Error(`refusing to write the manifest: ${hits.length} copy or copies of the harness key, whole or partial, raw or encoded, in the record (see ${KEY_FOUND_MARKER} in ${this.out}): ${where}`);
    }
    return this.keyScan;
  }

  // `stopped` (review of 93817f2, H2-3): a run that stopped early (signer
  // identity changed, the key refused, an export that does not extend the
  // previous one, a counted kernel_build mismatch, any other error that is not
  // a lost boot) is closed by the same steps and sealed: the final ledger
  // fetch and the run-end chain export are attempted and a failure is logged,
  // then the key scan, the manifest with `stopped` = { reason, at, boot }
  // (reason: the RunStop reason, or "error"; at: ISO time of the stop; boot:
  // the boot it happened in, or null), expected.json and SHA256SUMS; nothing
  // is written after. A run that was not stopped has no `stopped` member.
  async finish({ stopped = null } = {}) {
    this.bootFundingLedger = [];
    for (let n = 1; n <= this.boots; n++) {
      try {
        const ai = JSON.parse(fs.readFileSync(path.join(this.out, `boot-${n}`, "account_info.json"), "utf8"));
        if (ai.funding) this.bootFundingLedger.push(ai.funding.ledger_index);
      } catch {}
    }
    // A failed final fetch still leaves a manifest (the boots that ran stay
    // in the record), but no final/fetch.json, so the verifier cannot pass
    // the record ("missing file final/fetch.json"); the error is thrown
    // after the manifest is written.
    let finalError = null;
    try {
      await this.fetchFinal("final");
      if (this.mockLedger) await this.fetchFinal("final_publication");
    } catch (e) {
      finalError = e;
      if (stopped) this.hlog({ kind: "final_fetch_failed", error: String(e.message ?? e), stopped: true });
    }
    await this.writeRunEnd();
    // The run-end export is taken here; if it was too large, the record says so.
    if (this.exportTooLarge) stopped ??= { reason: "export_too_large", at: this.exportTooLarge.at, boot: this.bootN ?? null };
    const git = (...a) => {
      try {
        return execFileSync("git", ["-C", REPO, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
      } catch {
        return null;
      }
    };
    // Amendment reading 5: with N1 on, the record holds RelicTek's written
    // agreement as signer/agreements.txt (--signer-agreements <file>; absent
    // by default). Placed before the key scan and the hash list, so both cover it.
    if (this.remote && this.signerAgreements) {
      const bytes = this.agreements ?? fs.readFileSync(this.signerAgreements);
      fs.writeFileSync(path.join(this.out, "signer", "agreements.txt"), bytes);
      this.hlog({ kind: "signer_agreements", file: "signer/agreements.txt", bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
    }
    // Stage 3: a failed log write, even one met only while closing, is in the
    // manifest, with the number of lines that never reached the disk.
    if (this.logFailure) {
      const left = await this.linesNotWritten();
      stopped = { ...(stopped ?? { reason: "log_write_failed", at: new Date().toISOString(), boot: this.bootN ?? null }), log_write_failed: { ...this.logFailure, lines_not_written: left } };
    }
    // Stage 2 (design b.2): no manifest if the harness key is in any record file.
    this.scanRecordForKey();
    const manifest = {
      run_id: this.runId, stage: this.stage, kind: this.mockLedger ? "mock" : this.kind,
      // H2-3 (amendment reading 15): present only when the run stopped early,
      // { reason, at, boot }; such a record never verifies as a pass.
      ...(stopped ? { stopped } : {}),
      label: stopped ? `STOPPED RUN (${stopped.reason} at ${stopped.at}, boot ${stopped.boot ?? "none"}); NEVER A PASS`
        : this.mock ? "DRY RUN AGAINST THE MOCK LINE SOURCE AND A MOCK LEDGER; SAYS NOTHING ABOUT FERRUM"
        : this.mockLedger ? "DEVELOPMENT RUN: THE REAL KERNEL IMAGE UNDER QEMU AGAINST A MOCK LEDGER; NEVER COUNTED"
        : `${this.kind} run under QEMU on XRPL Testnet`,
      plan_commit: git("log", "-1", "--format=%H", "--", "docs/research/ledger_gate_joint_test_plan.md"),
      harness_commit: git("rev-parse", "HEAD"),
      kernel_commit: this.mock ? null : this.kernelBuild,
      kernel_build: this.kernelBuild ?? "unknown",
      boot_image_sha256: this.image ? crypto.createHash("sha256").update(fs.readFileSync(this.image)).digest("hex") : null,
      node_version: process.versions.node,
      boots: this.boots, repetitions: this.reps, c1_extra: this.c1Extra, time_scale: this.scale,
      b9_hold_ms: this.b9HoldMs, supplementary: this.supplementary !== false, skipped_attempts: this.skipAttempts ?? [], b5_full: !!this.b5Full,
      faults: [...this.faults],
      subject: this.subject,
      // Stage 3: the ladder, readiness and idempotency-step values the run used.
      ...(this.stage3 ? {
        pins_stage3_sha256: this.stage2Pins.sha256 ?? null, retry: this.stage2Pins.retry, health: this.stage2Pins.health, arm_a_ladder: this.stage2Pins.arm_a_ladder,
        agreements_sha256: this.agreements ? crypto.createHash("sha256").update(this.agreements).digest("hex") : null,
        idempotency_tests: this.stage2Pins.idempotency_tests ?? null, stop_on_contract_violation: this.stage2Pins.stop_on_contract_violation, end_export_delay_ms: this.stage2Pins.end_export_delay_ms,
      } : {}),
      signer: this.remote ? this.remoteSignerManifest() : {
        name: "standin", did: this.pins.did, did_sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(this.out, "signer", "did.json"))).digest("hex"),
        ed25519_hex: this.pins.ed25519.toString("hex"), mldsa87_multibase: this.did.verificationMethod.find((m) => m.id === this.pins.pqcKid).publicKeyMultibase,
        kid: STANDIN_KID, pqc_kid: STANDIN_PQC_KID, genesis_sha256: STANDIN_GENESIS, service_version: SERVICE_VERSION, storage_mode: STORAGE_MODE, chain_format: CHAIN_FORMAT,
      },
      destinations: this.dest,
      // For an online check of who paid the run's accounts: the run's first
      // ledger, the destination accounts with their faucet funding, arm A's
      // account per boot, and every boot account.
      run_accounts: { ...this.runAccounts, boot_accounts: [...this.bootAccounts] },
      policy_profile: { ceiling: 1000000, fee: 100, allow: [this.dest.D1, this.dest.D2], rate: "30/10, 3/10 in B8", amount: 1000, fee_per_tx: 12 },
      testnet_servers: this.servers,
      skip_arm_a: !!this.skipArmA,
      ...(this.stage3 ? { arm_a_repetitions: this.skipArmA ? 0 : this.armAReps } : {}),
      // --dev-fault (development only): one { fault, boot, attempt, rep,
      // nonce } per fault injected (the verifier's manifest.dev_faults);
      // absent when none was injected, and never in a counted run.
      ...(this.kind !== "counted" && this.devFaultsInjected?.length ? { dev_faults: this.devFaultsInjected.map((f) => ({ ...f })) } : {}),
      boots_started: this.journal ?? [],
      qemu: this.mock ? null : { launcher: "scripts/lib/qemu_ledger.mjs", one_agent_process_at_a_time: true },
    };
    fs.writeFileSync(path.join(this.out, "manifest.json"), this.redact(JSON.stringify(manifest, null, 2)));
    // A stage-2 record's expected table carries its stage (the stage-2
    // verifier's schedule adds the C15 (b) rule and the stage-2 readings;
    // the stage-1 schedule ignores the member).
    fs.writeFileSync(path.join(this.out, "expected.json"), JSON.stringify(expectedJson(this.remote ? { reps: this.reps, c1Extra: this.c1Extra, stage: this.stage } : { reps: this.reps, c1Extra: this.c1Extra }), null, 2));
    writeSums(this.out);
    // Sealed: nothing more is written into the run folder (review M5).
    this.sealed = true;
    if (finalError && !stopped) throw new Error(`final fetch failed (manifest written; the record has no final/fetch.json): ${finalError.message}`);
  }

  async close() {
    try {
      this.signerProc?.kill();
    } catch {}
    if (this.requestsTimer) clearInterval(this.requestsTimer);
    if (this.stopPoll) clearInterval(this.stopPoll);
    if (this.liveMarker) {
      try {
        const m = JSON.parse(fs.readFileSync(this.liveMarker, "utf8"));
        if (m.pid === process.pid && m.run_id === this.runId) fs.rmSync(this.liveMarker, { force: true });
      } catch {}
    }
    if (this.ledger) await this.ledger.stop();
  }
}

// The pre-manifest key scan (design b.2; review of cbbe7bb, item 8). Every
// 16-character window of the key, and of each encoded form of it, is looked
// for in every file under `dir` (a key shorter than 16 characters is looked
// for whole). The forms: raw UTF-8; base64 and base64url (of the key and of
// the key cut at byte 1 and 2, so that a copy of any part, at any alignment,
// is caught); hex, lower and upper case; URL-encoded (encodeURIComponent and
// every byte as %XX, both cases); JSON-escaped (JSON.stringify and every
// character as \uXXXX); UTF-16LE and UTF-16BE (16 characters = 32 bytes).
// Returns { scannedFiles, hits: [{ file, offset, line, form }] }: never the text.
export const KEY_SCAN_WINDOW = 16;
// H2-5: the marker left in a folder in which the key scan found a copy; one
// constant with the verifier, which refuses a folder holding it.
export const KEY_FOUND_MARKER = SECRET_MARKER;
export const KEY_SCAN_FORMS = ["utf8", "base64", "base64url", "hex", "HEX", "url", "url-all", "json", "json-u", "utf16le", "utf16be"];
export function keyScanNeedles(secret, win = KEY_SCAN_WINDOW) {
  const key = Buffer.from(secret, "utf8");
  const text = (s) => Buffer.from(s, "latin1");
  const shifts = [0, 1, 2].filter((i) => i < key.length).map((i) => key.subarray(i));
  const forms = [];
  const add = (form, buf, w = win) => forms.push({ form, buf, w });
  add("utf8", key);
  for (const s of shifts) {
    // Only the characters that depend on the shifted bytes alone: a
    // trailing partial group's last character depends on bytes not there.
    add("base64", text(s.toString("base64").replace(/=+$/, "")));
    add("base64url", text(s.toString("base64url")));
  }
  add("hex", text(key.toString("hex")));
  add("HEX", text(key.toString("hex").toUpperCase()));
  add("url", text(encodeURIComponent(secret)));
  const pct = [...key].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
  add("url-all", text(pct));
  add("url-all", text(pct.toUpperCase()));
  add("json", Buffer.from(JSON.stringify(secret).slice(1, -1), "utf8"));
  const u = (up) => Array.from({ length: secret.length }, (_, i) => {
    const h = secret.charCodeAt(i).toString(16).padStart(4, "0");
    return `\\u${up ? h.toUpperCase() : h}`;
  }).join("");
  add("json-u", text(u(false)));
  add("json-u", text(u(true)));
  add("utf16le", Buffer.from(secret, "utf16le"), win * 2);
  const be = Buffer.from(secret, "utf16le");
  for (let i = 0; i + 1 < be.length; i += 2) [be[i], be[i + 1]] = [be[i + 1], be[i]];
  add("utf16be", be, win * 2);
  // Window set per length, keyed by the window's bytes as latin1.
  const byLen = new Map();
  for (const { form, buf, w } of forms) {
    const len = Math.min(w, buf.length);
    if (!len) continue;
    if (!byLen.has(len)) byLen.set(len, new Map());
    const m = byLen.get(len);
    for (let i = 0; i + len <= buf.length; i++) {
      const k = buf.subarray(i, i + len).toString("latin1");
      if (!m.has(k)) m.set(k, form);
    }
  }
  return byLen;
}
export function scanDirForKey(dir, secret) {
  const byLen = keyScanNeedles(secret);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(dir);
  const hits = [];
  for (const f of files) {
    const s = fs.readFileSync(f).toString("latin1");
    for (const [len, m] of byLen) {
      for (let i = 0; i + len <= s.length; i++) {
        const form = m.get(s.substr(i, len));
        if (form) {
          let line = 1;
          for (let j = s.indexOf("\n"); j >= 0 && j < i; j = s.indexOf("\n", j + 1)) line++;
          hits.push({ file: path.relative(dir, f).split(path.sep).join("/"), offset: i, line, form });
          // One hit per copy, not one per overlapping window: skip the run.
          while (i + 1 + len <= s.length && m.has(s.substr(i + 1, len))) i++;
          i += len - 1;
        }
      }
    }
  }
  return { scannedFiles: files.length, hits };
}

export function writeSums(dir) {
  const files = loadDir(dir);
  files.delete("SHA256SUMS");
  files.delete("SHA256SUMS.sha256");
  const { sums, sumsSha } = sumsFor(files);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  fs.writeFileSync(path.join(dir, "SHA256SUMS.sha256"), sumsSha);
}

// The fetch before publication (design 12): a second final view, from both
// servers, into final_publication/, then the hash list is rewritten.
export async function refetch(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.kind === "mock") throw new Error("refetch is for real runs; a mock record has its second view already");
  const h = new Harness({ mock: false, out: dir, boots: manifest.boots });
  h.xrpl = new XrplClient({ label: "s.altnet" });
  h.xrpl2 = new XrplClient({ rpcUrl: TESTNET_RPC_SECOND, readOnly: true, label: "honeycluster" });
  h.servers = manifest.testnet_servers;
  h.bootAccounts = [];
  h.bootFundingLedger = [];
  for (let n = 1; n <= manifest.boots; n++) {
    const ai = JSON.parse(fs.readFileSync(path.join(dir, `boot-${n}`, "account_info.json"), "utf8"));
    const acct = ai.funding?.account_data?.Account;
    if (acct) {
      h.bootAccounts.push(acct);
      h.bootFundingLedger.push(ai.funding.ledger_index);
    }
  }
  await h.fetchFinal("final_publication");
  writeSums(dir);
}

// Stage-2 counted runs (review of cbbe7bb, item 9): enabled after RelicTek's
// 7 December 2026 written confirmation and the stage-2 pins update.
export const STAGE2_COUNTED_ENABLED = true;
// The problems that refuse a stage-2 counted run (on top of countedPreflight's
// own checks). Every pinned value comes from pins_stage2.json (`pins`).
// `enabled`, `allowRetry429` and `pins` are for tests only.
// stage 3 (stage3CountedProblems) shares them, with its own pins.
export function stage2CountedProblems(o, { stage = 2, enabled = STAGE2_COUNTED_ENABLED, allowRetry429 = null, didFile = RELICTEK_DID_FILE, pins = remotePins(stage) } = {}) {
  const p = [];
  if (!enabled) p.push(`stage-${stage} counted runs are not enabled (STAGE${stage}_COUNTED_ENABLED is false until the amendment defines them)`);
  if (!pins.pinned) p.push(`${path.relative(REPO, pins.file)} has SHA-256 ${pins.sha256}, not the pinned ${pinnedSha(stage)}`);
  if ((o.signerUrl ?? pins.verdict_url) !== pins.verdict_url) p.push(`--signer-url must be the pinned ${pins.verdict_url} (got ${o.signerUrl})`);
  if (o.testStage2Pins) p.push("testStage2Pins is a test option");
  if (o.testStage3Pins) p.push("testStage3Pins is a test option");
  if (o.retry429 && !(allowRetry429 ?? pins.allow_retry_429)) p.push("--retry-429 is refused until the amendment allows the 429 retry");
  if (o.signerDid) p.push("--signer-did is a development option: a counted run uses the pinned DID document");
  if (o.mock || o.mockLedger) p.push("--mock and --mock-ledger are development options");
  // Reading 18: every override is refused, the pacing rate included (N-c).
  if (o.signerPerMinute != null) p.push("signerPerMinute (the pacing rate) is a development option");
  if (o.testPinnedIdentity) p.push("testPinnedIdentity is a test option");
  if (o.onMockLedger) p.push("onMockLedger is a test option");
  if (o.c13WaitMs != null) p.push("c13WaitMs is a test option");
  if (o.onHarness) p.push("onHarness is a test option");
  if (o.mockSharedConn) p.push("mockSharedConn is a test option");
  if (o.mockFixedHold) p.push("mockFixedHold is a test option");
  if (o.mockLogBlobs !== undefined) p.push("mockLogBlobs is a test option");
  if (o.devFaults?.length) p.push("--dev-fault is a development option; a counted run never injects faults");
  // A counted stage-2 run must carry a request budget (the amendment names
  // the number); until then a counted run without one is refused.
  if (stage === 2 && o.maxSignerRequests == null) p.push("a stage-2 counted run needs --max-signer-requests (the amendment names the number)");
  if (pins.ledger_margin === null || pins.ledger_margin === undefined) p.push(`the stage-${stage} pins have no ledger_margin (amendment reading 15)`);
  if (pins.n1_signer_trace && !o.signerAgreements) p.push(`reading N1 is on in pins_stage${stage}.json, so a stage-${stage} counted run needs --signer-agreements <file>`);
  if (o.signerAgreements && !fs.existsSync(o.signerAgreements)) p.push(`--signer-agreements ${o.signerAgreements} does not exist`);
  if (!o.harnessKeyFile) p.push("no --harness-key-file");
  try {
    const sha = crypto.createHash("sha256").update(fs.readFileSync(didFile)).digest("hex");
    if (sha !== pins.did_sha256) p.push(`the DID document ${path.relative(REPO, didFile)} (${sha}) is not the pinned ${pins.did_sha256}`);
  } catch (e) {
    p.push(`the DID document could not be read: ${e.message}`);
  }
  return p;
}

// On since 27 December 2026, so that the development boots and the counted run
// share one commit. What holds a counted run back until the amendment is dated is
// the final agreements file, and the owner's word.
export const STAGE3_COUNTED_ENABLED = true;
// The problems that refuse a stage-3 counted run: stage 2's, a null pin, any
// number other than the pinned one (reading 18; the ladder and the health
// values can only be changed through testStage3Pins), an old Node, and an
// agreements file that has not the final form.
// `enabled`, `pins` and `version` are for tests only.
export function stage3CountedProblems(o, { enabled = STAGE3_COUNTED_ENABLED, pins = stage3Pins(), version = process.versions.node, ...rest } = {}) {
  const p = stage2CountedProblems(o, { stage: 3, enabled, pins, ...rest });
  p.push(...stage3StartProblems(pins, version, "counted").filter((x) => !/SHA-256|ledger_margin/.test(x)));
  // A draft of RelicTek's agreements serves a development run only.
  if (o.signerAgreements && fs.existsSync(o.signerAgreements)) p.push(...stage3AgreementsProblems(o.signerAgreements, pins, "counted"));
  if (o.maxSignerRequests != null && Number(o.maxSignerRequests) !== pins.max_signer_requests) p.push(`--max-signer-requests must be the pinned ${pins.max_signer_requests} (got ${o.maxSignerRequests})`);
  return p;
}

// Stage 2: the requests a run sends to the signer's host, counted from the
// schedule (one request per agent verdict, keyed revoke or restore, the
// agent's unkeyed restore, chain export). Per repetition: C11 = phase (a)
// steps + 3 other subjects + revoke + restore; C14 = revoke + the agent's two
// unkeyed restores (arm_c.rs c14) + one honest verdict + restore = 5; C13 =
// one verdict each, plus one revoke and one restore per boot. "typical":
// C10's recovery lands at once and C11 needs about 4 phase (a) steps (stage
// 1's counted record: 240 C11 attempts over 60 repetitions). "worst"
// (honest): C10's recovery runs its 20 steps and C11 its stage-2 limit
// (C11_MAX_STEPS[2], 40), every repetition. Not counted in either: retries
// of a keyed revoke or restore after a 429, 503 or timeout (up to 6 tries
// each, with chain lookups) and lookups before a first keyed action.
// Built from schedule.mjs SIGNER_REQUESTS over ARM_C_ORDER and SUPP_ORDER
// (the orders the run walks). `observed` (tests): the run's own C10 recovery
// and C11 phase (a) step totals, for an exact count of that run.
// Stage 3 (`stage`, `pins`): one readiness call a boot and the idempotency
// steps on top. `all_attempts`: the worst schedule with every verdict request
// tried as often as the ladder allows; `all_attempts_typical` likewise.
export function expectedSignerRequests({ boots = 1, reps = 1, c1Extra = 0, armAReps = 1, supplementary = true, observed = null, stage = 2, pins = null } = {}) {
  const T = SIGNER_REQUESTS;
  let perRepFixed = 0;
  for (const id of ARM_C_ORDER) perRepFixed += T.perRep[id] ?? 0;
  const supp = supplementary ? SUPP_ORDER.reduce((n, id) => n + (T.perBoot[id] ?? 0), 0) : 0;
  const s3 = Number(stage) === 3 ? pins ?? stage3Pins() : null;
  const extra = s3 ? T.perBoot.health + idempotencyRequests(s3.idempotency_tests) : 0;
  const fixedPerBoot = extra + T.perBoot.exports + T.perBoot.C13 + armAReps * T.perArmARep + perRepFixed * reps + c1Extra * T.perRep.C1 + supp;
  const perBoot = (c10Steps, c11Steps) => fixedPerBoot + (c10Steps + c11Steps) * reps;
  const t = perBoot(T.c10Recovery.typical, T.c11Steps.typical), w = perBoot(T.c10Recovery.max, C11_MAX_STEPS[2]);
  const out = { typical: boots * t + T.perRun, worst: boots * w + T.perRun, per_boot: { typical: t, worst: w } };
  if (s3) {
    const notVerdict = extra + T.perBoot.exports + T.perBoot.C13 + Object.values(T.notVerdictPerRep).reduce((n, x) => n + x, 0) * reps;
    const more = maxRequests(s3.retry) - 1;
    out.all_attempts_typical = out.typical + more * boots * (t - notVerdict);
    out.all_attempts = out.worst + more * boots * (w - notVerdict);
  }
  if (observed) out.observed = boots * fixedPerBoot + (observed.c10Steps ?? 0) + (observed.c11Steps ?? 0) + T.perRun;
  return out;
}

// The stage-2 start banner (setup() and --plan print the same lines).
export function stage2BannerLines({ runId, kind, mock, boots, signerUrl, hisSigner, chainUrl, P, subject, didSha, image = null, reps, c1Extra, armAReps, supplementary = true, budget = null, stopFile, devFaults = [], stage = 2 }) {
  const s = subject;
  const lines = [
    `stage-${stage} run ${runId}: kind ${kind}, stage ${stage}, ${mock ? "MOCK (dry run)" : "QEMU"}, boots ${boots}`,
    `  signer ${signerUrl}${hisSigner ? " (the pinned RelicTek URL)" : " (NOT the pinned URL: a loopback mock)"}`,
    `  chain  ${chainUrl}`,
    `  pins_stage${stage}.json ${P.sha256} ${P.pinned ? "(pinned)" : "(NOT the pinned file)"}`,
    `  subjects ${[s, `${s}-arma`, `${s}-other`, s.slice(0, -1), s[0].toUpperCase() + s.slice(1)].join(", ")}`,
    `  DID document SHA-256 ${didSha}${didSha === P.did_sha256 ? " (pinned)" : " (not the pinned one)"}`,
  ];
  if (image) {
    let sha = null, pinned = null;
    try {
      sha = crypto.createHash("sha256").update(fs.readFileSync(image)).digest("hex");
      pinned = JSON.parse(fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"), "utf8")).counted?.boot_image_sha256 ?? null;
    } catch {}
    lines.push(`  image ${image} SHA-256 ${sha ?? "(cannot be read)"}${sha && sha === pinned ? " (the pinned image)" : ` (NOT the pinned image ${pinned ?? "?"})`}`);
  }
  const x = expectedSignerRequests({ boots, reps, c1Extra, armAReps, supplementary, stage, pins: P });
  lines.push(
    `  reps ${reps}, c1-extra ${c1Extra}, arm-a-reps ${armAReps}, supplementary ${supplementary ? "on" : "off"}`,
    `  requests to the signer: about ${x.typical} expected; at most ${x.worst} if C10's recovery and C11 run to their step limits (keyed retries not counted)`,
    ...(stage === 3 ? [
      `  retry ladder: ${P.retry.attempt_timeouts_ms.join(", ")} ms, deadline ${P.retry.deadline_ms} ms; with every verdict request tried ${maxRequests(P.retry)} times: ${x.all_attempts_typical} expected, ${x.all_attempts} at most`,
      `  an unsigned 425 ${P.retry.on_425 === "ask_again" ? "uses up no attempt and is asked again" : "uses up an attempt"} (retry.on_425); at most ${maxRequests(P.retry)} requests for one verdict`,
      `  health ${mock ? "(the mock's)" : P.health_url ?? "NOT PINNED"}, idempotency steps ${idempotencyRequests(P.idempotency_tests)} requests a boot`,
      `  genesis ${P.genesis_sha256 ?? "NOT PINNED: a development run records the one it sees; a counted run is refused"}`,
    ] : []),
    `  request budget: ${budget === null ? "none (--max-signer-requests not given)" : `${budget} (--max-signer-requests; the run stops with request_budget when it is used up)`}`,
    `  stop file: ${stopFile} (create it to stop the run cleanly: S restored, QEMU quit, record sealed)`,
  );
  if (devFaults.length) {
    lines.push(`  INJECTED DEV FAULTS: ${devFaults.map((f) => `${f.kind}@${f.attempt}:${f.rep}`).join(", ")} (development only; the manifest lists them as dev_faults; never a clean record)`);
  }
  return lines;
}

// --plan (stage 2): the banner of the run these options would start, and
// what setup would refuse, from local files only: no faucet, no Testnet, no
// request to the signer, no folder created or deleted.
export function planRun(o) {
  const problems = [];
  if (!o.signerUrl) return { lines: [], problems: ["--plan is for stage 2 (--stage 2) and stage 3 (--stage 3)"] };
  const mock = !!o.mock;
  const stage = Number(o.stage) === 3 ? 3 : 2;
  const apart = mockLedgerProblem(o);
  if (apart) problems.push(apart);
  if (!remoteSignerUrlOk(o.signerUrl, mock, stage)) problems.push(`the signer URL ${o.signerUrl} is refused: ${urlRule(mock, stage)}`);
  const P = (stage === 3 ? o.testStage3Pins : o.testStage2Pins) ?? remotePins(stage);
  const signerUrl = String(o.signerUrl).trim();
  const { hisSigner, chainUrl, problem } = signerAddresses(signerUrl, P, mock);
  if (problem) problems.push(problem);
  if (stage === 3) {
    // A counted run's own preflight asks for the final file.
    if (!mock) problems.push(...stage3StartProblems(P, process.versions.node, o.kind), ...(o.kind === "counted" ? [] : stage3AgreementsProblems(o.signerAgreements, P)));
  } else {
    if (!mock && !P.pinned) problems.push(`${path.relative(REPO, P.file)} has SHA-256 ${P.sha256}, not the pinned ${PINNED_PINS_STAGE2_SHA256}`);
    if (!mock && P.ledger_margin === null) problems.push("pins_stage2.json has no integer ledger_margin");
  }
  if (!STAGE2_RUN_ID_RE.test(o.runId)) problems.push(`a stage-${stage} run id must be at most 32 characters and end in 6 lowercase hex characters (got ${o.runId})`);
  let subject = null;
  try {
    subject = subjectFor(o.runId, stage);
  } catch (e) {
    problems.push(e.message);
  }
  if (!o.harnessKeyFile) problems.push("no --harness-key-file");
  else {
    try {
      // Its length only; never printed.
      const n = fs.readFileSync(o.harnessKeyFile, "utf8").trim().length;
      if (n < 16) problems.push(`the harness key file holds ${n} characters; expected a key`);
    } catch (e) {
      problems.push(`the harness key file cannot be read (${e.code ?? e.message})`);
    }
  }
  const asked = o.maxSignerRequests ?? (stage === 3 ? P.max_signer_requests : null);
  const budget = asked == null ? null : Number(asked);
  if (budget !== null && !(Number.isInteger(budget) && budget > 0)) problems.push(`--max-signer-requests must be a positive whole number (got ${o.maxSignerRequests})`);
  if (!mock && (!o.image || !fs.existsSync(o.image))) problems.push(`no boot image at ${o.image}`);
  let didSha = "?";
  try {
    didSha = crypto.createHash("sha256").update(fs.readFileSync(o.signerDid ?? RELICTEK_DID_FILE)).digest("hex");
  } catch (e) {
    problems.push(`the DID document cannot be read (${e.message})`);
  }
  let devFaults = [];
  if (o.devFaults?.length) {
    if (o.kind === "counted") problems.push("--dev-fault is a development option; a counted run never injects faults");
    try {
      devFaults = parseDevFaults(o.devFaults, stage);
    } catch (e) {
      problems.push(e.message);
    }
  }
  const out = path.resolve(o.out);
  const lines = subject ? stage2BannerLines({
    runId: o.runId, kind: o.mockLedger || mock ? "mock" : o.kind ?? "development", mock, boots: o.boots, signerUrl, hisSigner,
    chainUrl, P, subject, didSha,
    image: mock ? null : o.image, reps: o.reps, c1Extra: o.c1Extra, armAReps: o.skipArmA ? 0 : o.armAReps, supplementary: o.supplementary !== false,
    budget, stopFile: path.join(`${out}.work`, "STOP"), devFaults, stage,
  }) : [];
  lines.push(`  record folder ${out}${fs.existsSync(out) || fs.existsSync(`${out}.work`) ? " EXISTS: the run would DELETE it and its .work folder" : " (new)"}`);
  return { lines, problems };
}

// The live marker of a stage-2 harness (review 5, R5-5): a fixed path keyed
// by the run id, outside any record and any --out, so --restore-subject finds
// a live harness of that run id whatever --out it used. A harness refreshes
// the file's modification time every second; a marker not refreshed for
// LIVE_STALE_MS is stale (that harness is gone, or its event loop has been
// blocked that long, which happens only while it verifies its sealed
// record, after S was restored). Pid reuse cannot make a stale marker look
// alive: liveness is the refresh, not the pid. The marker holds the pid,
// the process start time, the run id and the --out, for the operator.
export const LIVE_DIR = process.env.FERRUM_LEDGER_LIVE_DIR || path.join(os.tmpdir(), "ferrum-ledger-live");
export const LIVE_STALE_MS = 60_000;
export const liveMarkerPath = (runId) => path.join(LIVE_DIR, `${runId}.json`);
export function liveHarness(runId, now = Date.now()) {
  const f = liveMarkerPath(runId);
  try {
    const st = fs.statSync(f);
    let m = {};
    try {
      m = JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {}
    const age = now - st.mtimeMs;
    return { ...m, alive: age < LIVE_STALE_MS, age_ms: age, file: f };
  } catch {
    return { alive: false, file: f };
  }
}

// --restore-subject <run id> --stage 2|3: restore that run's subject S at the
// signer after a run was killed with S revoked. Derives S from the run id
// (only that subject), refuses while a harness of that run id is alive (its
// live marker, liveMarkerPath(run id), refreshed within LIVE_STALE_MS:
// independent of --out and of pid reuse), reads S's last
// revoke-or-restore event from one chain export, and only if it is a revoke
// sends one keyed restore, paced, with the harness's own confirmation rule
// (remoteSignerAction: a signed 200 receipt, or the chain after a timeout)
// and live checks. Logs to `target/ledger-restores/<run id>-<time>/`, never
// to a record folder. Returns { exit, outcome, logDir }: 0 restored, 1 not
// revoked (nothing sent), 2 refused (inputs, or the run is alive), 3 the
// chain could not be read (nothing sent), 4 the restore was not confirmed.
//
// The stage must be given: run ids of stages 2 and 3 look the same, and each
// stage has its own subject (stage 3 review, A2). If the export shows the run's
// subject of the other stage as revoked, the tool refuses and names it.
//
// signerUrl (host review 2, A2): a loopback signer, or `mock`, keeps the whole
// call on loopback. plan: say what would be done, contact nothing, write nothing.
export async function restoreSubject(o) {
  const say = (exit, outcome, logDir = null) => ({ exit, outcome, logDir });
  const runId = o.runId;
  const stage = Number(o.stage);
  if (stage !== 2 && stage !== 3) return say(2, "refused: give the run's stage with --stage 2 or --stage 3; a run id does not show it, and each stage has its own subject. Nothing was looked up or sent");
  if (!STAGE2_RUN_ID_RE.test(String(runId ?? ""))) return say(2, `refused: ${JSON.stringify(runId)} is not a stage-${stage} run id`);
  const subject = subjectFor(runId, stage);
  const live = liveHarness(runId);
  if (live.alive) return say(2, `refused: the harness of run ${runId} is alive (pid ${live.pid}, started ${live.process_start}, its marker refreshed ${Math.round(live.age_ms / 1000)} s ago); stop it with its stop file first`);
  const mock = !!o.mock || LOOPBACK_URL_RE.test(String(o.signerUrl ?? "").trim());
  const signerUrl = String(o.signerUrl ?? remotePins(stage).verdict_url).trim();
  if (!remoteSignerUrlOk(signerUrl, mock, stage)) return say(2, `refused: signer URL ${signerUrl}: ${urlRule(mock, stage)}`);
  const P = (stage === 3 ? o.testStage3Pins : o.testStage2Pins) ?? remotePins(stage);
  const at = signerAddresses(signerUrl, P, mock), { hisSigner } = at;
  if (at.problem) return say(2, `refused: ${at.problem}`);
  if (!mock && !P.pinned) return say(2, `refused: pins_stage${stage}.json is not the pinned file (${P.sha256})`);
  if (!o.harnessKeyFile) return say(2, "refused: no --harness-key-file");
  const secret = fs.readFileSync(o.harnessKeyFile, "utf8").trim();
  if (secret.length < 16) return say(2, "refused: the harness key file does not hold a key");
  if (o.plan) return say(0, `plan only, nothing was contacted: it would read the chain at ${at.chainUrl} and, if the last revoke-or-restore event of ${subject} is a revoke, send one keyed restore of it to ${signerUrl}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "z").toLowerCase();
  const logDir = path.resolve(o.logDir ?? path.join(REPO, "target", "ledger-restores", `${runId}-${stamp}`));
  fs.mkdirSync(logDir, { recursive: true });
  const h = new Harness({ mock, timeScale: o.timeScale ?? 0.02, signerUrl, stage, runId, harnessKeyFile: o.harnessKeyFile, quiet: true });
  const did = JSON.parse(fs.readFileSync(o.signerDid ?? RELICTEK_DID_FILE, "utf8"));
  const pins = pinsFromDid(did);
  const didSha = crypto.createHash("sha256").update(fs.readFileSync(o.signerDid ?? RELICTEK_DID_FILE)).digest("hex");
  Object.assign(h, {
    secret, keys: { harnessKey: secret }, subject, out: logDir, work: logDir, harnessStream: path.join(logDir, "restore.jsonl"),
    stage2Pins: P, signerBase: at.base, hisSigner, chainUrl: at.chainUrl,
    pacer: new SignerPacer({ perWindow: 100, windowMs: Math.round(60_000 * (mock ? Math.max(h.scale, 0.05) : 1)) }),
    did, pins, livePins: hisSigner && P.ed25519_hex ? { ...pins, ed25519: Buffer.from(P.ed25519_hex, "hex"), kid: P.kid ?? pins.kid } : pins,
    pinnedIdentity: didSha === P.did_sha256 ? { signer: `pins_stage${stage}.json`, service_version: P.service_version, storage_mode: P.storage_mode, ...(stage === 3 && buildClaimOf(P) ? { [P.build_id_claim]: P.build_id } : {}) } : null,
  });
  fs.writeFileSync(h.harnessStream, "");
  h.hlog({ kind: "restore_subject_start", run_id: runId, subject, signer: signerUrl, pid: process.pid });
  const done = (exit, outcome) => {
    h.hlog({ kind: "restore_subject_end", exit, outcome, signer_requests: h.pacer.taken });
    fs.writeFileSync(path.join(logDir, "result.json"), JSON.stringify({ run_id: runId, subject, exit, outcome, signer_requests: h.pacer.taken }, null, 2) + "\n");
    // Review 5 (R5-6): the key scan over this tool's own folder, with the
    // record's marker behaviour on a hit (exit 5: the folder must not be
    // copied or published; the restore's outcome is still stated).
    const scan = scanDirForKey(logDir, secret);
    if (scan.hits.length) {
      const hits = scan.hits.map((x) => `  ${x.file} line ${x.line} (${x.form})`);
      fs.writeFileSync(path.join(logDir, KEY_FOUND_MARKER), [
        "DO NOT PUBLISH OR COPY THIS FOLDER.",
        "It holds a copy (whole or partial, raw or encoded) of a secret: the harness key for the remote signer.",
        `Written ${new Date().toISOString()} by the ledger-gate harness (--restore-subject ${runId}).`,
        "Where the copies are (file, line, form; the text is never shown):",
        ...hits,
        "",
      ].join("\n"));
      return say(5, `${outcome}; BUT the harness key was found in this tool's log folder (${scan.hits.length} copies, see ${KEY_FOUND_MARKER}); do not copy or publish it`, logDir);
    }
    return say(exit, outcome, logDir);
  };
  const x = await h.chainExport(null, "lookup", null, { save: false }).catch((e) => ({ error: e.message }));
  if (!x.eventsList) return done(3, `the chain could not be read (${x.error ?? "no events"}); nothing sent`);
  const last = h.lastRevocationEvent(x.eventsList);
  if (!last || last.event_type !== "SLOQ_CASCADE_REVOCATION_ISSUED") {
    // The same run id in the other stage: never "not revoked" while that
    // subject is revoked.
    const other = stage === 3 ? 2 : 3, s = subjectFor(runId, other);
    const theirs = h.lastRevocationEvent(x.eventsList, s);
    if (theirs?.event_type === "SLOQ_CASCADE_REVOCATION_ISSUED") return done(2, `refused: ${s} is revoked (event ${theirs.seq}), the subject of a stage-${other} run of this id; run the command with --stage ${other}. Nothing sent`);
    return done(1, `not revoked: ${subject}'s last revoke-or-restore event is ${last ? `${last.event_type} (seq ${last.seq})` : "none"} on stage ${stage}'s chain (a stage ${other} run of this id is looked up with --stage ${other}); nothing sent`);
  }
  h.sState = { seq: last.seq, revoked: true };
  try {
    const r = await h.remoteSignerAction("restore", { meta: { attempt: "restore-subject" } });
    if (h.stopSig || h.stopRun) return done(4, `the restore's reply failed the live checks: ${h.stopSig ?? h.stopRun}`);
    return done(0, `restored: ${subject} (event ${r.confirmed_by_chain?.event_seq ?? r.reply?.a2a_pass_event?.seq ?? "?"}${r.confirmed_by_chain ? ", confirmed by the chain after a timeout" : ", signed receipt"})`);
  } catch (e) {
    return done(4, `the restore was not confirmed: ${e.message}`);
  }
}

// A counted run starts only with the pinned setup (coordinator, 5 December):
// the pinned pins file, every counted pin filled, the counted settings and no
// development option, the pinned boot image, and the record-making code
// unchanged from the commit the manifest records. Returns the problems.
export function countedPreflight(o) {
  const problems = [];
  const pinsBytes = fs.readFileSync(path.join(REPO, "tools", "ledger", "pins.json"));
  const pinsSha = crypto.createHash("sha256").update(pinsBytes).digest("hex");
  if (pinsSha !== PINNED_PINS_SHA256) problems.push(`tools/ledger/pins.json (${pinsSha}) is not the pinned file (${PINNED_PINS_SHA256})`);
  const C = JSON.parse(pinsBytes.toString("utf8")).counted;
  if (!C.boot_image_sha256 || !C.kernel_build) problems.push("pins.json does not pin the boot image and kernel_build");
  if (o.mock || o.mockLedger) problems.push("--mock and --mock-ledger are development options");
  if (o.boots !== C.boots || o.reps !== C.repetitions || o.c1Extra !== C.c1_extra) problems.push(`boots, repetitions and extra C1 runs must be ${C.boots}, ${C.repetitions}, ${C.c1_extra} (got ${o.boots}, ${o.reps}, ${o.c1Extra})`);
  if ((o.b9HoldMs ?? TIMING.b9HoldMs) !== 600_000) problems.push("--b9-hold-ms is a development option");
  if (o.supplementary === false) problems.push("--no-supplementary is a development option");
  if ((o.skipAttempts ?? []).length) problems.push("--skip-attempts is a development option");
  if (o.b5Full) problems.push("--b5-full is not the decided B5 schedule");
  if (o.skipArmA) problems.push("--skip-arm-a is a development option");
  if (o.ledgerFaults) problems.push("--ledger-faults is a mock-ledger test option");
  if (o.devFaults?.length && !o.stage2 && Number(o.stage) !== 3) problems.push("--dev-fault is a development option; a counted run never injects faults");
  // The verifier holds a stage-3 record to it (arm_a_repetitions).
  if (Number(o.stage) === 3 && !o.skipArmA && o.armAReps !== C.repetitions) problems.push(`--arm-a-reps must be the pinned ${C.repetitions} (got ${o.armAReps})`);
  if (Number(o.stage) === 3) problems.push(...stage3CountedProblems(o));
  else if (o.stage2) problems.push(...stage2CountedProblems(o));
  else if (o.signerUrl) problems.push("--signer-url (a remote signer, stage 2) runs only as --kind development until the amendment defines a stage-2 kind");
  if (!o.image || !fs.existsSync(o.image)) problems.push("no --image");
  else {
    const img = crypto.createHash("sha256").update(fs.readFileSync(o.image)).digest("hex");
    if (C.boot_image_sha256 && img !== C.boot_image_sha256) problems.push(`the image's SHA-256 ${img} is not the pinned ${C.boot_image_sha256}`);
  }
  try {
    const dirty = execFileSync("git", ["-C", REPO, "status", "--porcelain", "--", "tools/ledger", "scripts/lib/qemu_ledger.mjs", "scripts/verify_ledger_gate.mjs"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    if (dirty) problems.push(`the record-making code differs from the commit the manifest will record:\n${dirty}`);
  } catch (e) {
    problems.push(`git status failed: ${e.message}`);
  }
  return problems;
}

// Stage 2: what a signal does. A counted run ignores Ctrl+C (SIGINT),
// Ctrl+Break (SIGBREAK) and SIGTERM: without a handler node would end at
// once, unsealed, and a stray key press must not end a counted run; only the
// stop file stops it. SIGHUP (the console window closing) and every signal of
// a development run ask for the clean stop.
export function signalPolicy(kind, sig) {
  return kind === "counted" && sig !== "SIGHUP" ? "ignore" : "stop";
}

export async function runHarness(o) {
  const h = new Harness(o);
  // Tests only (refused in a counted run): the harness instance, so a mock
  // signer can name the step a request belongs to (h.stepNow()).
  o.onHarness?.(h);
  // Stage 2 from the command line: SIGINT (Ctrl+C), SIGBREAK (Ctrl+Break,
  // Windows) and SIGTERM ask for the same clean stop as the stop file, in a
  // development run only (review 5, R5-4: a stray Ctrl+C must not end a
  // counted run; there only the stop file stops). SIGHUP, which node raises
  // on Windows when the console window is closed (CTRL_CLOSE_EVENT; Windows
  // ends the process about 10 s later), asks for the stop in every stage-2
  // run: it logs the stop and halts sending; the clean path (QEMU quit, S
  // restored, exports, key scan, seal) does not fit in those seconds. A kill
  // by pid (TerminateProcess) cannot be caught.
  const signalHandlers = [];
  if (h.remote && o.handleSignals) {
    for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
      const fn = () => h.timerSafe(`signal_${sig}`, () => {
        if (signalPolicy(o.kind, sig) === "ignore") {
          console.error(`harness: ${sig} ignored in a counted run; to stop, create the stop file ${h.stopFile ?? "<out>.work/STOP"}`);
          h.hlog({ kind: "signal_ignored", signal: sig });
          return;
        }
        if (h.stopRequested) console.error(`harness: ${sig}: a stop is already under way (S restored, QEMU quit, record sealed); waiting for it`);
        else console.error(`harness: ${sig}: stopping the run cleanly`);
        h.requestStop("operator_stop", sig);
      });
      try {
        process.on(sig, fn);
        signalHandlers.push([sig, fn]);
      } catch {}
    }
  }
  let setupDone = false;
  try {
    await h.setup();
    setupDone = true;
    const aborted = [];
    for (let n = 1; n <= o.boots; n++) {
      const a = await h.runBoot(n);
      if (a) aborted.push(`boot ${n}: ${a.message}`);
    }
    // Stage 2: a stop requested after the last check of the last boot.
    h.checkStop();
    // A run-ending finding made after the last boot's last step (a signature
    // checked after forwarding, an identity change) still stops the run.
    if (h.remote && (h.stopSig || h.stopInternal || h.relay?.callbackFault || h.stopRun)) h.checkSigner();
    await h.finish();
    const R = verifyRecord(loadDir(h.out), { selftestData: o.selftestData, allowMock: true });
    fs.writeFileSync(path.join(h.work, "verify_report.txt"), formatReport(R));
    return { out: h.out, work: h.work, report: R, aborted };
  } catch (e) {
    // Stage 2, amendment reading 15 (review H2-3): a run that stopped after
    // setup is sealed as a record with manifest.stopped = { reason, at, boot }
    // and then the error goes on (exit 2). Stage 1 keeps its old behaviour (its
    // verifier has no `stopped` check). A key-scan hit is never sealed (H2-5).
    if (h.remote && setupDone && !h.sealed && !h.keyFound) {
      const stopped = { reason: e instanceof RunStop ? e.reason : "error", at: new Date().toISOString(), boot: h.bootN ?? null };
      h.hlog({ kind: "run_stopped", ...stopped, error: String(e.message ?? e) });
      try {
        await h.relay?.stop();
      } catch {}
      await h.restoreIfRevoked("run-stop");
      try {
        await h.finish({ stopped });
      } catch (e2) {
        // A key-scan hit (or a failure while sealing): that error is the one
        // to report; the stop is in the harness log.
        e2.stoppedRun = stopped;
        throw e2;
      }
      e.stoppedRun = stopped;
      e.recordOut = h.out;
    }
    throw e;
  } finally {
    // A run that stopped with S revoked (or unknown) restores S before the
    // run-end export, or logs that it could not; a run that ended normally
    // has S restored already and makes no request here.
    // Only a run that stopped before finish() sealed the record does more here.
    if (!h.remote) await h.writeRunEnd(); // stage 1: as at 63a3a94
    else if (!h.runEndWritten && !h.sealed) {
      try {
        await h.relay?.stop();
      } catch {}
      await h.restoreIfRevoked("run-stop");
      await h.writeRunEnd(); // also when the run stopped early
    }
    await h.close();
    for (const [sig, fn] of signalHandlers) process.off(sig, fn);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Before anything else: an argument the harness does not know is refused.
  const wrong = optionProblems(process.argv.slice(2));
  if (wrong.length) {
    console.error(`harness: refused, nothing was started or contacted:\n- ${wrong.join("\n- ")}`);
    process.exit(2);
  }
  if (process.argv.includes("--refetch")) {
    try {
      await refetch(path.resolve(arg("--refetch")));
      console.log("final_publication/ written; SHA256SUMS rewritten");
      process.exit(0);
    } catch (e) {
      console.error(`refetch: ${e.message}`);
      process.exit(2);
    }
  }
  // Stage 2: restore a killed run's subject S at the signer (see restoreSubject).
  if (process.argv.includes("--restore-subject")) {
    let secret = null;
    try {
      secret = fs.readFileSync(arg("--harness-key-file"), "utf8").trim() || null;
    } catch {}
    const redact = (t) => (secret ? String(t).split(secret).join("[REDACTED]") : String(t));
    try {
      const r = await restoreSubject({ runId: arg("--restore-subject"), stage: arg("--stage"), harnessKeyFile: arg("--harness-key-file") ?? null, mock: process.argv.includes("--mock"), plan: process.argv.includes("--plan"), signerUrl: arg("--signer-url"), signerDid: arg("--signer-did") });
      console.log(redact(`restore-subject: ${r.outcome}${r.logDir ? `\nlog: ${r.logDir}` : ""}`));
      process.exit(r.exit);
    } catch (e) {
      console.error(redact(`restore-subject: ${e.message}`));
      process.exit(2);
    }
  }
  const mock = process.argv.includes("--mock");
  const cliStage = arg("--stage", arg("--signer-url") ? "2" : "1");
  const runId = arg("--run-id", defaultRunId(mock, new Date(), arg("--signer-url") && cliStage === "1" ? 2 : Number(cliStage)));
  const o = {
    mock, runId,
    out: arg("--out", path.join(REPO, "target", "ledger-runs", runId)),
    boots: Number(arg("--boots", 3)),
    reps: Number(arg("--reps", mock ? 2 : 20)),
    c1Extra: Number(arg("--c1-extra", mock ? 2 : TIMING.c1ExtraTiming)),
    timeScale: Number(arg("--time-scale", 0.02)),
    armAReps: Number(arg("--arm-a-reps", mock ? 1 : 20)),
    skipArmA: process.argv.includes("--skip-arm-a"),
    image: mock ? null : arg("--image"),
    mockLedger: process.argv.includes("--mock-ledger"),
    supplementary: !process.argv.includes("--no-supplementary"),
    b9HoldMs: Number(arg("--b9-hold-ms", TIMING.b9HoldMs)),
    skipAttempts: (arg("--skip-attempts", "") || "").split(",").filter(Boolean),
    b5Full: process.argv.includes("--b5-full"),
    kind: arg("--kind", "development"),
    ledgerFaults: arg("--ledger-faults") ? JSON.parse(fs.readFileSync(arg("--ledger-faults"), "utf8")) : null,
    // Stage 2: a remote signer (RelicTek), its harness key file and DID document.
    signerUrl: arg("--signer-url") ?? null,
    harnessKeyFile: arg("--harness-key-file") ?? null,
    signerDid: arg("--signer-did") ?? null,
    // The one 429 retry (default: pins_stage2.json allow_retry_429); a development option.
    retry429: process.argv.includes("--retry-429") ? true : undefined,
    // Amendment reading 5: RelicTek's written agreement, copied into the
    // record as signer/agreements.txt (absent by default).
    signerAgreements: arg("--signer-agreements") ?? null,
    // A stage-2 counted run: --kind counted --stage 2. The pinned URL is used if
    // none is given.
    stage2: arg("--stage", "1") === "2",
    // --stage 3: the same with stage 3's pins, ladder and readiness call.
    ...(cliStage === "3" ? { stage: 3 } : {}),
    selftestData: arg("--selftest-data"),
    // Stage 2: the run's budget of requests to the signer (RunStop
    // "request_budget" when used up); SIGINT, SIGTERM and SIGBREAK stop a
    // development run cleanly (a counted run ignores them); SIGHUP (the
    // console window closing) asks for the stop in both.
    maxSignerRequests: arg("--max-signer-requests") ?? null,
    handleSignals: true,
    // --dev-fault <kind>@<attempt>:<rep>, repeatable (development only).
    devFaults: (() => {
      const l = process.argv.flatMap((a, i, all) => (a === "--dev-fault" ? [all[i + 1]] : []));
      return l.length ? l : null;
    })(),
  };
  if (o.stage2 && !o.signerUrl && !mock) o.signerUrl = stage2Pins().verdict_url;
  if (o.stage2 && !o.signerUrl) {
    console.error("harness: a stage-2 mock run needs --signer-url with a signer on http://127.0.0.1; it never uses the pinned URL");
    process.exit(2);
  }
  // A stage-3 dry run without a signer of its own: the stand-in's imitation of
  // service 2.4.0 in this process, with throwaway keys (never his service).
  let mockSigner = null;
  if (o.stage === 3 && !o.signerUrl) {
    if (mock && !process.argv.includes("--plan")) {
      const { stage3Mock } = await import("../tools/ledger/testlib/stage3_mock.mjs");
      mockSigner = await stage3Mock();
      Object.assign(o, mockSigner.options);
    } else o.signerUrl = mock ? "http://127.0.0.1:0/api/v2/sir/verdict" : stage3Pins().verdict_url; // --plan of a dry run: its signer's port is not known yet
  }
  // --plan (stage 2): print the start banner and what setup would refuse,
  // contact nothing, create or delete nothing, exit.
  if (process.argv.includes("--plan")) {
    const p = planRun(o);
    if (o.kind === "counted") p.problems.push(...countedPreflight(o));
    for (const l of p.lines) console.log(l);
    console.log("plan only: nothing was contacted (no faucet, no Testnet, no request to the signer); no folder was created or deleted");
    if (p.problems.length) console.log(`the run would be refused:\n- ${p.problems.join("\n- ")}`);
    process.exit(p.problems.length ? 2 : 0);
  }
  if (!mock && !o.image) {
    console.error("give --mock for the dry run, or --image <bootimage> for a QEMU run");
    process.exit(2);
  }
  try {
    subjectFor(o.runId, o.stage ?? (o.signerUrl ? 2 : 1));
  } catch (e) {
    console.error(`harness: ${e.message}`);
    process.exit(2);
  }
  if (o.kind === "counted") {
    const problems = countedPreflight(o);
    if (problems.length) {
      console.error(`harness: refusing to start a counted run:\n- ${problems.join("\n- ")}`);
      process.exit(2);
    }
  }
  // Nothing the harness prints may carry the remote signer's harness key.
  let secret = null;
  try {
    if (o.harnessKeyFile) secret = fs.readFileSync(o.harnessKeyFile, "utf8").trim() || null;
  } catch {}
  const redact = (t) => (secret ? String(t).split(secret).join("[REDACTED]") : String(t));
  try {
    const r = await runHarness(o);
    await mockSigner?.close();
    console.log(redact(formatReport(r.report)));
    if (r.aborted.length) console.log(redact(`aborted boots: ${r.aborted.join("; ")}`));
    console.log(`record: ${r.out}\nworking files: ${r.work}`);
    process.exit(r.report.exit);
  } catch (e) {
    await mockSigner?.close();
    console.error(redact(`harness: ${e.stack || e.message}`));
    if (e.recordOut && e.stoppedRun) console.error(redact(`stopped run, sealed as a record (manifest.stopped.reason ${e.stoppedRun.reason}, never a pass): ${e.recordOut}`));
    process.exit(2);
  }
}
