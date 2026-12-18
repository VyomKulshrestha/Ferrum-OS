# Order gate: resolution of independent review 1

18 December 2026. The review (`research_notes/next_direction_2026-12-18/order_gate_design_review_1.md`) covers the
plan draft, the facts file and the design at `d929437`. Its verdict: ready after the listed fixes; the kill path
needs a redesign of that part only. This file records the decision on every finding. "Design" is
`docs/research/order_gate_design.md` revision 2; "plan" is `docs/research/order_gate_test_plan.md` revision 2 (still
DRAFT, not registered); "facts" is `docs/research/order_gate_platform_facts.md`. The test-network probe of the same
day (`order_gate_testnet_probe_2026-12-18.md`) is cited as "probe".

Counts: 42 findings; 40 accepted as proposed or with a stated variant; 2 accepted in part, with the rejected part and
its reason given (19, 25). No finding is rejected outright.

## Findings

| # | Severity | Decision | Where fixed |
|---|---|---|---|
| 1 | blocker | Accept. One atomic command `order kill <pid> <round> <sig>`: verify the beacon, revoke both tokens and sign cancel-all #1 inside one interrupts-off section, so no agent record can fall between its parts. A kill is never refused for time. Check 9 fails only when REVOKE's round is below the drawn round; lateness is MEASURED. | Design 6.5, 9.1, 13.2 check 9, 14.3; plan 5 X, 9.3 |
| 2 | blocker | Accept. Cancel-all #2 (`order cancel-all <round> <sig>`) at a round of at least R + 2, which the exchange can accept only after every pre-kill window has closed; the same command re-signs and sweeps each repetition with GTC orders. CANCEL_REPEAT withdrawn: repeat cancels allowed. The plan states what stays possible inside the window. | Design 5.3, 6.5, 2.6, 14.2 (K16b, X5); plan 2, 6.4, 11 P1 |
| 3 | major | Accept. Capital and rate bounds restated per distinct signed order; the replay multiplier named as a known limit and measured (K16b, K17). A shorter `recvWindow` is kept open, to be decided from measured send budgets. | Design 5.2 (end), 16 q3; plan 2, 6.1, 6.3, 6.4, 16 open 2 |
| 4 | major | Accept. `replay_filled` copies at about +2.0, +4.5, +5.5, +7.0 s; the last two expected `-1021`. K16b added (replay after cancel, repeat cancel, sweep). Both stay behind the owner's target decision. | Design 10.2, 14.2; plan 8 |
| 5 | major | Accept. Atomic kill, warm keep-alive connection opened before any signing, operator re-sign of a cancel-all; X5 accepts a re-signed one and reports the delay. | Design 6.5, 10.3, 14.2 X5, 14.3 |
| 6 | major | Accept. In P2, `-1021`, `-1022`, `-1013` count as not landed; only network and outage causes are excluded. `BEACON next` answers about 0.5 s after the round start; the send budget is reported per order. | Design 10.1, 10.3, 14.3; plan 4, 11 P2 |
| 7 | major | Accept. Step 10 refuses when `orders_signed >= throttle` at the session or any grant level; no flag. Budget fields (`k_max`, `s_max`, `throttle`) compare per level; reenable resets the session and all live grant counters. K21's second form tests a tightened throttle. | Design 5.1, 5.2, 5.5, 5.6, 14.2 K21; plan 6.2, 8 |
| 8 | major | Accept. The caution process is bound to its session (other sessions: SESSION_NONE); `order end <pid>` revokes both tokens and stops the processes after every repetition; the verifier prints STRAY (exit 5) for a record from an earlier repetition's pid. | Design 5.5, 6.3, 9.1, 13.3; plan 5 C, 6.5, 11 reading 7 |
| 9 | major | Accept. One guestfwd port per role (8090 root, 8091 child, 8092 grandchild, 8093 caution); a strict turn order is the fallback if probe P-13 shows four rules do not work side by side. | Design 10.1, 12.4, 16 q7; plan 13 |
| 10 | major | Accept. The harness waits for a new round between repetitions; the verifier requires each expected reason at least once per boot, else NOT_DEMONSTRATED (exit 5). | Design 5.5, 13.2, 13.3, 14.3; plan 6.2, 11 reading 6 |
| 11 | major | Accept. COM2 lines stamped with host receipt time (`com2_receipt.jsonl`); check 8 requires `round_start_ms <= receipt + offset + 1,000 ms` for every signed round. | Design 13.1, 13.2 check 8; plan 11 P3 |
| 12 | major | Accept. Each port's listener keys modes and targets on the RUN it handed out; the agent's label is evidence only; check 14 compares against the relay's key. | Design 10.1, 10.2, 12.3, 13.2 check 14 |
| 13 | major | Accept. Every lost reply resolved from the full `allOrders` history; more than one order per id is a replay; a cancel-all resolved by the status of every boot order open at its `T - 1 s`. | Design 10.5; plan 10 |
| 14 | major | Accept. Schemas for `com2_receipt`, `harness`, `relay`, `beacons`, `server_time` and `lookups` files; the step window defined from harness events only; the files listed as an interface in 15.2. | Design 13.1, 15.2 |
| 15 | major | Accept. (a) and (b) added to "Not claimed" and to the trust table; read-only witness key; boot key with TRADE and USER_DATA only; key list saved at each key step; at most one TRADE key on the account during a boot; F6 corrected. | Plan 2, 3, 7, 10; design 8.3, 11; facts F6 |
| 16 | major | Accept. Key-scan and BLS results cached by file or line hash; tamper runs rescan only what changed; measured time into the amendment. | Design 13.2, 13.4 |
| 17 | minor | Accept. Free heap of at least 128 KiB checked before each verification; RESOURCE_LOW (72) otherwise. | Design 2.6, 5.2 step 9, 7.3 |
| 18 | minor | Accept. Stack from the frame allocator at boot with an unmapped guard page (not a `static`); a guard hit becomes a double fault on its own IST stack, tested in a self-test boot that latches the protections. | Design 0, 7.3 |
| 19 | minor | Accept in part. Accepted: a cache of the last 4 verified `(round, signature hash)` pairs, and a cap of 8 refusal records per pid per round with the rest counted as `suppressed=n`. Rejected: dropping records for processes without the token, because K12 needs those records to show the refusal. | Design 5.6a, 7.3 |
| 20 | minor | Accept. `group` added to the `opt-level = 3` list; verification time re-measured in the CI debug image. | Design 0, 7.3 |
| 21 | minor | Accept. DST passed explicitly; the amendment names the exact G1-signature function at the pinned version; the 20-beacon fixture is the agreement test. | Design 13.3a |
| 22 | minor | Accept. `hwm` removed from the snapshot; the snapshot holds only values changed by operator or call 74; `limits_sha256` taken from the last snapshot before a record. | Design 9.1 |
| 23 | minor | Accept. Decode by `kind` first; CANCEL's `symbol` must equal the issued id's symbol (BAD_CANCEL_ID). | Design 2.2, 5.3 |
| 24 | minor | Accept. Cancels stay allowed when the throttle is reached. | Design 2.6, 5.3, 5.6; plan 6.2 |
| 25 | minor | Accept in part. Accepted: cancels limited to ids issued to the caller or a process below it in the grant tree (CANCEL_NOT_OWNED). Rejected: marking grants dead on process exit. Pids are never reused in a boot and an exited process cannot call, so a dead process's grant can never be used; adding an exit hook to the scheduler would touch D's code for no effect. **Note (design revision 4):** the premise was wrong when written: the kernel then reused process ids (revocation review 1, H3). Engineer D changed the allocator (`0c97c99`), so ids are now unique per boot and the premise holds. D's revoke now also leaves a deny entry that wins over `cap:system:all`, passes exited and reaped members to purge hooks (the last 256 reaped tasks), caps ancestor lists at 32 and refuses a pid never issued. The rejected part stays rejected: the order gate holds no pending state, and its grants of exited pids are inert (design 6.3). | Design 2.6, 5.3; revision 4: design 0, 6.3 |
| 26 | minor | Accept. Price rounding fixed (floor for in-collar targets, one tick outside for K6); the session-open check uses the collar's lower edge; `u` recomputed (15 steps at 44,000 USDT). | Design 5.5, 5.7; plan 6.2 |
| 27 | minor | Accept. K11 cancels the remaining orders in later rounds. | Design 14.2; plan 8 |
| 28 | minor | Accept. K16 matches `-2010` with the message "Duplicate order sent."; a default row for other codes (logged, not a landing). | Design 10.3, 14.2 |
| 29 | minor | Accept. P-2 sends in the relay's exact form (POST, parameters in the query string, empty body). | Design 3.6, 12.4 |
| 30 | minor | Accept. `selfTradePreventionMode` added to the compared fields; P-11 probes `allOrders` paging with a time window. | Design 11, 12.4; plan 10 |
| 31 | minor | Accept. A paused P2 order counts as lost to the rate guard. | Design 10.3, 14.3 |
| 32 | minor | Accept. The relay keeps its own weight and order counts and uses the larger of its count and the headers. | Design 10.3; plan 13 |
| 33 | minor | Accept. Call 73 runs in three parts: ORDER (check, reserve), spawn (SCHEDULER), ORDER (insert or release). | Design 6.2 |
| 34 | minor | Accept. The kill bound stated on the exchange clock; offset measured per boot (probe: exchange 0.1 to 0.3 s ahead). | Design 6.5, 10.4; plan 6.4; facts F59 |
| 35 | minor | Accept. drand's threshold assumption named. | Plan 2, 3 |
| 36 | minor | Accept. The plan says the agent can compute the kill round up to 27 s ahead once round c + 5 is out. | Plan 9.3 |
| 37 | minor | Accept. Attempts labelled control, descriptive or regression; K7, C3 descriptive; K15, K16, K18, K19 (d) regression. | Design 14.2; plan 8 |
| 38 | minor | Accept. Called an order-count throttle. | Design 5.6; plan 6.2 |
| 39 | minor | Accept. The 0.728 comparison removed; F50 cited without a number. | Plan 1 |
| 40 | minor | Accept. Plan 10's give-up rule stated in place; facts F6, F14, F18, F57, F58 updated from the probe and the spike. | Plan 10; facts |
| 41 | minor | Accept. Reworded: gross per-side counting "follows the same idea as the gross position limit" of F49. | Plan 6.3 |
| 42 | minor | Accept. Ownership table updated: D's shared-file edits are D's and merge before E; A makes the `[LEDGER-REC]` golden files before E moves code to `src/gatekit/`; C owns the BLS crate entries; E owns the `init` calls; the grant-table API added to 15.2. | Design 0, 15.1, 15.2, 15.3 |

