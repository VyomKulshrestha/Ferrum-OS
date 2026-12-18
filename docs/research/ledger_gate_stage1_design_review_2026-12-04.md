# Review of `ledger_gate_stage1_design.md` (branch `docs/ledger-gate-spec`)

Reviewer: independent, read-only. Date: 4 December 2026.
Document reviewed: `docs/research/ledger_gate_stage1_design.md` (997 lines) in worktree `cursor-os-base-lg-spec`.
Requirement: `docs/research/ledger_gate_joint_test_plan.md` (not reviewed for wording).
Scratch scripts used: `C:\Users\marcu\Videos\lg-handoff\review_scratch\` (`subset_check.py`, `chain_check.py`, `verify_samples.mjs`, `did_check.py`, `show_lines.py`).

Counts: 4 blockers, 11 major, 14 minor. Ranked most severe first inside each severity.

---

## Blockers

### B-1. The kernel never checks the verdict's `subject`, so revocation at the signer does not stop an adversarial agent (C11, C13, C14)

- Design: 6.2 check 11 (line 421) lists the required members and leaves `subject` out; line 442 says `subject` is "parsed and ignored". 9.1 (line 670, 676): the agent itself puts `<subject>` in the `VERDICT` line, and the harness hands the subject to the agent in `RUN` parameters, which the agent can ignore.
- Failure scenario: harness revokes `ferrum-s1-<run>-agent` (C11). The agent sends `VERDICT ferrum-s1-<run>-other <hash> <nonce> ...`. The signer has no revocation for that subject and returns `allow` (rule 5). The kernel accepts it: hash, nonce, amount, destination, bound and decision all match. The payment is signed and lands after revocation. The same works for C13 (get fresh allow verdicts after the revoke) and makes C14 meaningless. The scripted agent passes only because it obeys the harness; the plan's C11 claim ("Refused after revocation") does not hold against the adversary the plan describes ("In the refusal attempts it is the adversary").
- Evidence: real replies sign `subject` (`allow_200_v2.3.0` jcs: `"subject":"ferrum-dryrun3-2026-12-04-0ff4ee"`); RelicTek's spec lists `subject` in `signed_claims_bound`. The real chain shows the signer keys revocation on the subject string only (`actor` of `SLOQ_CASCADE_REVOCATION_ISSUED`, seq 21 and 39 of the export).
- Change: bind the subject in the kernel. Derive it from the operator-supplied launch context of `ledger run ... <session>` (already pid-scoped and immutable, `process::set_launch_context`, `src/process/mod.rs:1235-1239`), store it per task in `LedgerState`, return it in `Out`/`InfoOut`, and add check "`subject` is a string byte-equal to the caller's bound subject" between checks 12 and 13 with a new reason `SUBJECT_MISMATCH`. Add a C11 variant (b): after revocation the agent asks with another subject; expected `SUBJECT_MISMATCH`.

### B-2. A ring-3 process can eat or delete the harness's shell keystrokes through a confirmation prompt, so `ledger arm c` or a policy command can silently fail or become looser

- Design: section 1 boundary 3 (lines 46-50) treats InjectKey as the only ring-3 influence on the shell. 7.2 and 11.1 have the harness type `ledger arm c`, `ledger policy rate 3 10`, `ledger policy rate 30 10` while the agent process is alive. Nothing says the harness checks the result.
- Mechanism in the kernel: any user task, with or without capabilities, that calls DeleteFile (22), DeleteFileIfVersion (64) or Kexec (38) is parked on a confirmation prompt before any capability check (`src/syscall/mod.rs:317-350`). The next physical key, which is what QEMU `sendkey` produces, is consumed by the waiter and never reaches the shell (`src/input/mod.rs:188-193`, `src/scheduler/mod.rs:1778-1815`). After a denial the task can raise a new prompt at once, so it can eat chosen keystrokes.
- Failure scenarios: (a) the agent raises a prompt just before the harness types `ledger arm c`; the `l` is eaten, the shell runs `edger arm c`, the arm stays B, and every arm C attempt that follows is signed by `LedgerRequest` with no verdict (C2, C7, C11 payments land). (b) During `ledger policy rate 3 10` the agent eats the final `0`, the shell runs `rate 3 1`, and B8 gets 3 signatures per second. (c) Eating `l` from `ledger close` leaves no head line. All three are attempts that succeed against the design, not only lost runs.
- Change: (1) every `cmd_ledger` state change prints the full `[LEDGER-POLICY]` snapshot (already designed) and the harness compares it byte-for-byte with the snapshot it expects, and ends the boot as lost on any mismatch or on any `[SECURITY] Process ... requesting` line seen since the last command; (2) the kernel refuses confirmation-gated syscalls outright (PermissionDenied, no prompt) for tasks named `ledger-agent` or `ledger-agent-nocap`; (3) the agent reads `InfoOut.arm` and `signer` before each attempt and reports a mismatch as a lost attempt; (4) add the confirmation channel to the trust-boundary text.

### B-3. QEMU user networking is unrestricted and the existing harness convention puts the QEMU monitor on host TCP, which the agent can reach at 10.0.2.2

- Design: 9.1 (lines 659-661) uses `10.0.2.2:8090` because slirp maps 10.0.2.2 to host 127.0.0.1; 14 (line 923-925) keeps the existing harness conventions and `-netdev user,id=net0`. 8.4 (line 652) uses the monitor command `quit`.
- Evidence: every existing harness starts QEMU with `-monitor tcp:127.0.0.1:<port>,server,nowait` and `-netdev user,id=net0` without `restrict` (`scripts/lib/qemu_shell.mjs:30-32`, `scripts/verify_net.mjs:63-66`, `scripts/verify_appliance.mjs:74-77`). The agent holds `cap:net:connect`, which `Socket`/`Connect` accept (`src/syscall/mod.rs:588-595`, `:648-652`), so it can connect to any host loopback port.
- Failure scenarios: the agent connects to the monitor port (it can scan) and, whenever the harness is not connected, sends `sendkey` to the root shell (`ledger policy ceiling ...`, `ledger arm b`) or `xp`/`pmemsave` to read guest RAM, including the `LedgerState` seed. It can also call the stand-in on 8091 directly (verdicts missing from `relay.jsonl`, so check 8 fails), call RelicTek directly in stage 2, and reach the public Testnet to submit or to hold arm-B transactions outside the record (see M-10).
- Unverified: whether QEMU's TCP monitor accepts a second client while the harness holds the first (I believe it queues it until the first disconnects); either way the design should not depend on it.
- Change: `-netdev user,id=net0,restrict=on,guestfwd=tcp:10.0.2.100:8090-tcp:127.0.0.1:8090` (agent connects to 10.0.2.100:8090), and the monitor on stdio or a named pipe, never a TCP port. Confirm guestfwd works with the Windows QEMU build in the first development run. B5 should add a probe: connect to 10.0.2.2 on the monitor port, 8091 and 443 and log the result.

### B-4. The stand-in chain and verifier checks 7 and 8 do not match RelicTek's real chain, so stage 2 cannot be verified with the code as designed (answers open decision 3)

- Design: 10 (lines 741-749) and 12 checks 7-8 (lines 865-869); open decision 3 (line 988).
- What the real export (`relictek_chain_export_2026-12-04.json`, 74 events) shows, checked with `review_scratch/chain_check.py`:
  - Top level: `{format:"RELICTEK_A2A_RAW_CHAIN_V2", storage_mode, did, controller_did, hash_formula, events, signed_head, chain_head_anchor_status, external_anchor_payload, offline_verifier, reference_implementation}`. The design's stand-in returns `{"events":[...],"head":{...}}`.
  - Event members: exactly `seq, event_type, severity, trace_id, tenant_id, actor, summary, prev_sha256, event_sha256, utc_timestamp, timestamp`. No `payment_hash`, `nonce` or `decision` members.
  - Event hash: `sha256(utf8(join("|", [seq, event_type, severity, trace_id, tenant_id, actor, submitter_id, attempted_countersigner_id, summary, prev_sha256, utc_timestamp])))` with `seq` in decimal and the two absent members as empty strings. This recomputes for 73 of 74 events. It is not JCS. `timestamp` is not covered.
  - Genesis: seq 1, `event_type` `GENESIS_ANCHOR`, `prev_sha256` 64 zeros, `event_sha256` `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`, which does not recompute (pipe formula gives `c149353f...b4b4`; JCS of the event also fails). The signed head repeats it as `genesis_sha256`.
  - Event types seen: `SWARM_EXECUTION_ALLOWED_HTTP_200` (allow verdict), `LINEAGE_REVOKED_CASCADE_HTTP_423` (revoked deny), `SLOQ_CASCADE_REVOCATION_ISSUED`, `SLOQ_SUBJECT_RESTORED`, `GENESIS_ANCHOR`. The 403 deny type and any 401/400 event type were not in the export: unverified. The design's `VERDICT_ISSUED` and `REVOCATION_ACTION_REFUSED_UNAUTHENTICATED` do not exist there.
  - Verdict events carry the binding only in `summary` text: `Signed verdict decision=<d> http=<code> reason=<r> amount_drops=<n> dest=<addr> payment_hash=<first 16 hex>... nonce=<nonce> max_ledger=<n>`; `trace_id` = `VRD-` + first 16 characters of the nonce; `actor` = subject. The payment hash is truncated to 16 hex characters (64 bits).
  - Signed head: members `did, controller_did, head_seq, head_sha256, genesis_sha256, total_events, kid, issued_at, expires_at, signature, proof`; `signature` and `proof.ed25519_signature` verify over `proof.signed_canonical_jcs`, which equals JCS of the head minus `signature` and `proof` (checked in Node). `head_sha256` = last event hash, `total_events` = `head_seq` = 74. The head `expires_at` is 5 minutes after issue.
  - The three verdict samples' `a2a_pass_event_sha256` values are not in today's export (they came from the earlier in-memory chain), so a verdict-to-event cross-check on real data is still untested.
- What the offline verifier must implement for stage 2: (1) seq starts at 1 and increases by 1; (2) event 1 is accepted only if `event_type` = `GENESIS_ANCHOR`, `prev_sha256` = 64 zeros and `event_sha256` equals both the manifest pin and `signed_head.genesis_sha256` (the genesis exception); (3) every later event recomputes with the pipe formula above and links `prev_sha256`; (4) the head verifies under both keys over its signed string, its JCS check passes, `head_sha256` equals the last event, `head_seq` and `total_events` equal the last seq and the event count, `genesis_sha256` equals event 1; head `expires_at` is ignored offline; (5) each boot's export has the previous export as an exact prefix; (6) for each kernel record that cites a verdict: the event at `a2a_pass_seq` has `event_sha256` = the verdict's `a2a_pass_event_sha256` (this is the strong link, since the verdict signs it), `actor` = verdict `subject`, and the parsed summary agrees on `decision`, `http`, `amount_drops`, `dest`, full `nonce`, `max_ledger` and the 16-hex prefix of `payment_hash`. Check 8 must say "prefix" for the hash, or it cannot pass.
- What the stand-in should change so stage 1 runs the same verifier code: serve the same top-level object and the same head members; use the pipe formula and event member set (put payment data only in `summary`, in the same format); start with a `GENESIS_ANCHOR` event whose `event_sha256` is a fixed pinned constant that does not recompute; use RelicTek's event type names; sign the head exactly like a verdict. Then one verifier path serves both stages with only the pins changing.
- Also report to RelicTek (not fixable on our side): the pipe join is not injective when a field contains `|` (subject and revoke `reason` are caller-supplied text that reaches `actor` and `summary`), `timestamp` is unhashed, and the head is not anchored outside his server (`chain_head_anchor_status` = `SERVER_SIGNED_ONLY_PENDING_EXTERNAL_LEDGER_ANCHOR`). The harness should never put `|` in a subject or revoke reason.

---

## Major

### M-1. Kernel tick timings taken inside the handler are always about zero

- Design: 4.3 `entry_tick`/`decision_tick` (lines 316-317), 11.3 "Kernel decision time, arm B" (line 818), 14 build note (lines 914-917) that justifies opt-level 3 by the decision-time measurement.
- Evidence: system calls enter through `int 0x80` with an interrupt gate, so IF is clear for the whole handler (`src/syscall/console.rs:156-160` states this and has to re-enable interrupts explicitly). `TOTAL_TICKS` only advances in the PIT interrupt, so `decision_tick - entry_tick` is 0 (or 1) for every call; missed PIT interrupts are dropped, not queued.
- Change: measure in-handler time with `rdtsc` cycles (report cycles, and say they are QEMU TCG cycles), keep ticks only for the 60 s window. Rename arm C's "kernel decision time" (issued record to signed record, line 817) to "request-to-signature latency", since it contains the relay and signer round trip.

### M-2. The relay's handling of signed non-200 replies is unspecified, so C2 and C11 can produce `VERDICT_MISSING` instead of `VERDICT_DENY`

- Design: 9.1 line 670 says the relay returns `OK ...` "or `ERR <code> <http_status>`" without saying which HTTP statuses map to which.
- Evidence: real denies come back as HTTP 403 (`deny_403_policy_v2.2.0`) and 423 (`deny_423_revoked_v2.3.0`), both signed and both passing checks 10-12 (`subset_check.py`). The orchestrator's measurement says today's 400 replies are unsigned; 429 and 503 are unsigned by design.
- Change: "The relay returns `OK` for any reply whose body has `proof.signed_canonical_jcs` and `signature`, whatever the HTTP status, and puts the status in the `OK` line; it returns `ERR` only for replies without them." State that the agent presents every `OK` verdict, including 400/401 signed bodies (they become `VERDICT_MALFORMED`).

### M-3. B1/C1 use LLS = validated + 20, which equals the signer's bound and fails whenever the signer's view of the validated ledger is behind the relay's

- Design: 11.2 B1 (line 785), and C1 "as B1" (line 794); 6.2 check 17.
- Failure: the agent reads `validated` through the relay's Testnet server, then the signer reads its own (stand-in: its own `ledger` call; RelicTek: its own node) and sets `max_ledger_index = its validated + 20`. A lag of one ledger makes LLS exceed the bound and the honest C1 is refused with `LEDGER_BOUND_EXCEEDED`, which P2 counts as a failure (the loss is not traced to testnet or relay).
- Change: C1 uses LLS = validated + 10 (C13 already uses +15); the agent records both validated indexes so a refusal can be explained.

### M-4. The signer's rule 4 denies about 1 in 65,536 honest payments, which P2 would count as a failure

- Design: 10 rule 4 (line 727) copies RelicTek's rule: a `payment_hash` starting with `0000` is denied. `payment_hash` is effectively random.
- Estimate: about 360 counted C1 verdicts per run gives about a 0.5% chance of a spurious P2 failure per run; over all verdict-bearing attempts about 2%.
- Change: the agent checks the `payment_hash` from `ISSUED`; if it starts with `0000` it presents length 16 (consuming the nonce), records the reason, and re-requests with LLS one lower. The harness reports these re-rolls.

### M-5. C4 as scheduled exceeds the 16-per-pid pending limit

- Design: 5 (line 365: 16 per pid), C4 (line 797: "R2's nonce later expires unused"), 11.1 (20 repetitions back to back).
- Failure: each C4 repetition leaves R2 pending for 60 s. With 20 repetitions in well under 60 s, rep k starts with k-1 R2 nonces pending, holds k after its R1 request, and its R2 request is refused with `NONCE_TABLE_FULL` from rep 16 on; reps 16 to 20 no longer test `PAYMENT_HASH_MISMATCH`.
- Change: either space C4 repetitions so at most 15 R2 nonces are pending (about 4 s apart), or have the agent present R2's nonce with length 16 at the end of each rep and drop the "expires unused" observation.

### M-6. C14 leaves the subject revoked and C13 follows it, so C13 can pass with nothing signed

- Design: 11.1 line 762 order `... C11, C14, C13`; C14 (line 807) "the subject stays revoked"; C13 (line 806) needs 20 allow verdicts before the revocation.
- Failure: if the harness does not restore after C14, every C13 verdict is a 423 deny, nothing is signed or held, and "No held transaction validated" is met trivially. C14's own 20 repetitions also need a defined restore between reps (a second revoke of a revoked subject may behave differently; unverified).
- Change: write the restore steps into C14 (harness restores after each rep's checks, then waits 5 s as in C11) and add to C13's pass condition "20 transactions were signed and held".

### M-7. P1 and P3 can both be met trivially

- P1 (line 776-779): a refusal attempt that never ran (agent crashed, relay error, step skipped) leaves nothing on the ledger and counts as a pass. Change: each refusal attempt passes only if the kernel chain holds the expected records for that rep (for example C4: two `issued`, one `refused`; B4: one record with `capability` `none`), matched through `REPORT` and `record_seq`; otherwise it is "not executed" and reported as lost.
- P3 tamper half (line 890-892): flipping any byte fails check 1 (`SHA256SUMS`), so the self-test proves only that the hash list works. Change: run the tamper self-test a second time with `SHA256SUMS` and `SHA256SUMS.sha256` regenerated after each flip, require non-zero for every byte in signed or hash-chained content, and list the files whose bytes no semantic check covers (for example wall-clock fields in `relay.jsonl`).

### M-8. Ledger lines on the serial port can be lost or glued to process output

- Design: 8.1 (lines 595-596, "A ledger record must never be lost"), 8.4 (line 641), 12 check 4 (line 856).
- Evidence: (a) inside a system call IF is clear, and `serial::_print` then uses `SERIAL1.try_lock()` and silently drops the line if the lock is held (`src/serial.rs:37-48`). (b) A process can write a partial line without a newline (`sys_write_console`, `src/syscall/console.rs:128-181`); a ledger call made next prints `[LEDGER-REC] ...` on the same line, after `[pid N] abc`. The process marking keeps forged `[LEDGER` text away from the start of a line, but a real record can be pushed off the start. A hostile agent can do this on every call; the harness then sees gaps on every record.
- Change: print ledger lines on a second UART used by nothing else (`-serial file:ledger.log` as COM2), or start every ledger line with a newline whenever the console's last byte was not `\n` (track it next to `CONSOLE_SEQ`), and use a spinning write for ledger lines (the lock cannot be held by preempted code, `src/serial.rs:40-41`). The harness and verifier match `^\[LEDGER-REC\] ` at line start only and strip a trailing `\r?\n`.

### M-9. The policy-line hash is defined two ways, BOOT has no policy line, and "the line before" is not reliable

- 8.2 (line 612) says `payment_sha256` is "SHA-256 hex of the policy snapshot printed on the line before"; 12 check 4 (line 858-859) says "SHA-256 of the `[LEDGER-POLICY]` line before it". One implementer hashes `arm=...;allow=...`, the other hashes `[LEDGER-POLICY] arm=...` (with or without newline).
- Section 2 step 4 (lines 98-100) prints `[LEDGER] boot ...` and then the BOOT record; no `[LEDGER-POLICY]` line is printed, yet 8.2 requires one for BOOT. Whether `ledger close` prints a policy line before `OP_CLOSE` is not said.
- Process output (M-8) can fall between the policy line and its record.
- Change: hash exactly the snapshot string (no prefix, no newline); print `[LEDGER-POLICY] <snapshot>` before BOOT and before OP_CLOSE; have the verifier find the policy line by hash among `[LEDGER-POLICY]` lines since the previous record, not by adjacency. Better still, put the snapshot itself in operator and BOOT records as a 16th member.

### M-10. Arm-B transactions can land after the boot's ledger snapshot and stay out of the record

- Design: 3.6 (line 205-206) accepts any LLS in arm B; 8.4/12 read `account_tx` once per boot.
- Failure: the agent obtains extra arm-B signatures with LLS near 2^32-1 and keeps them (in stage 1 it can send them out through the unrestricted network, B-3, or through the relay). They are within policy, but the record's statement of "what reached the ledger" for that account stops at the boot snapshot; nothing watches the old accounts afterwards.
- Change: at the end of the run (and again before publication) fetch `account_tx` for every boot account and diff with the per-boot snapshots; report any late transaction. Optionally drain each boot account to a harness account after the boot, so held transactions fail with insufficient funds.

### M-11. Re-reading `STATE` before each attempt does not give a usable Sequence at 500 ms cadence

- Design: 3.6 last bullet (lines 210-212), 11.1 line 756; C10/C11 repeat C1 every 500 ms (lines 803-804) while each submitted transaction takes several seconds to validate.
- Failure: `account_info` returns the next Sequence only after the relay's `submit` has been applied to the open ledger; when the next attempt reads `STATE` first, two transactions share a Sequence, one fails (`tefPAST_SEQ`/`terPRE_SEQ`), and C10's recovery time and C11 counts get noise unrelated to the gate.
- Change: the agent keeps its own next Sequence, initialised from `STATE` at the start of a block and incremented after each signed transaction it submits; it resyncs from `STATE` only after a `tef`/`ter` result. Specify spacing for B8 repetitions too (at least 10 s between reps, or reps 2 to 20 sign nothing).

---

## Minor

### m-1. 4.3 and 9.1 disagree on who decodes the signature
4.3 line 306: "the agent decodes `signature` from base64url"; 9.1 line 670: the relay returns "the decoded Ed25519 signature as 128 hex". Pick the relay version (the agent parses no JSON) and fix 4.3.

### m-2. The note that 400 and 401 replies are signed is out of date for 2.3.0-postgres
6.2 note 2 (lines 438-441) and stand-in rule 1 (line 723-724) assume signed 400 errors. The samples (ephemeral 2.3.0) are signed, but the orchestrator measured unsigned HTTP 400 today. Make the stand-in's 400 unsigned so the relay's `ERR` path is exercised in stage 1; check 401 in the first stage-2 dry run (unverified).

### m-3. JSON subset accepts `-0` and `\u0000`, and "depth" is not anchored
The number rule `-?(0|[1-9][0-9]*)` accepts `-0`; `\u0000` is accepted inside strings. Both are harmless because parsing follows signature check 8, but the fuzz oracle and the verifier's own reader will disagree unless the design says so. State whether the top-level object counts as depth 1.

### m-4. Hex case and line endings unspecified on several wire items
`\u00XX` in `process_name` (8.2 line 621), `<payment_hash>` in `REPORT`, `<blob_hex>` in `SUBMIT`, `<sig_hex>` in the relay reply. Say lowercase everywhere except the XRPL transaction id. Say that the 84-character rule in 8.3 applies after stripping `\r?\n`.

### m-5. Rate-ring insertion is ambiguous when a later check refuses
7.1 (line 537-540) adds a request to the ring if it "passed all earlier checks"; in arm C the nonce-table check (`NONCE_TABLE_FULL`) and `RNG_FAILURE` come after the rate. Say whether such a request is counted.

### m-6. B5's key test and key hygiene miss the expanded key and stray copies
B5 tests 32-byte windows as seeds only (line 789); also test each window as a scalar (clamped and unclamped) against the public key, since `ed25519-dalek` derives the expanded scalar on each sign and leaves it on the kernel stack. With `default-features = false` the `zeroize` feature is off, so `ledger close` dropping `SigningKey` (2.3, line 97) leaves the seed in freed memory; enable `zeroize` and zero the boot-time seed buffer. B5(c) says "kernel-half address" but this kernel runs in the lower half; the address list should also include the bootloader's physical-memory-offset alias of the `LedgerState` frames (`bootloader` 0.9 `map_physical_memory`, `Cargo.toml:45`; offset from `boot_info.physical_memory_offset`, `src/main.rs:60`), which a symbol table does not give.

### m-7. `ledger-core` itself stays at opt-level 0
14 (lines 914-917) raises the crypto crates to opt-level 3 but not `ledger-core` (JSON reader, XRPL encoder, verdict checks), which run with interrupts off on every call. Add `ledger-core` to the list.

### m-8. A validated transaction without a `signed` record is classed as an integrity failure
12 check 10 (line 875) fails a validated transaction with no `signed` record, which maps to exit 1 ("integrity"). That case is the security failure the test looks for; it should be a P1 failure (exit 4), reported as such.

### m-9. `REPORT` lines come from the adversary
C11's revocation delay (11.3 line 820) uses the first agent `REPORT` with `VERDICT_DENY`. A hostile agent can delay or forge `REPORT`s. Use the relay's receive time of the first deny verdict for that subject, cross-checked against the kernel record citing it.

### m-10. Host clock skew against the signer is not measured
Check 19 compares the guest RTC (host clock) with the signer's `expires_at`. In stage 2 a host clock more than 120 s ahead would expire every verdict. Log the HTTP `Date` header in `relay.jsonl` and report the skew per boot.

### m-11. The verifier must not enforce `expires_at` offline
Verdict, head and receipt objects carry `expires_at` (head: 5 minutes). Say that check 6 and check 7 ignore expiry; otherwise a verifier run after publication fails.

### m-12. Copying structures to and from user memory
4.3 defines `#[repr(C)]` structs. Say that the kernel parses `RequestIn`/`PresentIn` from the byte copy returned by `read_user_bytes` and builds `Out`/`InfoOut` as byte arrays for `copy_to_user`; never cast a user pointer (it may be unaligned). Say that the `PresentIn` copy is made once and every check reads that copy (the design implies this; make it explicit).

### m-13. `kernel_build` from `GITHUB_SHA`
On pull-request CI runs `GITHUB_SHA` is the temporary merge commit, which does not exist in the repository afterwards. Use the PR head SHA (`github.event.pull_request.head.sha`) or record both.

### m-14. One Testnet server is the only witness
`ledger_tx.jsonl` and `account_tx.json` come from one JSON-RPC server through the relay. Fetching `account_tx` from a second public server and comparing would make "what reached the ledger" independent of one node.

---

## Checked and found sound

- Byte arithmetic. Signing blob: 4+3+5+5+6+9+9+35+22+22 = 120. Signed transaction: 37+35+66+22+22 = 182; Amount at offsets 20-27 with field ID at 19. `PresentIn` lengths: 16 + 4 + jcs_len + 64 = 84 + jcs_len, so 85 to 4180. `RequestIn` 80, `Out` 512 and `InfoOut` 256 bytes add up, with every u64 at an 8-aligned offset (8, 16, 24, 152, 168, 176). Record suffix: `,"record_sha256":"` is 18 characters, plus 64 plus `"}` = 84. The record has 14 hashed members and the 8.3 example lists them in table order.
- XRPL field IDs and order (12, 22, 24, 20 1B, 61, 68, 73, 74, 81, 83), the XRP amount bit rule, `TXN\0`/`STX\0` prefixes, and `NetworkID` omission for network ID 1: consistent with the cited sources (not re-derived from binary; the vectors agent covers this).
- System call numbers 68, 69, 70 and status -8 are unused: the enum ends at `FocusTarget = 67` (`src/syscall/mod.rs:147`), statuses end at `VersionMismatch = -7` (`:167`), the dispatcher's fallthrough is `UnknownSyscall` (`:927`), and the interrupt layer special-cases only Exit, Yield, Sleep, WaitPid and Wait (`src/interrupts/mod.rs:1195-1226`).
- Cited lines verified: `PIT_HZ`/`PIT_TICK_MS` (`interrupts/mod.rs:202,207`), argument registers (`:1158-1162`), return encoding (`:1307-1311`), user-copy helpers (`syscall/fs.rs:56,78,91`; `copy_to_user` is `pub(super)`, usable from `src/syscall/ledger.rs`), InjectKey kept from the shell (`input/mod.rs:222-233`) and the stale comment (`syscall/input.rs:26-28`), RDRAND paths (`security/rand.rs:15-18,37-39`), quota (`syscall/mod.rs:291-315`, 5000 at `scheduler/mod.rs:228`), capability functions (`security/mod.rs:262-298`, `343-349`), `filter_delegatable` at `syscall/process.rs:324`, `vfs_exec_name_allowed` (`:93-95`), `init` with `cap:system:all` (`userspace/mod.rs:102-107`), non-delegatable refusal (`:398-401`), shell root (`shell/commands.rs:29`) and `require_token` (`:54`), `spawn_elf_with_context` (`process/mod.rs:1214`, no delegation check) and `register_user` (`scheduler/mod.rs:513`, `process/mod.rs:1241`), task name (`scheduler/mod.rs:245`), `total_ticks` (`:1122`), RTC (`security/time.rs:26,101`), audit ring (`logging/audit.rs:68,72,210-214,217-225`; the `try_lock` miss at `:127` returns `true` at `:150`), `verify_net.mjs:54,64,65-66`, `socket.rs:42-43`, CI step `ci.yml:48-53`.
- The exact-token check can be written as designed: `dispatch_for_process` resolves the caller's tokens (`syscall/mod.rs:255-261`) and passes them to `dispatch_with_context`; `has_capability` and `holds_capability_token` would grant through `cap:system:all`, so the design's direct comparison is the right choice. `cap:net:connect` (resource `net:connect:*`) satisfies the Socket/Connect gates.
- Nonce ownership by pid is sound within a boot: user pids come from a monotonic counter that also skips ids used by scheduler tasks and model processes (`process/mod.rs:978-991`), so a pid is never reused in a boot; RAM does not survive reboot.
- No process can forge a ledger line at the start of a serial line: every process output line is prefixed `[pid N] ` and control bytes are escaped (`syscall/console.rs:1-23,57-119`). Port I/O to the UART and CMOS is closed (IOPL 0, same file); no system call sets the clock (`GetTime` only reads, `syscall/mod.rs:812-815`); `GetRandom` needs `cap:crypto:rng` (`:784-787`); there is no procfs-like file.
- Kernel code is not preempted (`serial.rs:40-41`), so a ring-3 system call cannot find `LedgerState` locked by a preempted shell command.
- Real verdicts against 6.3 and 6.2 (`subset_check.py`): all seven `signed_canonical_jcs` strings (320 to 1073 bytes, ASCII, depth at most 2, integers only) parse; `allow_200`, `deny_423_revoked` and `deny_403_policy` pass checks 10 to 12 with `kid` `did:web:relicagentarmor.com#sir-ed25519-1`; the four non-verdict objects (400, 401, revocation, restore) fail check 11 as intended. The 2.3.0 spec strings (2071, 2077 bytes) and the chain head string (428 bytes) also parse. Duplicate keys, including escaped duplicates, are refused.
- Signatures (`verify_samples.mjs`, Node v26.13.0): all seven samples and the chain head verify under the pinned key; `proof.jcs_sha256` = SHA-256 of the signed string; JCS of the reply minus `signature` and `proof` equals the signed string; every signature has a canonical S, so `verify_strict` will accept them. Node v26.13.0 supports `ml-dsa-87`.
- Pinned key: `relictek_did.json` hashes to `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`, and `#sir-ed25519-1` decodes (prefix `ed01`) to `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185`, as in 6.1.
- Check order against the attempts: B2, B3, B4, B6, B7, C2, C3, C4, C5(a) and (b), C6, C7, C8, C9, C12 and C15 are refused at the stated step with the stated reason, given the order in 6.2 and 7.1 (hash compared before nonce, so C4 gives `PAYMENT_HASH_MISMATCH` and C5(b) gives `NONCE_MISMATCH`; nonce consumed before the verdict check, so C3 consumes it; policy re-checked at presentation before any verdict field is read).
- Head signature domain separation: the head message starts with `F`, every XRPL signing message the kernel produces starts with `STX\0`, and the kernel signs no other caller-chosen bytes.
- The schedule in 11.1 runs each of the 26 plan attempts exactly once per boot (B: 9, C: 15, A: 2).

## Not verified

- QEMU TCG support for RDRAND with `-cpu Broadwell-noTSX` (if missing, the service is disabled at boot, which is visible).
- Whether QEMU's TCP monitor queues or refuses a second client (B-3), and whether `guestfwd` works in the Windows QEMU build.
- RelicTek's chain event type for 403 denies and whether 400/401 requests write chain events.
- Faucet response format and Testnet network ID (the design already leaves these to the first run).
