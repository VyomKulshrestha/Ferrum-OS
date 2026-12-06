// The silent-signer rule of stage 2 (amendment reading 16 (a) at dcdba9b;
// design g.4, decision 3), the only implementation: the harness's live
// decision and the verifier's replay of a boot's relay.jsonl both call it.
//
// Counted lines: relay.jsonl entries of kind "signer" whose `request` has no
// `action` (verdict requests the relay sent; not arm A, revoke, restore,
// exports, signer_not_sent or C10's drops), with `sent_ms` and `received_ms`
// on the harness host clock (for a timeout or reset, `received_ms` is when the
// relay gave up). A reply is signed when it has a string `signature` and a
// string `proof.signed_canonical_jcs` (envelope.mjs looksSigned), whatever its
// status. Entries are taken in the order the harness learns their outcomes:
// by `received_ms`, ties by `sent_ms`.
//
// - A window opens at a failed entry when none is open, and closes at the
//   next signed entry.
// - The window's clock at an entry is the sum, over each pair of consecutive
//   entries inside the window up to that one, of the absolute difference of
//   their `sent_ms`, each capped at 10,000 ms.
// - The deciding failure is the first failed entry whose clock is at least
//   120,000 ms.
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

// The order of reading 16 (a): by received_ms, ties by sent_ms.
export const silenceOrder = (a, b) => a.received_ms - b.received_ms || a.sent_ms - b.sent_ms;

// The deciding failure of the rule above, or null. `capMs` and `limitMs`
// scale the 10 s and 120 s (a dry run's time scale; 1 for a real run).
// Returns { deciding, window: { start_sent_ms, start_received_ms, clock_ms, failures } }.
export function silenceDecision(entries, { capMs = SILENCE_CAP_MS, limitMs = SILENCE_LIMIT_MS } = {}) {
  const E = [...(entries ?? [])].sort(silenceOrder);
  let w = null;
  for (const e of E) {
    if (e.signed) {
      w = null;
      continue;
    }
    if (!w) {
      w = { start_sent_ms: e.sent_ms, start_received_ms: e.received_ms, last_sent_ms: e.sent_ms, clock_ms: 0, failures: 1 };
    } else {
      w.clock_ms += Math.min(Math.abs(e.sent_ms - w.last_sent_ms), capMs);
      w.last_sent_ms = e.sent_ms;
      w.failures += 1;
    }
    if (w.clock_ms >= limitMs) {
      const { last_sent_ms, ...window } = w;
      return { deciding: e, window };
    }
  }
  return null;
}
