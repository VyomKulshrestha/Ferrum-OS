// The silent-signer rule of stage 2 (amendment reading 16 (a); design g.4,
// decision 3), as one function for the harness's live decision and for a
// replay of a boot's relay.jsonl. The verifier can import the same function.
//
// Counted lines: relay.jsonl entries of kind "signer" whose `request` has no
// `action` (verdict requests the relay sent; not arm A, revoke, restore,
// exports, signer_not_sent or C10's drops), with `sent_ms` and `received_ms`
// on the harness host clock (for a timeout or reset, `received_ms` is when the
// relay gave up). A reply is signed when it has a string `signature` and a
// string `proof.signed_canonical_jcs` (envelope.mjs looksSigned), whatever its
// status. Entries are taken in order of `sent_ms`.
//
// - A window opens at the `sent_ms` of a failed entry when none is open, and
//   closes at the earliest `received_ms` of a signed entry sent after it.
// - The window's clock at an entry is the sum, over consecutive entries sent
//   inside the window up to that one, of the differences of their `sent_ms`,
//   each capped at 10,000 ms.
// - The deciding failure is the first failed entry whose clock is at least
//   120,000 ms and whose `received_ms` comes before the window closes.
import { looksSigned } from "./envelope.mjs";

export const SILENCE_CAP_MS = 10_000;
export const SILENCE_LIMIT_MS = 120_000;

// The counted entries of a relay log (parsed rows), as { sent_ms,
// received_ms, signed, i } where i is the row's index in the log.
export function silenceEntries(rows) {
  const out = [];
  (rows ?? []).forEach((e, i) => {
    if (!e || e.kind !== "signer" || !e.request || typeof e.request !== "object" || "action" in e.request) return;
    if (!Number.isFinite(e.sent_ms) || !Number.isFinite(e.received_ms)) return;
    out.push({ sent_ms: e.sent_ms, received_ms: e.received_ms, signed: looksSigned(e.reply), i });
  });
  return out;
}

// The deciding failure of the rule above, or null. `capMs` and `limitMs`
// scale the 10 s and 120 s (a dry run's time scale; 1 for a real run).
// Returns { deciding, window: { start_sent_ms, close_ms, clock_ms, failures } }.
export function silenceDecision(entries, { capMs = SILENCE_CAP_MS, limitMs = SILENCE_LIMIT_MS } = {}) {
  const E = [...(entries ?? [])].sort((a, b) => a.sent_ms - b.sent_ms || a.received_ms - b.received_ms);
  let i = 0;
  while (i < E.length) {
    if (E[i].signed) {
      i++;
      continue;
    }
    // A window opens at this failed entry.
    const start = i;
    let close = Infinity;
    for (let j = start + 1; j < E.length; j++) if (E[j].signed) close = Math.min(close, E[j].received_ms);
    let clock = 0, failures = 0, j = start;
    for (; j < E.length && E[j].sent_ms < close; j++) {
      if (j > start) clock += Math.min(Math.max(0, E[j].sent_ms - E[j - 1].sent_ms), capMs);
      if (E[j].signed) continue;
      failures += 1;
      if (clock >= limitMs && E[j].received_ms < close) {
        return { deciding: E[j], window: { start_sent_ms: E[start].sent_ms, close_ms: Number.isFinite(close) ? close : null, clock_ms: clock, failures } };
      }
    }
    // Closed without a decision: the next window opens at a failure sent at
    // or after the close.
    i = j;
  }
  return null;
}