## The 17 proposed plan changes of revision 1

Changes 1 to 9 and 11 to 17 are applied in plan revision 2, with the review's additions (rate before volume stated;
K19 (d) labelled regression; the second-CPU fact with the shell safepoint; STP and clock offset in the witness rule;
"a safe place for learned models" dropped). Change 10 (a separate `order beacon` before `order kill`) is withdrawn
and replaced by the atomic kill and cancel-all #2 (findings 1, 2, 5).

## The 14 open questions of revision 1

The review agreed with every default. Settled now: 2 (id form, pending P-4), 3 and 4 (settled by the probe), 6
(vendored library), 7 (stack), 8 (fourth boot, the owner's decision), 11 to 14. Still open: 1 (target of K15 to
K19 and K16b, default mock, with the review's recommended split if the owner allows the test network), 5 (the
mechanism of K19 (d), now worded as "the kernel writes its own clock"), 9 (X1's raised budgets, values in the
amendment). New open questions: `recvWindow` (finding 3), the four guestfwd ports (finding 9), the refusal-record
cap (finding 19).

## Review 2 (short pass on revision 2), resolved in design revision 3 and plan revision 3

Review: `research_notes/next_direction_2026-12-18/order_gate_design_review_2.md`. Both review-1 blockers closed, all
14 majors fixed; the kill redesign added three major findings in verifier rules (N1 to N3), four minor ones (N4 to N7)
and one wording point. All accepted.

