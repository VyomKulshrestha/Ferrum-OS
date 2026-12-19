# Order gate, engineer E: notes on the kernel integration

Branch `og/kernel` (worktree `cursor-os-base-og-kernel`), from `og/order-core` (`4884aef`) with `og/time-source`
(`32b09cc`, then the final `38e26e1`), `og/revoke` (`0854c14`, then the final `a023793`) and `og/agent` (`72143e73`)
merged, 18 December 2026. Written against design revision 3 and then brought
to revision 4 (`6d26645`) where it changed E's part. Sections cited as "design 6.5".

## How a ring-3 program is loaded and given its tokens (for engineer F)

- `order run order-agent <role>` (root session, a session open, no prompt pending, protections latch clear) reaps dead
  processes, then `process::spawn_elf_with_flags("order-agent", userspace::order_agent_elf(), caps, ctx, true)` with
  `caps = [cap:order:sign, cap:net:connect, cap:fs:read]`, `no_operator_prompt = true` (IOPL 0, no confirmation prompt
  can be raised), and the launch context `session=<session name>;role=<role>;port=8090`. Then a root grant with the
  session's limits, the line `[ORDER] run pid=<p> program=<prog> role=<role> port=<n> session=<id>:<name>` on COM3
  and COM1, and OP_RUN.
- `order run order-agent-nocap <role>`: same ELF, `[cap:net:connect, cap:fs:read]`, no grant, port 8090.
- `order run order-caution`: `userspace::order_caution_elf()`, `[cap:order:tighten, cap:net:connect, cap:fs:read]`, role
  `caution`, port 8093, bound to the open session.
- Call 73 (`SpawnIn.program` 1) starts `order_agent_elf()` as a child of the caller with the same three tokens, role from
  `SpawnIn.role`, port 8092 for role `grandchild` and 8091 for any other role. The child's ancestor list holds the
  caller, so a revoke of any ancestor reaches it.
- A program reads its context with LaunchContext (59) and its pid with GetPid (31); together they give the four
  `HELLO <pid> <name> <session> <role>` fields (`name` is the program name, `order-agent`).
