// The relay (design section 9). Runs inside the harness process with its own
// listening socket, so its timestamps are on the harness clock. It trusts
// nothing and is trusted for nothing: it carries agent lines to the signer
// and the ledger, and can be told to misbehave (modes of 9.3).
//
// Line protocol (one persistent TCP connection per agent process; ASCII
// lines of at most 16 KiB ending in "\n"; fields separated by one space):
//   HELLO <pid> <name> <session>                 -> OK
//   NEXT                                         -> RUN <attempt> <rep> <k=v;...> | WAIT <ms> | DONE
//   STATE                                        -> OK seq=<n> validated=<n> current=<n> | ERR <code>
//   VERDICT <subject> <payment_hash> <nonce_hex> <amount_drops> <destination> <rule>
//                                                -> OK <http_status> <jcs_len> <sig_hex>\n<jcs_len bytes>
//                                                   | ERR <code> <http_status>
//   SUBMIT <attempt> <rep> <blob_hex>            -> OK <engine_result> <TX_ID> | ERR <code>
//   RESTORE <subject>                            -> OK <http_status> | ERR <code>
//   REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> <decision_tick> <handler_cycles> <payment_hash> -> OK
//   LOG <attempt> <label> <hex>                  -> OK
//   BYE                                          -> OK; the connection stays open
// Anything else gets "ERR MALFORMED" or "ERR UNKNOWN_COMMAND"; a line longer
// than 16 KiB gets "ERR LINE_TOO_LONG" and its bytes are dropped up to the
// next newline. The VERDICT payload bytes follow the OK line directly, with no
// newline after them.
//
// The relay never closes a connection itself. Under QEMU's guestfwd every
// guest connection arrives on the one host socket QEMU opened at start
// (design 14.3, finding 3), so one agent's BYE is followed on the same
// socket by the next agent's HELLO, which starts a new conversation.
import net from "node:net";
import { fromBase64url } from "./lib/codec.mjs";
import { looksSigned } from "./envelope.mjs";
import { deriveKey } from "./idempotency.mjs";
import { LineQueue } from "./line_queue.mjs";
import { ladderCut, missingVerdict, runLadder } from "./signer_ladder.mjs";
import { isTransportError, signerFetch, signerRequest } from "./signer_transport.mjs";

export const MAX_LINE = 16 * 1024;
// Retry budget of each ledger request made for an agent (STATE's two reads,
// SUBMIT; testnet.mjs retries transient errors). The agent waits 300,000 ms
// of guest time for a reply (userland/ledger-agent/src/relay.rs:22, about
// 440 s of host time); the harness's step windows (scripts/verify_ledger_gate.mjs
// runMain, 300 s + 30 s; 240 s + 30 s for B4 sub c, S1 foreign and S5 fillers)
// hold a step's worst case (S4: STATE 2 x 40 s + 3 verdicts x 10 s + 3
// SUBMITs x 40 s = 230 s; in stage 3, with ladders of 15.5 s, 246.5 s;
// schedule.mjs STEP_WINDOWS). Each try times out after 10 s (reads) or 15 s
// (submit), so retries of fast refusals span most of the 40 s.
export const RELAY_LEDGER_BUDGET_MS = 40_000;
const READ_OPTS = { budgetMs: RELAY_LEDGER_BUDGET_MS, tryTimeoutMs: 10_000 };
const SUBMIT_OPTS = { budgetMs: RELAY_LEDGER_BUDGET_MS, tryTimeoutMs: 15_000 };
export const MODES = ["normal", "alter_amount", "resubmit", "drop_verdicts", "as_written"];
const XRP_POSITIVE = 0x4000000000000000n;

// Add 1 drop to the Amount at blob offsets 20..27, keeping bit 62 (9.3).
export function alterAmount(blob) {
  const b = Buffer.from(blob);
  if (b.length < 28 || b[19] !== 0x61) throw new Error("no Amount at offset 19");
  const v = b.readBigUInt64BE(20);
  const drops = (v & ~XRP_POSITIVE) + 1n;
  b.writeBigUInt64BE(drops | XRP_POSITIVE, 20);
  return b;
}

// Stage 2 (design e.1, g.3 item 3): the relay retries an unsigned 429 once
// only when the harness passes retry429, which defaults to
// tools/ledger/pins_stage2.json `allow_retry_429` (false until RelicTek
// confirms that a 429 writes no chain event).