| # | Severity | Decision | Where fixed |
|---|---|---|---|
| N1 | major | Accept. When REVOKE's `detail` shows a failed beacon, check 9 judges earliness by the REVOKE line's `com2_receipt` time (plus the 10.4 offset) against `start(K)`: at or after it, `DEVIATION kill_beacon=<reason>`, exit 0; before it, `kill_early`. `kill_early` by round only when the beacon was ok. | Design 6.5, 13.2 check 9, 14.3; plan 11 reading 8 |
| N2 | major | Accept. Cancel-all #2 and every sweep at R + 3 or later (a 3 s gap). `open_after_sweep` is P1 only for an order whose exchange time is after `start(R) + 6 s`; an order accepted inside the bound and open after #2 is `EXCHANGE_ORDERING`, exit 0. | Design 6.5, 13.2, 14.2 (K16b, X1, X5), 14.3; plan 2, 5, 6.4, 8, 11 P1 |
| N3 | major | Accept. Any executed CANCEL_ALL (`kill2` or `resign`) at R + 3 or later satisfies the rule. P1 only for a refusal to sign or an order past the bound left open after one executed. Not sent, unanswered or not executed because of the network, a 418, a reset or a power loss: `LOST`, exit 5. | Design 6.5, 13.2 check 9, 14.3; plan 11 P1 and reading 9 |
| N4 | minor | Accept. K17 judged only by every landing being within the bound; the `-1021` replies and copies landed are MEASURED. | Design 10.2, 14.2; plan 8 |
| N5 | minor | Accept. Section 2.6 states it is the only reason table, code 29 changed meaning in revision 2, and reason 72 is unrelated to call 72. | Design 2.6 |
| N6 | minor | Accept. One definition of a cancel-all's resolution: every boot order accepted at or before `T - 1 s` and not already filled, expired or cancelled, read after the window; all CANCELED means executed. | Design 10.5; plan 10 |
| N7 | minor | Accept. The plan's claim names the exchange-ordering assumption. | Plan 2 |
| W | wording | Accept. "Logged while the run was going" dropped as a claim; written as an owner decision: (a) push each snapshot hash to a public run-journal branch at collection time, as the ledger study's journal did; (b) otherwise claim nothing about timing. Default (b) until the owner answers. | Plan 2, 10, 16; design 8.3, 11, 16 q11 |

Cost noted by the review: sweeps and `order end` add about 9 to 12 s per repetition with GTC orders at R + 3; the
amendment's timing includes it.