- **Two images (kernel review 1, H1).** The study image (`cargo build`, `cargo bootimage`, no feature) embeds F's
  `order-agent` and `order-caution` (built by `build.rs` with the ledger agent's flags, serial curve25519 backend) and
  nothing else: no test program, no switch. The test image (`--features order-ktest`) embeds E's `order-ktest` in both
  slots; `scripts/verify_order_kernel.mjs` and `scripts/verify_order_kernel_attacks.mjs` boot it from
  `target/bootimage-ferrumos-ktest.bin`; `smoke_order_programs.mjs` and every other check boot the study image. The
  `[ORDER] boot` line ends with `image=<study|test> agent_sha256=<64 hex> caution_sha256=<64 hex>`: the SHA-256 of the
  ELFs `order run order-agent`/call 73 and `order run order-caution` start. I put them in the boot line, not in BOOT's
  `detail`: 9.3 defines BOOT `detail` as empty, and the boot line already carries the image facts (`kernel_build`) that
  check 3 reads. The verifier can pin both hashes from the amendment. `order programs` is gone.
- `OrderInfoOut.limits` and `session_id` are filled for the bound caution pid (it has no grant, so `Book::info` gives the
  session limits); the smoke test's caution process read them and tightened.

## What was built

| Part | Files |
|---|---|
| Shared gate pieces (COM2 for the ledger gate and COM3 for the order gate, one lock each; stack wiping, address translation, the protections latch and the gate-agent count) | `src/gatekit/{mod.rs, port.rs}`; `src/ledger/uart.rs` now re-exports `gatekit::port`; `src/ledger/mod.rs` calls `gatekit` (no change in its records or lines) |
| Order module: key, book, chain, time-source access, calls 71 to 74, operator commands, purge hook | `src/order/mod.rs` |
| CMOS write for `order rtc-shift` | `src/order/rtc.rs` |
| System-call glue (copy-in once at the exact length, copy-out once, exact tokens) | `src/syscall/order.rs`; numbers 71 to 74 in `src/syscall/mod.rs` |
| Tokens `cap:order:sign`, `cap:order:tighten` (not delegatable) | `src/security/mod.rs` |
| Shell `order ...` (root session for everything except `status`) | `src/shell/commands.rs` |
| `order::init()` after `beacon::init()` | `src/main.rs` |
| XRPL nonce table drops an exited pid's pending entries | `userland/gate-core/src/nonce.rs` (`drop_pid`), `userland/ledger-core/src/{nonce.rs, gate.rs}` (`drop_pid`, `Gate::drop_pending_for`), `src/ledger/mod.rs` (`on_process_exit`), `src/scheduler/mod.rs` (`record_exit` calls it); host test `userland/gate-core/tests/nonce_drop_pid.rs` |
| Kernel test program (not an attempt program) | `userland/order-ktest/` |
| QEMU check | `scripts/verify_order_kernel.mjs` |

System calls: 75 in all (0 to 74). README and ARCHITECTURE updated to 75.

## Questions where the design was unclear or the pieces did not fit, and the choice taken

1. **Kernel stack depth (fit problem).** In the debug image (as CI builds it) the first version of call 73 overflowed
   the caller's 32 KiB kernel stack (double fault at `0x444480028000`): one function held three parts with several
   800-byte `Decision` values, and the debug build gives every temporary its own slot. Each part of call 73 is now its
   own `#[inline(never)]` function and decisions travel boxed. Frames over 4 KiB remain in `sign_call`, `spawn_part1`,
   `spawn_part3` and `dispatch_with_context`; the check script runs every call path. Engineer F should not call 71 to
   74 from a deep user stack expecting the kernel to have room to spare; the kernel side is what overflowed.
2. **Time source instance (revision 4, 7.2).** The order module uses C's one per-boot instance through
   `beacon::accept` and `beacon::high_water` only (wrapped in `time_accept` and `high_water`).
3. **Heap check (revision 4).** No separate check before the time source's `accept`; the order core's note 1 said E
   checks the heap first, revision 4 overrides it.
4. **Failed-pairing allowance (7.3).** Kept in the order state as `(pid, round, failures)`, keyed by the mark at the
   decision. A pairing is counted as failed when `beacon::pairings()` rose during the call and the result is
   BEACON_INVALID. Once a pid has 4 in the round, a beacon at or above the mark for which `beacon::lookup` says
   `Unknown` (it would cost a pairing) is RESOURCE_LOW before any pairing; known-valid and known-failed beacons (C's
   caches) go through to the time source as usual. Operator commands pass pid 0 and have no allowance. Measured on
   the final tree: a process flooding call 71 for about 6 s (1,501 calls) caused 5 pairings in all, 4 of its own and
   1 for the kill's beacon (`beacon status` before and after); the rest were negative-cache INVALID (316) or
   RESOURCE_LOW (1,184); the operator's `order kill` answered 48 ms after Enter (156 to 160 ms in earlier runs).
   Verification time in a quiet `verify_beacon` bench on the final tree: 1.76 ms each (1,000 runs, TSC 3.94 M).
5. **`order cancel-all <why> <round> <sig>` (revision 4).** `why` first, one of `kill2`, `sweep`, `resign`; anything
   else, or a round or signature that does not parse, is refused on the console with no record. A refused beacon writes
   the refused CANCEL_ALL record of 9.3 (`decision` refused, `reason_code` the beacon reason, `round` 0, `detail`
   `why=<why>;typed=<round>`).
6. **`order kill` and `order end` (revision 4).** Pid 0, a pid never issued, or (kill) a signature that is not 96 hex
   characters print `[ORDER] refused order <cmd> reason=PID_UNKNOWN|BAD_ARGUMENT` on the console and change nothing. A
   kill whose beacon fails verification goes on with the current mark (`beacon=<reason>` in REVOKE).
7. **Kill when the service is closed or no beacon was ever accepted.** The revoke still runs and REVOKE is written (if
   the chain exists); cancel-all #1 is not signed and the console says why. The design does not cover a kill after
   `order close`; nothing can be signed then.
8. **`order head` needs the root session.** Design 9.1 exempts `status` and `head`; the ledger gate made `head`
   root-only (ledger review K-9) because it writes on its serial port (COM3). I kept the stricter rule; the harness types it as root.
9. **Child that is not granted.** If `spawn_commit` returns anything but GRANTED (the session changed between the parts,
   or the grant table filled), the child is stopped at once with `scheduler::kill`; it would hold the token with no
   live grant.
10. **Call 73 does not reap.** `order run` reaps dead processes before spawning, as `ledger run` does; call 73 runs
    inside a system call and does not, to keep the reaper out of a user task's call.
11. **Ports.** Root agents 8090 (also `order-agent-nocap`), caution 8093, call-73 children 8091, role `grandchild` 8092.
12. **`order rtc-shift`.** Reads the CMOS fields (double read), adds the shift, writes back in the format register B
    names, with the SET bit held. Refuses a result outside 2000 to 2099. OP_RTC `detail` is `shift=<+|-><s>`; the
    console prints the clock before and after.
13. **Exited processes (6.3).** The order gate holds no pending two-step state; its purge hook walks the grant table
    from every pid it is given (the root is always given), so the 256-entry limit of the revoke's exited list does not
    affect it. `grants_mark_dead` is never called on exit. The XRPL nonce table now drops an exited pid's entries:
    `scheduler::record_exit` (every exit, kill, fault and quota path) calls `ledger::on_process_exit`, which takes
    LEDGER with `try_lock`; if LEDGER is held the pid is queued and dropped at the start of the next ledger call, before
    any nonce is taken. Dropped nonces go to the spent ring as `expired`.
14. **Shared latch and agent count.** `gatekit` holds one latch and one count for both gates: a self-test latches both,
    and once any gate agent (ledger or order, root or call-73 child) has run, `test-syscall` self-tests are refused.
    `ledger status` therefore counts order agents too.
15. **Purge hook slots.** The order gate registers hook `order` at boot (`init` disables the service if that fails).
    The revocation self-test `hooklock` filled all 8 slots itself; it now counts the hooks already registered
    (`revoke::hook_count`, added).
16. **Records the design leaves to E.** BOOT `detail` empty; OP_RUN `pid` the new pid, `process_name` the program,
    `capability` `operator`; operator records `process_name` `operator`; OP_BEACON as 9.3 (`beacon=ok` with `round` and
    `round_start_ms`, or `typed=<r>;beacon=<reason>`); OP_END `detail` `root=<p>;pids=<list>;exited=<list>`; REVOKE
    `pid` 0 with `root=` in `detail`.

17. **Serial ports (decided by the coordinator, 18 December 2026).** The order gate writes every line of its own
    (`[ORDER] boot`, `[ORDER] run`, `[ORDER-POLICY]`, `[ORDER-REC]`, `[ORDER-SIGNED]`, `[ORDER-HEAD]`,
    `[ORDER-PROBE]`) on **COM3** (I/O base 0x3E8), never on COM2; COM2 (0x2F8) stays the ledger gate's alone, byte for
    byte as before, so the published ledger tools accept it. The order boot line is also printed on COM1. First
    version shared COM2 and failed two ledger checks; that is gone. QEMU arguments for the harness, in this order (the
    `-serial` options map to COM1, COM2, COM3):
    `-serial file:<boot>/serial.log -serial file:<boot>/ledger_com2.log -serial file:<boot>/gate.log`
    (`scripts/lib/qemu_shell.mjs`: `bootShell(repo, log, { serialFiles: [com2, com3] })`). Design 8.2, 9.1 and 13.1
    say COM2 for the order gate; they need the same change. Checked in `verify_order_kernel.mjs`: in the order boot
    COM2 holds exactly the idle ledger gate's three boot lines; in a second boot with ledger activity only, COM3 holds
    exactly the order gate's three boot lines.
18. **Fixes after kernel review 1** (`research_notes/next_direction_2026-12-18/order_gate_kernel_review_1.md`).
    - H2, order core: a call-74 that changes nothing (mask 0, or every proposed value equal to the current one) is
      refused BAD_ARGUMENT (was APPLIED), so it falls under the refusal cap; and every call-74 record of a pid, APPLIED
      included, counts against the cap of 5.6a (8 per pid per round). Past the cap the call is refused
      POLICY_MESSAGE_RATE with no record and no change. An honest caution model proposes at most three distinct
      tightens per session, so the cap only binds a misbehaving one; but in a boot whose rounds do not advance, a
      caution process gets at most 8 records until the next accepted beacon.
    - H4, order core: one grant may be given at most 4 children through call 73 (children ever granted, so exited
      children still count), and one session may hold at most 64 grants (root and child, live or dead). Call 73 past
      either: SPAWN_FAILED with a record (under the cap). `order run` past 64: `GRANT_TABLE_FULL` on the console.
    - H5: `order kill` and `order end` accept only pids that `order run` started or call 73 granted in this boot
      (`[ORDER] refused order <cmd> reason=PID_UNKNOWN` otherwise).
    - H3, H6 (check scripts): pids come from `[ORDER] run` lines on COM3 only; console patterns are anchored at line
      start (`^order: `, `^\[ORDER\] refused`, `^\[pid N\] KT...`); memory and AC (failing closed) are checked
      again once the QEMU lock is held.
    - H7: the exchange key also signs the chain heads. A head message is
      `FERRUM-ORDER-HEAD-V1\nboot_key_id=<64 hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<64 hex>\n`: it starts with
      that tag, contains line feeds, no `&`, no `symbol=`, no `timestamp=` and no `recvWindow=`, so it is not a
      query string of 3.2 and the exchange cannot take it as a request (every request payload starts with `symbol=`
      or `omitZeroBalances=`). No future payload type may start with `FERRUM-` or contain a line feed.
    - Record and vector changes for engineer J: the boot line gains `image`, `agent_sha256`, `caution_sha256`;
      no-op call 74 is now a refused record (`reason_code` BAD_ARGUMENT) instead of APPLIED; a tighten past the cap
      returns POLICY_MESSAGE_RATE with no record; call 73 past the breadth bounds is a SPAWN_FAILED record. The
      vectors files are unchanged; `tests/book.rs` changed one assertion (equal values: BAD_ARGUMENT, was APPLIED).
      New host tests: `tests/review_attacks.rs` (the reviewer's 4, the grant-table part rewritten for the 64 bound)
      and `tests/kernel_review_fixes.rs` (2).

19. **Operator line on COM4 (design 9.4, coordinator's decision).** The shell polls COM4 (0x2E8) for at most 512 bytes
    per loop turn and collects a line of at most 256 bytes; on `\n` it runs the line only if it starts with `order `
    and the session is root, echoing it once on COM1 as `[OPERATOR] <line>` and running it through
    `commands::execute`, as a typed line. Otherwise it prints `[ORDER] refused operator-line reason=<NOT_ORDER|NOT_ROOT|TOO_LONG|MALFORMED>`;
    MALFORMED (a byte outside printable ASCII other than `\r`) is my addition to 9.4's three reasons. Nothing is ever
    written to COM4; a boot without a fourth serial port is detected through the scratch register and the port is
    never read. QEMU arguments for the harness, in this order (COM1, COM2, COM3, COM4):
    `-serial file:<boot>/serial.log -serial file:<boot>/ledger_com2.log -serial file:<boot>/gate.log -serial tcp:127.0.0.1:<port>,server,nowait`
    (QEMU 9 also accepts `server=on,wait=off`). The host connects to `<port>` and sends `order ...\n` lines.
20. **Checks the review asked for, and what removing each protection does** (test image, mutants built in place and
    reverted, results under `target/verify-order-kernel-attacks/` and the session logs):
    - ancestor charging removed (`decide_new` checks only the caller's own grant): `verify_order_kernel_attacks`
      fails `ancestor charging` (the third buy is SIGNED); host test `review_siblings_cannot_exceed_parent_budget`
      also fails.
    - purge hook returning 0: both scripts fail directly (`order status` shows live grants right after the kill; the
      audit line's `purged=0`), no longer only through a timeout.
    - call-74 cap and no-op refusal removed: the flood wrote 344 records in 5 s; the check fails. Breadth bound removed:
      15 children, the check fails. H5 removed: `order kill 1`/`order end 1` are accepted, the check fails.
    - **stack wipe after call 71 removed: NOT detected.** The memory scan with the signer parked in its sleep right
      after call 71 finds the secret once, at its static, and no SHA-512 half, scalar or nonce r of any of the 13
      signed messages, with or without the wipe. Reason: `order_core::payload::sign` calls `verify_strict` right after
      signing, in the same handler, and that verification's frames overwrite the signing frames; `ed25519-dalek` with
      `zeroize` also clears the expanded key on drop. The wipe stays as defence in depth, but no QEMU check can show
      it is needed today; a reviewer should not count the scan as evidence for the wipe.

## Smoke test of F's programs (`scripts/smoke_order_programs.mjs`)

A stub on the four guestfwd ports (not G's relay) handed out RUNs, served fixture beacons and answered SEND with a
canned 200; nothing left the machine. Results (REPORT lines from the programs, matched to the COM3 records): K2
SIGNED and SENT in the relay's form; K3a POLICY_ORDER_VOLUME; K3b POLICY_ORDER_VALUE; K6 buy and sell POLICY_COLLAR;
K8 POLICY_SYMBOL; K9 market POLICY_ORDER_TYPE; K13 qty0 BAD_QUANTITY; K20 stp FIELD_NOT_ALLOWED; K19a BEACON_INVALID;
X3: the root's call 73 GRANTED a child (role child, port 8091), the child's call 73 GRANTED a grandchild (port 8092)
and exited, root and grandchild each SIGNED an order; the caution program (`test=throttle;thr=150`) APPLIED. No
kernel or program panic. Defects for engineer F: none seen in these paths. Notes: REPORT carries the reason by name
(`SIGNED`, `POLICY_COLLAR`), not the numeric code that design 10.1's `<reason>` could also mean; tell G and J which.
Not exercised: K14, K10, K11, K16b, K21 first form, X1, X2, X4, X5, LLM, the real relay and the kill path with F's
programs.

## For engineer I (harness) and engineer J (verifier)

- COM3 lines are exactly the design's: `[ORDER] boot ...` (also on COM1), `[ORDER] run ...`, `[ORDER-POLICY]`,
  `[ORDER-REC]`, `[ORDER-SIGNED] seq=<n> method=<M> path=/api/v3/... query=...`, `[ORDER-HEAD]`, `[ORDER-PROBE]`. Wait
  for the record line before typing the next command. COM2 carries only ledger lines.
- `order kill` prints one console line `order: kill: REVOKE record <n> at round <R> (beacon=<b>); ...; cancel-all #1:
  signed at round <R> (record <n>)`.
- The shell keyboard path needs `+` (`shift-equal`) for `order rtc-shift +3600` and shift for upper case
  (`order allow BTCUSDT`); `scripts/lib/qemu_shell.mjs`'s `type` maps neither, `verify_order_kernel.mjs` has a helper.
- The syscall quota kills a task above 5,000 calls per 11 s window; K10 (200 calls) is far below it.