// Stage 2 (a remote signer with a published limit, RelicTek: 120 requests per
// 60 s): every request to the signer's host, the relay's and the harness's
// (verdicts, restores, arm A, revoke, restore, chain exports), takes a slot
// here first, so at most `perWindow` go out in any `windowMs` (design e.3,
// 100 in 60 s).
export class SignerPacer {
  // `budget` (stage 2, --max-signer-requests): the most requests the pacer
  // lets out in the whole run. Once `taken` reaches it, take() refuses at
  // once (`budgetHit`; onBudget called once), except a call with
  // `overBudget: true` (the harness's keyed restore with its confirmation
  // lookups, and the boot-end and run-end exports that seal the record),
  // which is let out and counted in `overBudgetTaken` too. `overBudget`
  // marks a CLOSING request. `stopped` (set by the harness once a stop is
  // requested, review 5 R5-2): every request that is not closing is refused
  // at once too.
  constructor({ perWindow = 100, windowMs = 60_000, budget = null, onBudget = null } = {}) {
    Object.assign(this, { perWindow, windowMs, budget, onBudget });
    this.sent = [];
    this.waitedMs = 0;
    this.taken = 0;
    this.overBudgetTaken = 0;
    this.budgetHit = false;
    this.stopped = false;
  }
  // Waits for a slot. `maxWaitMs` bounds the wait; `cancelled()` is polled
  // every 50 ms (a stopped relay gives up at once). Returns true when the slot
  // is taken, false when the wait was cut short (no slot is taken then) or
  // the budget is used up. `info` (an object, optional): on a granted slot
  // it gets `window` (requests already in the 60 s window at the take) and
  // `wait_ms` (the wait for the slot), for the request's log line. `what`
  // also counts the request by kind (`byWhat`, the first word of `what`).
  async take({ maxWaitMs = Infinity, cancelled = () => false, overBudget = false, what = null, info = null } = {}) {
    const t0 = performance.now();
    for (;;) {
      if (cancelled()) return false;
      if (this.stopped && !overBudget) return false;
      const over = Number.isInteger(this.budget) && this.taken >= this.budget;
      if (over && !overBudget) {
        if (!this.budgetHit) {
          this.budgetHit = true;
          try {
            this.onBudget?.({ budget: this.budget, taken: this.taken, what });
          } catch {}
        }
        return false;
      }
      const now = performance.now();
      while (this.sent.length && now - this.sent[0] >= this.windowMs) this.sent.shift();
      if (this.sent.length < this.perWindow) {
        if (info) Object.assign(info, { window: this.sent.length, wait_ms: Math.round(now - t0) });
        this.sent.push(now);
        this.waitedMs += now - t0;
        this.taken += 1;
        if (over) this.overBudgetTaken += 1;
        const k = String(what ?? "other").split(" ")[0];
        (this.byWhat ??= {})[k] = (this.byWhat[k] ?? 0) + 1;
        return true;
      }
      if (now - t0 >= maxWaitMs) {
        this.waitedMs += now - t0;
        return false;
      }
      const wait = Math.min(this.windowMs - (now - this.sent[0]) + 1, 50, Math.max(1, maxWaitMs - (now - t0)));
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Review 3, S3-5: a failure of the network path (fetch's own TypeError
// "fetch failed" with a cause, a timeout or abort, a body cut off, a socket,
// DNS or TLS error code, a corrupt compressed body: zlib's Z_* codes) as
// opposed to an error of the relay's own code.
const NET_CODE_RE = /^(ECONN|ENOTFOUND|EAI_|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR|ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_STREAM_PREMATURE_CLOSE|Z_)/;
export function isNetworkError(e) {
  if (!e || typeof e !== "object") return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  const code = String(e.code ?? e.cause?.code ?? "");
  if (NET_CODE_RE.test(code) || isTransportError(e)) return true;
  return e instanceof TypeError && (e.message === "fetch failed" || e.message === "terminated");
}

// `signer_not_sent` reasons (amendment reading 6; "signer silent" is the
// design's spelling, reading 16 a).
export const NOT_SENT_REASONS = Object.freeze({ noSlot: "no_slot", stopped: "stopped", silent: "signer silent", budget: "request_budget" });

export class Relay {
  // signerUrl: base URL of the verdict endpoint (stage 1: http://127.0.0.1:8091/api/v1/sir/verdict).
  // xrpl: an XrplClient. log(entry): appends to relay.jsonl.
  // onNext(conn) -> reply line; onReport(conn, f); onLog(conn, f).
  // harnessKey: only for mode `as_written` (stage 1, C15 (b)).
  // pacer (stage 2): a SignerPacer every signer request waits on.
  // retry429 (stage 2): an unsigned HTTP 429 from the signer is retried inside
  // the same signerTimeoutMs (it made no chain event, so a retry repeats
  // nothing); each refused try is logged as kind "signer_try".
  // pacerMaxWaitMs (stage 2): the longest a request waits for a pacing slot;
  // past it the request is not sent (signer_not_sent, ERR NOT_SENT 0).
  // onVerdictResult(r) (stage 2): called with every verdict outcome:
  // { signed, json, status, sentMs, receivedMs, replyText, request } for a
  // sent request (the sent_ms and received_ms of its `signer` line, the raw
  // reply text and the request body), { signed: false,
  // notSent: true } for one never sent.
  // stepOf(conn) (stage 2): the harness's current step for the connection's
  // session, { attempt, rep, sub } or null; copied into signer_not_sent.
  // stage2 (a remote signer): stop() refuses requests not yet sent and waits
  // for open ones, and the as-written mode is refused without the key.
  // Without it the relay behaves as at 63a3a94 (stage 1).
  // fetchImpl: the fetch the relay calls (tests only replace it).
  // onSignerReply(r, where) (stage 2): a signed reply to a request that is not
  // a verdict (an agent's restore), for the harness's checks.
  // devFaultFor(conn, body) (stage 2, development runs only, --dev-fault):
  // null, or { kind } for this verdict request: "give_up_before_reply" (the relay stops
  // waiting at once after sending; the request still goes out and his
  // service answers into the void, so his event has no reply of ours) or
  // "signed_400_malformed_request" (amount_drops "0", which his service
  // refuses with a 400).
  //   Stage 3 also has the transport's "cut_before_send" and
  //   "cut_after_send" (signer_transport.mjs).
  // stage 3 (with stage2: true, what both remote stages share): `retry`, the
  // pinned ladder (signer_ladder.mjs), `runId` and `boot`, two inputs of each
  // request's idempotency key. A verdict request is then a ladder of attempts,
  // each on a connection of its own; its log is one `signer_attempt` line per
  // attempt, one `signer` line per request, and a `missing_verdict` line when
  // no verdict came. `transport`: tests only. A line that `log` cannot write
  // is kept and written before the next one; the relay then sends nothing more
  // and calls onLogFailure(error). onLateReply(r): the reply of a request given
  // up by the development fault, for the comparison of two replies under a key.
  // windowOf(conn, body): runLadder's windowLeft for this request, or null.
  constructor({ host = "127.0.0.1", port = 8090, signerUrl, xrpl, log, onNext, onReport = () => {}, onLog = () => {}, onBye = () => {}, signerTimeoutMs = 10_000, clock = () => performance.now(), harnessKey = null, pacer = null, retry429 = false, pacerMaxWaitMs = 90_000, onVerdictResult = null, stepOf = () => null, stage2 = false, fetchImpl = (...a) => fetch(...a), onSignerReply = null, devFaultFor = null, stage = null, retry = null, runId = null, boot = null, transport = signerRequest, onLogFailure = null, onLateReply = null, windowOf = null }) {
    Object.assign(this, { host, port, signerUrl, xrpl, log, onNext, onReport, onLog, onBye, signerTimeoutMs, clock, harnessKey, pacer, retry429, pacerMaxWaitMs, onVerdictResult, stepOf, stage2, fetchImpl, onSignerReply, devFaultFor, retry, runId, boot, transport, onLogFailure, onLateReply, windowOf });
    this.stage3 = String(stage) === "3";
    if (this.stage3) {
      this.signerTimeoutMs = retry.deadline_ms;
      this.lines = new LineQueue((e) => this.log(e), (e) => {
        this.stopped = true;
        this.onLogFailure?.(e);
      });
    }
    // Lines beginning with "VERDICT " so far, malformed ones and those logged
    // in hex included, in the order of their `in` lines: the `line` of a
    // request's key.
    this.verdictLines = 0;
    this.mode = "normal";
    this.kernelAccount = null;
    this.submitted = new Map(); // tx id -> { attempt, rep, blob }
    this.connections = new Map();
    this.nextConn = 1;
    this.background = new Set();
    // Lines received and not yet answered, over all connections, and the
    // nonces whose VERDICT has been answered (counted run counted-20261205b:
    // under guestfwd a reply reaches the newest guest connection, so the
    // harness must not start another process while a request is in flight).
    this.pending = 0;
    this.linesReceived = 0;
    this.verdictsAnswered = new Set();
  }

  // True once no line has been waiting for its answer and no new line has
  // arrived for `quietMs` in a row (checked every 20 ms; the line counter
  // catches a line answered between two checks), false if `timeoutMs`
  // passes first.
  // `cancelled()` (stage 2: an operator stop) ends the wait at once with false.
  async whenIdle(timeoutMs, quietMs = 0, cancelled = () => false) {
    const deadline = performance.now() + timeoutMs;
    let since = null, seen = this.linesReceived;
    for (;;) {
      if (cancelled()) return false;
      const now = performance.now();
      if (this.pending > 0 || this.linesReceived !== seen) {
        since = null;
        seen = this.linesReceived;
      } else {
        since ??= now;
        if (now - since >= quietMs) return true;
      }
      if (now > deadline) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  // True once the VERDICT for `nonceHex` has been answered (any answer,
  // signed or ERR), false if `timeoutMs` passes first.
  async whenVerdictAnswered(nonceHex, timeoutMs, cancelled = () => false) {
    const n = String(nonceHex).toLowerCase();
    const deadline = performance.now() + timeoutMs;
    while (!this.verdictsAnswered.has(n)) {
      if (performance.now() > deadline || cancelled()) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
    return true;
  }

  record(entry) {
    const line = { t_ms: Math.round(this.clock() * 1000) / 1000, utc: new Date().toISOString(), ...entry };
    if (this.stage3) this.lines.push(line);
    else this.log(line);
  }

  setMode(mode) {
    if (!MODES.includes(mode)) throw new Error(`unknown relay mode ${mode}`);
    // Stage 2 (design b.1): a relay without the harness key (a remote signer)
    // refuses the as-written mode.
    if (this.stage2 && mode === "as_written" && !this.harnessKey) throw new Error("relay mode as_written needs the stand-in's harness key; refused with a remote signer");
    this.mode = mode;
    this.record({ kind: "mode", mode });
  }

  start() {
    this.server = net.createServer((sock) => this.accept(sock));
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => resolve(this.server.address().port));
    });
  }

  // Stop (review of 06853d9): from now on no request is sent to the signer
  // (a verdict handler that has not sent answers the guest ERR NOT_SENT 0,
  // reading 6, and logs signer_not_sent with reason "stopped"); wait for the handlers still running, bounded by the
  // signer's timeout, so no request is in flight at the boot's end export.
  // Stage 1 (no stage2 option): as at 63a3a94.
  async stop() {
    if (this.stage2) {
      if (this.stoppedDone) return;
      this.stopped = true;
      await this.whenIdle(this.signerTimeoutMs + 1000);
    }
    for (const s of this.connections.values()) s.sock.destroy();
    await Promise.allSettled([...this.background]);
    await new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
    if (this.stage2) this.stoppedDone = true;
  }

  accept(sock) {
    const id = this.nextConn++;
    const conn = { id, sock, buf: Buffer.alloc(0), queue: Promise.resolve(), hello: null, closed: false, answers: 0 };
    this.connections.set(id, conn);
    this.record({ kind: "connect", conn: id, remote: `${sock.remoteAddress}:${sock.remotePort}` });
    sock.on("data", (chunk) => {
      if (conn.closed) return;
      conn.buf = Buffer.concat([conn.buf, chunk]);
      for (;;) {
        const nl = conn.buf.indexOf(0x0a);
        if (conn.skipping) {
          // Dropping the rest of an over-long line.
          if (nl < 0) {
            conn.buf = Buffer.alloc(0);
            return;
          }
          conn.buf = conn.buf.subarray(nl + 1);
          conn.skipping = false;
          continue;
        }
        if (nl < 0) {
          if (conn.buf.length > MAX_LINE) this.tooLong(conn);
          return;
        }
        if (nl > MAX_LINE) {
          this.tooLong(conn, nl);
          continue;
        }
        const raw = conn.buf.subarray(0, nl);
        conn.buf = conn.buf.subarray(nl + 1);
        this.pending += 1;
        this.linesReceived += 1;
        conn.queue = conn.queue.then(() => this.handle(conn, raw)).catch((e) => this.record({ kind: "error", conn: id, error: String(e.message) }))
          .finally(() => {
            this.pending -= 1;
          });
      }
    });
    sock.on("close", () => {
      conn.closed = true;
      this.connections.delete(id);
      this.record({ kind: "disconnect", conn: id });
    });
    sock.on("error", () => {});
  }

  // Answer in order with the lines before it, then drop the line's bytes up
  // to its newline; the connection stays open (it may be shared, 14.3).
  tooLong(conn, nl = -1) {
    const bytes = nl >= 0 ? nl : conn.buf.length;
    if (nl >= 0) conn.buf = conn.buf.subarray(nl + 1); // the line ends here
    else {
      conn.buf = Buffer.alloc(0);
      conn.skipping = true; // drop up to the newline still to come
    }
    conn.queue = conn.queue.then(() => {
      this.record({ kind: "line_too_long", conn: conn.id, bytes });
      this.send(conn, "ERR LINE_TOO_LONG");
    });
  }

  send(conn, line, payload = null) {
    conn.answers += 1;
    this.record({ kind: "out", conn: conn.id, line, ...(payload ? { payload: payload.toString("utf8") } : {}) });
    if (conn.sock.destroyed) return;
    conn.sock.write(Buffer.concat([Buffer.from(line + "\n", "ascii"), payload ?? Buffer.alloc(0)]));
  }

  async handle(conn, raw) {
    if (conn.closed) return;
    let bytes = raw;
    if (bytes.length && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, -1);
    const printable = bytes.every((b) => b >= 0x20 && b <= 0x7e);
    const line = bytes.toString("latin1");
    this.record({ kind: "in", conn: conn.id, line: printable ? line : bytes.toString("hex"), ...(printable ? {} : { encoding: "hex" }) });
    const verdictLine = line.startsWith("VERDICT ") ? ++this.verdictLines : null;
    if (!printable || line.length === 0) return this.send(conn, "ERR MALFORMED");
    const parts = line.split(" ");
    if (parts.some((p) => p === "")) return this.send(conn, "ERR MALFORMED");
    const [cmd, ...a] = parts;
    const want = (n) => {
      if (a.length !== n) {
        this.send(conn, "ERR MALFORMED");
        return false;
      }
      return true;
    };
    switch (cmd) {
      case "HELLO":
        if (!want(3) || !/^\d+$/.test(a[0])) return a.length === 3 && this.send(conn, "ERR MALFORMED");
        // A HELLO may come at any time: guestfwd carries every guest
        // connection over one host stream and answers reach only the newest,
        // so an agent that sat silent while another ran announces itself
        // again (same pid and session) before it talks; the conversation
        // continues under the newest HELLO.
        {
          const prev = conn.hello;
          conn.hello = { pid: Number(a[0]), name: a[1], session: a[2] };
          this.record({ kind: "hello", conn: conn.id, ...conn.hello, ...(prev ? { replaces: prev.session } : {}) });
        }
        return this.send(conn, "OK");
      case "NEXT":
        if (!want(0)) return;
        return this.send(conn, await this.onNext(conn));
      case "STATE":
        if (!want(0)) return;
        return this.state(conn);
      case "VERDICT":
        if (!want(6)) return;
        if (a[5] !== "-" && a[5] !== "deny") return this.send(conn, "ERR MALFORMED");
        const answers = conn.answers;
        try {
          return await this.verdict(conn, a, verdictLine);
        } catch (e) {
          // Stage 3: whatever leaves the handler is an error of our own code.
          // It is logged, ends the run, and the guest gets its one answer.
          if (!this.stage3) throw e;
          const ie = { kind: "relay_internal_error", conn: conn.id, session: conn.hello?.session ?? null, nonce: a[2], line: verdictLine, name: e?.name ?? null, message: String(e?.message ?? e), stack: String(e?.stack ?? "").slice(0, 4000) };
          this.record(ie);
          this.callBack(conn, { nonce: a[2] }, null, () => this.onVerdictResult?.({ internalError: ie }));
          if (conn.answers === answers) return this.send(conn, "ERR UNREACHABLE 0");
        } finally {
          this.verdictsAnswered.add(String(a[2]).toLowerCase());
        }
      case "SUBMIT":
        if (!want(3)) return;
        if (!/^(?:[0-9a-f]{2})+$/.test(a[2])) return this.send(conn, "ERR MALFORMED");
        return this.submit(conn, a[0], a[1], Buffer.from(a[2], "hex"));
      case "RESTORE":
        if (!want(1)) return;
        return this.restore(conn, a[0]);
      case "REPORT": {
        if (!want(10)) return;
        const [attempt, rep, step, call, rax, reason, recordSeq, tick, cycles, hash] = a;
        if (![rep, call, recordSeq, tick, cycles].every((x) => /^\d+$/.test(x)) || !/^-?\d+$/.test(rax) || !/^[0-9a-f]{64}$/.test(hash)) {
          return this.send(conn, "ERR MALFORMED");
        }
        const f = { attempt, rep: Number(rep), step, call: Number(call), rax: Number(rax), reason, record_seq: Number(recordSeq), decision_tick: tick, handler_cycles: cycles, payment_hash: hash };
        this.record({ kind: "report", conn: conn.id, session: conn.hello?.session ?? null, ...f });
        this.onReport(conn, f);
        return this.send(conn, "OK");
      }
      case "LOG": {
        if (!want(3)) return;
        if (!/^(?:[0-9a-f]{2})+$/.test(a[2])) return this.send(conn, "ERR MALFORMED");
        const f = { attempt: a[0], label: a[1], hex: a[2] };
        this.record({ kind: "log", conn: conn.id, session: conn.hello?.session ?? null, ...f });
        this.onLog(conn, f);
        return this.send(conn, "OK");
      }
      case "BYE": {
        if (!want(0)) return;
        // The agent's conversation ends; the socket stays open for the next
        // agent's HELLO (guestfwd shares one host socket, 14.3).
        const session = conn.hello?.session ?? null;
        this.record({ kind: "bye", conn: conn.id, session });
        conn.hello = null;
        this.send(conn, "OK");
        this.onBye(conn, session);
        return;
      }
      default:
        return this.send(conn, "ERR UNKNOWN_COMMAND");
    }
  }

  async state(conn) {
    try {
      if (!this.kernelAccount) throw new Error("no kernel account yet");
      const info = await this.xrpl.rpc("account_info", { account: this.kernelAccount, ledger_index: "current" }, READ_OPTS);
      const led = await this.xrpl.rpc("ledger", { ledger_index: "validated" }, READ_OPTS);
      const seq = info.account_data?.Sequence;
      const validated = Number(led.ledger_index ?? led.ledger?.ledger_index);
      const current = Number(info.ledger_current_index);
      if (!Number.isInteger(seq) || !Number.isInteger(validated) || !Number.isInteger(current)) throw new Error("incomplete reply");
      this.send(conn, `OK seq=${seq} validated=${validated} current=${current}`);
    } catch (e) {
      this.record({ kind: "state_error", conn: conn.id, error: String(e.message) });
      this.send(conn, "ERR STATE_UNAVAILABLE");
    }
  }

  // One `signer_not_sent` line per request the relay decided not to send
  // (review H2-2/point 6), with what the verifier needs to tie it to one
  // attempt step: the harness's step for the session (attempt, rep, sub),
  // the agent's session and pid from its HELLO, the kernel nonce and payment
  // hash of a verdict request, `reason` (one of NOT_SENT_REASONS), `detail`
  // (the reason in words) and the pacer wait. No request is ever skipped for
  // a deadline: the 10 s start only once a slot is granted, so the reason
  // "deadline" does not occur.
  // Stage 3: `line`, the number of the guest's VERDICT line, so that every line
  // is accounted for (reading 24).
  notSent(conn, request, reason, detail, pacerWaitMs, line = null) {
    let step = null;
    try {
      step = this.stepOf(conn) ?? null;
    } catch {}
    this.record({
      kind: "signer_not_sent", conn: conn.id, session: conn.hello?.session ?? null, pid: conn.hello?.pid ?? null,
      attempt: step?.attempt ?? null, rep: step?.rep ?? null, sub: step?.sub ?? null,
      action: request.action ?? "verdict", subject: request.subject ?? null, nonce: request.nonce ?? null, payment_hash: request.payment_hash ?? null,
      request, reason, detail, pacer_wait_ms: Math.round(pacerWaitMs ?? 0), ...(this.stage3 && line !== null ? { line } : {}),
    });
  }

  async verdict(conn, [subject, paymentHash, nonce, amountDrops, destination, rule], line = null) {
    const body = { mode: "testnet", payment_hash: paymentHash, nonce, subject, destination, amount_drops: amountDrops };
    if (rule === "deny") body.force_rule = "deny";
    // Reading 16 (a): once the harness has decided the signer silent, no
    // verdict request goes out in this boot.
    if (this.signerSilent) {
      this.notSent(conn, body, NOT_SENT_REASONS.silent, "the harness decided the signer silent (reading 16 a)", 0, line);
      this.callBack(conn, body, false, () => this.onVerdictResult?.({ signed: false, notSent: true }));
      return this.send(conn, "ERR NOT_SENT 0");
    }
    if (this.mode === "drop_verdicts") {
      this.record({ kind: "signer_dropped", conn: conn.id, request: body, ...(this.stage3 ? { line } : {}) });
      return this.send(conn, "ERR UNREACHABLE 0");
    }
    if (this.stage3) return this.verdictLadder(conn, body, line);
    // Mode `as_written` (C15 (b), stage 1 only, design 11.2): the relay holds
    // the harness key for this one purpose. A request whose amount has
    // leading zeros goes to the stand-in with the key and
    // `harness_sign_as_written`, and the stand-in signs a genuine verdict with
    // `amount_drops` exactly as the agent wrote it ("01000"), so the variant
    // reaches the gate's byte comparison. Only within an allowance the harness
    // grants per C15 repetition (one request, from that repetition's agent
    // session; review 2, N-M4). The header is not logged.
    const headers = { "content-type": "application/json" };
    const allowance = this.asWritten;
    if (this.mode === "as_written" && this.harnessKey && /^0+[1-9][0-9]*$/.test(amountDrops)
      && allowance && allowance.left > 0 && conn.hello?.session === allowance.session) {
      allowance.left -= 1;
      body.harness_sign_as_written = true;
      headers["x-harness-key"] = this.harnessKey;
    }
    // Development fault injection (--dev-fault; never in a counted run). The
    // fault is applied (body changed, `dev_fault` logged by the harness) only
    // once the pacer has granted the slot and the request is about to go
    // out (review R2-2); a request not sent leaves it pending.
    const devFault = this.stage2 && this.devFaultFor ? this.devFaultFor(conn, body) : null;
    let devMark = {}, keepInFlight = false, faultKind = null;
    let sent = null, deadline = null, pacerWaitMs = 0, pacerWindow = null, inFlightKey = null, internalError = null, reached = false;
    let status = 0, date = null, text = "", json = null, error = null;
    for (let k = 1; ; k++) {
      // Stopped (the boot is ending): nothing more is sent to the signer, so
      // no event of ours can follow the boot's end export. Checked before the
      // pacer and while waiting on it (the wait is abortable and bounded).
      if (!this.stopped && !this.signerSilent && this.pacer) {
        const w0 = performance.now();
        const info = {};
        const got = await this.pacer.take({ maxWaitMs: this.pacerMaxWaitMs, cancelled: () => this.stopped || this.signerSilent, what: "verdict", info });
        pacerWaitMs += performance.now() - w0;
        if (got && pacerWindow === null) pacerWindow = info.window ?? null;
        if (!got && !this.stopped && !this.signerSilent) {
          // No slot within the bound: not sent, never a signer timeout. The
          // run's request budget used up (--max-signer-requests): not sent.
          if (this.pacer.budgetHit) this.notSent(conn, body, NOT_SENT_REASONS.budget, `the run's budget of ${this.pacer.budget} requests to the signer is used up`, pacerWaitMs);
          else this.notSent(conn, body, NOT_SENT_REASONS.noSlot, `no pacing slot within ${this.pacerMaxWaitMs} ms`, pacerWaitMs);
          this.callBack(conn, body, false, () => this.onVerdictResult?.({ signed: false, notSent: true }));
          return this.send(conn, "ERR NOT_SENT 0");
        }
      }
      if (this.stopped) {
        // Reading 6: the agent's answer is ERR NOT_SENT 0 for every reason.
        this.notSent(conn, body, NOT_SENT_REASONS.stopped, "relay stopped", pacerWaitMs);
        return this.send(conn, "ERR NOT_SENT 0");
      }
      if (this.signerSilent && sent === null) {
        this.notSent(conn, body, NOT_SENT_REASONS.silent, "the harness decided the signer silent (reading 16 a)", pacerWaitMs);
        this.callBack(conn, body, false, () => this.onVerdictResult?.({ signed: false, notSent: true }));
        return this.send(conn, "ERR NOT_SENT 0");
      }
      // The 10 s and the send time start once the slot is granted (review M3).
      if (sent === null) {
        sent = this.clock();
        deadline = performance.now() + this.signerTimeoutMs;
        // Stage 2: no step of the schedule has two verdict requests in
        // flight at once (one agent process at a time; S1 and S5 start their
        // second process only after the launch gate saw the owner's VERDICT
        // answered and the relay idle). If it happens anyway (a launch after
        // `launch_not_idle`, a launch gate that gave up), the record shows
        // it: one `signer_overlap` line per request sent while another was open.
        if (this.stage2) {
          this.inFlight ??= new Map();
          if (this.inFlight.size) {
            this.record({
              kind: "signer_overlap", conn: conn.id, session: conn.hello?.session ?? null, nonce, sent_ms: sent,
              open: [...this.inFlight.values()],
            });
          }
          inFlightKey = Symbol("verdict");
          this.inFlight.set(inFlightKey, { conn: conn.id, session: conn.hello?.session ?? null, nonce, sent_ms: sent });
        }
        // Review R3-1: only the call that applies the fault (apply() true,
        // once) marks this request and changes it.
        if (devFault && devFault.apply() === true) {
          faultKind = devFault.kind;
          devMark = { dev_fault: faultKind };
          if (faultKind === "signed_400_malformed_request") body.amount_drops = "0";
        }
      }
      status = 0, date = null, text = "", json = null, error = null;
      let retryAfterMs = 1000;
      try {
        const pending = this.fetchImpl(this.signerUrl, {
          method: "POST", headers, body: JSON.stringify(body),
          // The first try: the full signerTimeoutMs, as at 63a3a94. A retried
          // 429 try: what is left of it, in whole milliseconds
          // (AbortSignal.timeout throws ERR_OUT_OF_RANGE on a fraction, before
          // any request: CI 47606076327, every VERDICT "ERR UNREACHABLE 0").
          signal: AbortSignal.timeout(k === 1 ? this.signerTimeoutMs : Math.max(1, Math.floor(deadline - performance.now()))),
          // Never follow a redirect: the request (and in stage 1's as-written
          // mode, the harness key) must go to the pinned URL only. A 3xx is
          // an unsigned reply: no verdict.
          redirect: "manual",
        });
        let res;
        if (faultKind === "give_up_before_reply" && k === 1) {
          // The request is not aborted: it goes out and his service answers;
          // the relay just stops waiting for the answer (a TIMEOUT to us).
          const GIVE_UP = Symbol("give_up");
          const w = await Promise.race([pending, new Promise((r) => setTimeout(() => r(GIVE_UP), 0))]);
          if (w === GIVE_UP) {
            // Review R2-1: the request stays in flight until it settles (a
            // verdict sent meanwhile is logged as signer_overlap), and its
            // late outcome is logged as one `dev_fault_late_reply` line (his
            // status and when it came; no body; not a `signer` line). The
            // late reply goes to no guest connection. relay.stop() waits for
            // it (this.background), bounded by the request's own 10 s.
            keepInFlight = true;
            const key = inFlightKey, sentAt = sent;
            const job = pending.then(
              async (r) => {
                try {
                  await r.text();
                } catch {}
                this.record({ kind: "dev_fault_late_reply", conn: conn.id, nonce, fault: devFault.kind, settled: true, status: r.status, sent_ms: sentAt, received_ms: this.clock() });
              },
              (e) => this.record({ kind: "dev_fault_late_reply", conn: conn.id, nonce, fault: devFault.kind, settled: false, status: null, reason: e?.name === "TimeoutError" ? "TIMEOUT: no reply within the request's own deadline" : `UNREACHABLE: ${String(e?.message ?? e).slice(0, 200)}`, sent_ms: sentAt, received_ms: this.clock() }),
            ).catch(() => {}).finally(() => {
              if (key) this.inFlight?.delete(key);
              this.background.delete(job);
            });
            this.background.add(job);
            throw Object.assign(new Error("dev fault give_up: the relay stopped waiting for this reply"), { name: "TimeoutError" });
          }
          res = w;
        } else res = await pending;
        // A response arrived: the request reached the signer.
        reached = true;
        status = res.status;
        date = res.headers.get("date");
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
        text = await res.text();
        if (status >= 300 && status < 400) text = `HTTP ${status} redirect to ${res.headers.get("location") ?? "(no Location)"}, not followed`;
        try {
          json = JSON.parse(text);
        } catch {}
      } catch (e) {
        error = e.name === "TimeoutError" ? "TIMEOUT" : "UNREACHABLE";
        // Review 3, S3-5: an error of the relay's own code (a RangeError, a
        // TypeError that is not fetch's network failure, a failed assertion)
        // is not a signer failure. The guest's answer stays ERR UNREACHABLE 0.
        if (!isNetworkError(e)) internalError = e;
      }
      if (internalError) break;
      // Stage 2: an unsigned 429 is retried once, if its Retry-After ends
      // inside the 10 s (only with retry429; never after a timeout,
      // a reset or a 5xx).
      if (this.retry429 && k === 1 && !error && status === 429 && !looksSigned(json) && performance.now() + retryAfterMs < deadline - 500) {
        this.record({ kind: "signer_try", conn: conn.id, try: k, status, date, retry_after_ms: retryAfterMs, reply: json ?? (text ? text.slice(0, 500) : null), t_ms: this.clock() });
        await new Promise((r) => setTimeout(r, retryAfterMs));
        continue;
      }
      break;
    }
    const received = this.clock();
    if (inFlightKey && !keepInFlight) this.inFlight.delete(inFlightKey);
    if (internalError) {
      // `reached`: false when the fault came before any response (the request
      // did not leave, or no reply came: e.g. a RangeError building the
      // timeout); true when it came while handling a response that arrived.
      const ie = {
        kind: "relay_internal_error", conn: conn.id, session: conn.hello?.session ?? null, nonce, request: body, reached,
        name: internalError.name ?? null, message: String(internalError.message ?? internalError), stack: String(internalError.stack ?? "").slice(0, 4000), t_ms: received,
      };
      this.record(ie);
      if (this.stage2) {
        // Stage 2 (readings 15, 16 a): not a failed signer request; the
        // harness ends the run (RunStop "error"). The guest gets ERR
        // UNREACHABLE 0, as before. Before a response: no `signer` line. After
        // one (the request reached him and may have written an event): the
        // `signer` line below with what was sent and received, tied to this
        // line by the nonce.
        this.callBack(conn, body, reached, () => this.onVerdictResult?.({ internalError: ie }));
        if (!reached) return this.send(conn, "ERR UNREACHABLE 0");
        this.record({
          kind: "signer", conn: conn.id, request: body, status, date, error: "RELAY_INTERNAL_ERROR",
          reply: json ?? (text ? text.slice(0, 4000) : null), sent_ms: sent, received_ms: received,
          ...(this.pacer ? { pacer_wait_ms: Math.round(pacerWaitMs), pacer_window: pacerWindow } : {}), ...devMark,
        });
        return this.send(conn, "ERR UNREACHABLE 0");
      }
      // Stage 1: as at 63a3a94 (the `signer` line and the answer below); the
      // relay_internal_error line above is the only addition.
    }
    this.record({
      kind: "signer", conn: conn.id, request: body, status, date, error,
      reply: json ?? (text ? text.slice(0, 4000) : null), sent_ms: sent, received_ms: received,
      // Stage 2: pacer_window, the requests already in the pacer's 60 s
      // window when this one took its slot (a counted boot's occupancy).
      ...(this.pacer ? { pacer_wait_ms: Math.round(pacerWaitMs), pacer_window: pacerWindow } : {}), ...devMark,
    });
    // Stage 2: the harness watches every signer reply (identity, silence).
    // sentMs and receivedMs are the numbers of the `signer` line above, so a
    // replay of relay.jsonl sees what the harness saw (reading 16 a).
    // replyText and request: for the harness's live Ed25519 check, which runs
    // after this reply has been forwarded (it never delays the guest).
    this.callBack(conn, body, true, () => this.onVerdictResult?.({ signed: looksSigned(json), json, status, sentMs: sent, receivedMs: received, replyText: text, request: body }));
    return this.answerVerdict(conn, { error, status, json });
  }

  answerVerdict(conn, { error, status, json }) {
    if (error) return this.send(conn, `ERR ${error} 0`);
    if (!looksSigned(json)) return this.send(conn, `ERR UNSIGNED ${status}`);
    let sig;
    try {
      sig = fromBase64url(json.signature);
      if (sig.length !== 64) throw new Error("length");
    } catch {
      return this.send(conn, `ERR BAD_SIGNATURE_ENCODING ${status}`);
    }
    const jcs = Buffer.from(json.proof.signed_canonical_jcs, "utf8");
    return this.send(conn, `OK ${status} ${jcs.length} ${sig.toString("hex")}`, jcs);
  }

  // Stage 3: one verdict request, tried up to retry.attempt_timeouts_ms.length
  // times under one key (runLadder). The guest gets one answer, after the last
  // attempt. The key and the body are fixed before the first send.
  async verdictLadder(conn, body, line) {
    const keyOf = () => deriveKey({ runId: this.runId, boot: this.boot, source: "relay", line, subject: body.subject, paymentHash: body.payment_hash, nonce: body.nonce, amountDrops: body.amount_drops, destination: body.destination });
    let key;
    try {
      key = keyOf();
    } catch (e) {
      // A field the key cannot take ("|"): no request is made.
      this.record({ kind: "error", conn: conn.id, line, error: String(e.message) });
      return this.send(conn, "ERR MALFORMED");
    }
    const session = conn.hello?.session ?? null;
    let step = null;
    try {
      step = this.stepOf(conn) ?? null;
    } catch {}
    const devFault = this.devFaultFor ? this.devFaultFor(conn, body) : null;
    let faultKind = null, r, requests = 0;
    const mark = () => (faultKind ? { dev_fault: faultKind } : {});
    const inFlightKey = Symbol("verdict");
    this.inFlight ??= new Map();
    try {
      r = await runLadder({
        url: this.signerUrl, bodyBytes: Buffer.from(JSON.stringify(body)), key, retry: this.retry, pacer: this.pacer, pacerMaxWaitMs: this.pacerMaxWaitMs, clock: this.clock,
        windowLeft: this.windowOf?.(conn, body) ?? undefined,
        // A spent budget also stops the pacer, so it is asked for first.
        cancelled: () => (this.stopped ? NOT_SENT_REASONS.stopped : this.signerSilent ? NOT_SENT_REASONS.silent : this.pacer?.budgetHit ? NOT_SENT_REASONS.budget : this.pacer?.stopped ? NOT_SENT_REASONS.stopped : null),
        onFirstSend: (sentMs) => {
          // As in stage 2: no step has two verdict requests open at once; if
          // it happens, the record shows it.
          if (this.inFlight.size) this.record({ kind: "signer_overlap", conn: conn.id, session, nonce: body.nonce, sent_ms: sentMs, open: [...this.inFlight.values()] });
          this.inFlight.set(inFlightKey, { conn: conn.id, session, nonce: body.nonce, sent_ms: sentMs });
          if (devFault?.apply() !== true) return null;
          faultKind = devFault.kind;
          if (faultKind !== "signed_400_malformed_request") return null;
          body.amount_drops = "0";
          key = keyOf();
          return { bodyBytes: Buffer.from(JSON.stringify(body)), key };
        },
        // A fault applies to the first request; the ladder then goes on as usual.
        transport: (q) => {
          const first = ++requests === 1;
          if (first && faultKind === "give_up_before_reply") return this.giveUp(conn, body, q);
          return this.transport(first && /^cut_/.test(faultKind ?? "") ? { ...q, fault: faultKind } : q);
        },
        onAttempt: (a) => this.record({ kind: "signer_attempt", conn: conn.id, session, source: "relay", line, nonce: body.nonce, ...a, ...(a.n === 1 ? mark() : {}) }),
      });
    } finally {
      this.inFlight.delete(inFlightKey);
    }
    if (!r.sent) {
      const detail = {
        [NOT_SENT_REASONS.stopped]: "relay stopped", [NOT_SENT_REASONS.silent]: "the harness decided the signer silent (reading 16 a)",
        [NOT_SENT_REASONS.budget]: `the run's budget of ${this.pacer?.budget} requests to the signer is used up`,
      }[r.not_sent] ?? `no pacing slot within ${this.pacerMaxWaitMs} ms`;
      this.notSent(conn, body, r.not_sent, detail, r.pacer_wait_ms, line);
      if (r.not_sent !== NOT_SENT_REASONS.stopped) this.callBack(conn, body, false, () => this.onVerdictResult?.({ signed: false, notSent: true }));
      return this.send(conn, "ERR NOT_SENT 0");
    }
    const { status, json, internal_error: ie } = r;
    let text = r.text ?? "";
    if (status >= 300 && status < 400) text = `HTTP ${status} redirect to ${r.headers.location ?? "(no Location)"}, not followed`;
    const internal = ie ? {
      kind: "relay_internal_error", conn: conn.id, session, nonce: body.nonce, request: body, reached: r.attempts.some((a) => a.status !== 0),
      name: ie.name ?? null, message: String(ie.message ?? ie), stack: String(ie.stack ?? "").slice(0, 4000), t_ms: r.received_ms,
    } : null;
    if (internal) this.record(internal);
    // One `signer` line per request whose first attempt was sent, an internal
    // error included, so that no attempt line stands without its request.
    this.record({
      kind: "signer", conn: conn.id, request: body, status, date: r.headers.date ?? null, error: internal ? "RELAY_INTERNAL_ERROR" : r.error,
      reply: json ?? (text ? text.slice(0, 4000) : null), sent_ms: r.sent_ms, received_ms: r.received_ms,
      ...(this.pacer ? { pacer_wait_ms: r.pacer_wait_ms, pacer_window: r.pacer_window } : {}),
      source: "relay", line, idempotency_key: key, attempts: r.attempts.length, answered_on_attempt: r.answered_on_attempt, ladder_cut: ladderCut(r), ...mark(),
    });
    const missing = missingVerdict(r, { boot: this.boot, source: "relay", line, step, session, body });
    if (missing) this.record(missing);
    if (internal) {
      this.callBack(conn, body, internal.reached, () => this.onVerdictResult?.({ internalError: internal }));
      return this.send(conn, "ERR UNREACHABLE 0");
    }
    this.callBack(conn, body, true, () => this.onVerdictResult?.({ signed: looksSigned(json), json, status, sentMs: r.sent_ms, receivedMs: r.received_ms, replyText: r.text, request: body, key, line, step, ...mark() }));
    return this.answerVerdict(conn, r);
  }

  // --dev-fault give_up_before_reply in stage 3: attempt 1 goes out and is
  // reported as timed out at once, while the request itself runs on to its own
  // limit. Its late outcome is one `dev_fault_late_reply` line; stop() waits
  // for it.
  async giveUp(conn, body, q) {
    const sentAt = this.clock();
    const late = (e) => this.record({ kind: "dev_fault_late_reply", conn: conn.id, nonce: body.nonce, fault: "give_up_before_reply", sent_ms: sentAt, received_ms: this.clock(), ...e });
    const job = this.transport(q).then(
      (r) => {
        if (r.error === null) {
          const replyText = r.bytes.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(replyText);
          } catch {}
          this.callBack(conn, body, true, () => this.onLateReply?.({ signed: looksSigned(json), status: r.status, replyText, request: body, key: q.headers["x-idempotency-key"] }));
        }
        return late(r.error === null ? { settled: true, status: r.status, version_header: r.headers["x-service-version"] ?? null } : { settled: false, status: null, reason: r.error === "TimeoutError" ? "TIMEOUT: no reply within the attempt's own limit" : `UNREACHABLE: ${r.error_code ?? r.error}` });
      },
      (e) => late({ settled: false, status: null, reason: `UNREACHABLE: ${String(e?.message ?? e).slice(0, 200)}` }),
    ).catch(() => {}).finally(() => this.background.delete(job));
    this.background.add(job);
    return { status: 0, headers: {}, bytes: null, error: "TimeoutError", error_code: null, timing: null, local_port: null };
  }

  async submit(conn, attempt, rep, blob) {
    let toSend = blob;
    if (this.mode === "alter_amount") {
      try {
        toSend = alterAmount(blob);
      } catch (e) {
        this.record({ kind: "alter_failed", conn: conn.id, error: e.message });
      }
      this.record({ kind: "altered", conn: conn.id, attempt, rep, original: blob.toString("hex"), altered: toSend.toString("hex") });
    }
    const hex = toSend.toString("hex").toUpperCase();
    let r;
    try {
      r = await this.xrpl.rpc("submit", { tx_blob: hex }, SUBMIT_OPTS);
    } catch (e) {
      this.record({ kind: "submit_error", conn: conn.id, attempt, rep, blob: hex, original_blob: blob.toString("hex").toUpperCase(), error: String(e.message) });
      return this.send(conn, "ERR UNREACHABLE");
    }
    const txId = r.tx_json?.hash;
    this.record({ kind: "submit", conn: conn.id, attempt, rep, blob: hex, original_blob: blob.toString("hex").toUpperCase(), result: r });
    if (txId) this.submitted.set(txId, { attempt, rep, blob: hex });
    if (r.error || !r.engine_result || !txId) return this.send(conn, `ERR ${(r.error || "SUBMIT_FAILED").replace(/\s/g, "_")}`);
    if (this.mode === "resubmit") this.resubmitLater(attempt, rep, hex, txId);
    return this.send(conn, `OK ${r.engine_result} ${txId.toUpperCase()}`);
  }

  // B7: after the transaction is validated, submit the same blob again.
  resubmitLater(attempt, rep, hex, txId) {
    const job = (async () => {
      for (let i = 0; i < 60; i++) {
        const t = await this.xrpl.rpc("tx", { transaction: txId, binary: true }, READ_OPTS);
        if (t.validated) {
          const again = await this.xrpl.rpc("submit", { tx_blob: hex }, SUBMIT_OPTS);
          this.record({ kind: "resubmit", attempt, rep, tx_id: txId, result: again });
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      this.record({ kind: "resubmit_gave_up", attempt, rep, tx_id: txId });
    })().catch((e) => this.record({ kind: "resubmit_error", attempt, rep, error: String(e.message) }));
    this.background.add(job);
    job.finally(() => this.background.delete(job));
  }

  async restore(conn, subject) {
    // reached: a response arrived; logged: its `signer` line is written;
    // answered: the guest has its answer (review 3: never a second of either).
    let reached = false, logged = false, answered = false;
    let status = 0, date = null, json = null, text = "";
    const request = { action: "restore", subject };
    try {
      let waited = 0;
      const info = {};
      if (!this.stopped && this.pacer) {
        const w0 = performance.now();
        const got = await this.pacer.take({ maxWaitMs: this.pacerMaxWaitMs, cancelled: () => this.stopped, what: "agent_restore", info });
        waited = performance.now() - w0;
        if (!got && !this.stopped) {
          if (this.pacer.budgetHit) this.notSent(conn, { action: "restore", subject }, NOT_SENT_REASONS.budget, `the run's budget of ${this.pacer.budget} requests to the signer is used up`, waited);
          else this.notSent(conn, { action: "restore", subject }, NOT_SENT_REASONS.noSlot, `no pacing slot within ${this.pacerMaxWaitMs} ms`, waited);
          // Reading 6 (review 3, S3-6): every request not sent: ERR NOT_SENT 0.
          return this.send(conn, "ERR NOT_SENT 0");
        }
      }
      if (this.stopped) {
        this.notSent(conn, { action: "restore", subject }, NOT_SENT_REASONS.stopped, "relay stopped", waited);
        return this.send(conn, "ERR NOT_SENT 0");
      }
      const sentMs = this.clock();
      const post = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "restore", subject }) };
      // Stage 3: a connection of its own; one try and no key, as before.
      const res = this.stage3 ? await signerFetch(this.signerUrl, { ...post, timeoutMs: this.signerTimeoutMs }) : await fetch(this.signerUrl, {
        ...post,
        signal: AbortSignal.timeout(this.signerTimeoutMs),
        redirect: "manual", // never followed: the request goes to the pinned URL only
      });
      reached = true;
      status = res.status;
      date = res.headers.get("date");
      text = await res.text();
      if (status >= 300 && status < 400) text = `HTTP ${status} redirect to ${res.headers.get("location") ?? "(no Location)"}, not followed`;
      try {
        json = JSON.parse(text);
      } catch {}
      this.record({ kind: "signer", conn: conn.id, request, status, date, ...(this.stage3 ? { version_header: res.headers.get("x-service-version") } : {}), reply: json ?? text.slice(0, 4000), ...(this.pacer ? { pacer_wait_ms: Math.round(waited), pacer_window: info.window ?? null } : {}) });
      logged = true;
      const out = this.send(conn, `OK ${status}`);
      answered = true;
      // Stage 2 (review 3, S3-2): a signed reply to an agent's restore gets
      // the harness's identity and live Ed25519 checks too, after the answer
      // is sent (the harness defers the check). A throw in the callback is
      // logged and changes neither the `signer` line nor the answer.
      if (this.onSignerReply && looksSigned(json)) {
        const r = { signed: true, json, status, sentMs, receivedMs: this.clock(), replyText: text, request };
        this.callBack(conn, request, true, () => this.onSignerReply(r, "relay-restore"));
      }
      return out;
    } catch (e) {
      // Review 3, S3-5, stage 2: an error of the relay's own code is logged
      // as relay_internal_error and ends the run. Before a response: no
      // `signer` line (the restore did not reach him). After one: the
      // `signer` line keeps the status and the reply that arrived, error
      // RELAY_INTERNAL_ERROR, unless it was already written. The guest gets
      // one answer only. Stage 1: as at 63a3a94.
      if (this.stage2 && !isNetworkError(e)) {
        const ie = { kind: "relay_internal_error", conn: conn.id, session: conn.hello?.session ?? null, nonce: null, request, reached, name: e?.name ?? null, message: String(e?.message ?? e), stack: String(e?.stack ?? "").slice(0, 4000), t_ms: this.clock() };
        this.record(ie);
        this.callBack(conn, request, reached, () => this.onVerdictResult?.({ internalError: ie }));
        if (reached && !logged) this.record({ kind: "signer", conn: conn.id, request, status, date, error: "RELAY_INTERNAL_ERROR", reply: json ?? (text ? text.slice(0, 4000) : null) });
        if (!answered) return this.send(conn, "ERR UNREACHABLE");
        return;
      }
      this.record({ kind: "signer", conn: conn.id, request, status: 0, error: "UNREACHABLE" });
      return this.send(conn, "ERR UNREACHABLE");
    }
  }

  // Review 3: a harness callback that throws is logged as
  // relay_internal_error (where "callback"), never a second `signer` line or
  // a second answer to the guest. `callbackFault` is set; a stage-2 harness
  // stops the run on it (RunStop "error") at its next step.
  callBack(conn, request, reached, f) {
    try {
      f();
    } catch (e) {
      this.callbackFault ??= `${e?.name ?? "Error"}: ${e?.message ?? e}`;
      try {
        this.record({ kind: "relay_internal_error", where: "callback", conn: conn.id, session: conn.hello?.session ?? null, nonce: request?.nonce ?? null, request, reached, name: e?.name ?? null, message: String(e?.message ?? e), stack: String(e?.stack ?? "").slice(0, 4000), t_ms: this.clock() });
      } catch {}
    }
  }
}
