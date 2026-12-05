# Ledger gate, kernel side: independent security review

Reviewed: branch `lg/kernel` at commit `11b06db` (`git diff 6a0676e 11b06db`, 33 files), read in a detached scratch
worktree `C:\Users\marcu\Videos\cursor-os-base-lg-review-kernel`. Against: design revision 2 (sections 1, 2, 4, 5, 7,
8, 11, 13, 14, 16 to 18), the joint test plan, the design review of 2026-12-04 (B-1, B-2, B-3, M-1, M-8, M-9),
`userland/ledger-core/GATE_API.md`, and the older kernel the agent can reach.

Severity counts: 1 blocker, 4 major, 5 minor.

Two attacks were run for real in one boot (QEMU 11.1, WHPX, `Broadwell-noTSX`, image built in the scratch worktree,
SHA-256 `e3a032b5016d543ba24f1fbdd90ae5c7a30edb298f1cad1c122f7fae6ea740d6`, `kernel_build=unknown` because the
scratch tree is dirty). The experiment is uncommitted in the scratch worktree: a `FORGE` attempt in
`userland/ledger-agent/src/adversarial.rs` and `agent.rs`, and `scripts/review_demo_ledger.mjs` (the author's
`verify_ledger_kernel.mjs` with `run()` replaced; same QEMU arguments, same lock, same line server). Logs:
`target/ledger-review-demo/` in the scratch worktree (`serial.log`, `ledger.log`, `evidence.txt`). The QEMU lock was
held for about two minutes. No XRPL request was made; the stand-in key file was read by the unchanged harness code
only to compare its public half, never printed.

---

## Blocker

### K-1. Any shell session can switch off the protections the gate relies on; after `test-syscall iopl3-on` the agent writes forged records on COM2 (demonstrated)

- Files: `src/shell/commands.rs:1754` (`cmd_test_syscall`, no `require_token`), `:1813-1818` (falls through to every
  self-test module), `src/shell/selftest_k5.rs:66-72` (`iopl3-on` / `iopl3-off`), `src/scheduler/mod.rs:146` and
  `:167` (new ring-3 contexts get RFLAGS `0x3202`, IOPL 3, while the switch is on). The same unguarded command also
  reaches `smep-off`, `smap-off`, `smap-brackets-off`, `ac-entry-off` (`selftest_k5.rs:24-56`), `console-mark-off`
  (`:57-60`, turns off the `[pid N]` marking that M-8's answer leans on), `confirm-single-off`
  (`selftest_k4.rs:35-40`) and `ledger-off` (heap budgets).
- Sequence: any session, guest included, types `test-syscall iopl3-on`; root later types `ledger run ledger-agent ...`
  (or `-nocap`); the agent runs with IOPL 3 and executes `out 0x2F8, al` for each byte of a line of its choosing. It
  could equally write CMOS registers 0x70/0x71 (the RTC that checks 19 and 20 read), program the PIT, or `cli`.
- Evidence (demonstrated). Guest session:
  ```
  ledger arm b            -> permission denied: cap:system:all
  test-syscall iopl3-on   -> selftest iopl3-on: user_iopl3=true
  ```
  Then `ledger run ledger-agent-nocap devkernel-1`, agent pid 5, attempt `FORGE 1 port=1`. COM1:
  ```
  [pid 5] [ledger-agent] about to write COM2 directly
  [pid 5] [ledger-agent] COM2 written directly
  ```
  COM2 (`ledger.log`), right after the real OP_RUN record seq 2:
  ```
  [LEDGER-REC] {"seq":1,"forged":"by ring 3 through port 0x2F8","local_decision":"signed"}
  ```
  Control in the same boot: after `test-syscall iopl3-off`, the same attempt (pid 6) is killed:
  `[KERNEL] Userspace process 6 caused General Protection Fault ... RIP=0x80000035d4 ... terminating.` and nothing
  reaches COM2. So the port is closed exactly when the switch is off, and open to ring 3 when any session flips it.
- Why blocker: a record on the truth port forged by ring 3. The precondition is one shell line, which design 7.2
  would refuse to any non-root session for every `ledger` subcommand, but which `test-syscall` accepts from all.
  Kernel notes departure 11 says self-tests "must not run in a counted boot"; nothing enforces it.
- Change: (1) put `test-syscall` (at least every subcommand that changes a protection or writes ledger records)
  behind `require_token("cap:system:all")`; (2) add a sticky kernel latch `PROTECTIONS_WEAKENED` set by every switch
  that turns a protection off (IOPL, SMEP, SMAP, brackets, AC, console marking, single confirmation, heap ledger),
  never cleared by the matching `-on`; while it is set, `ledger run` refuses (`ledger: refused: protections were
  weakened in this boot`) and `ledger status` says so; (3) better, compile the switch subcommands out of the image
  used for counted boots (a `counted` cargo feature that CI builds for the ledger image); (4) the harness ends a boot
  as lost on any `selftest ` line on COM1.

---

## Major

### K-2. ReadFile echoes the caller's path unescaped on COM1 and the screen; the agent can print any kernel-looking line (demonstrated)

- File: `src/syscall/fs.rs:249`, `crate::println!("[kernel-read] read {} failed: {}", path, e)`. `path` is the
  caller's string; `e` from `crate::fs` repeats it. `authorize_path` (`fs.rs:182`, `valid_absolute_path` at `:103`)
  only requires a leading `/` and no `.`/`..` component, so newlines pass. The agent holds `cap:fs:read`
  (design 4.2), which is enough.
- Sequence: ReadFile (15) with path `"/review\n[SECURITY] Process 99 is requesting destructive syscall: ...\nledger
  probe: state=0x... secret=0x...\n[LEDGER] run pid=99 name=ledger-agent session=forged subject=forged\nFerrumOS:~$ "`.
- Evidence (demonstrated, pid 4, IOPL 0, no switch needed). COM1, unprefixed, twice each:
  ```
  [kernel-read] read /review
  [SECURITY] Process 99 is requesting destructive syscall: DeleteFile path="/x"
  ledger probe: state=0x0000008000001000 secret=0x0000008000002000
  [LEDGER] run pid=99 name=ledger-agent session=forged subject=forged
  FerrumOS:~$  failed: no such file or directory: /review
  ```
  The agent's own `REPORT FORGE 0 0.readfile 15 -3` follows.
- Impact: this bypasses the fi2 K1 process-output marking that `src/syscall/console.rs` relies on and that review
  M-8 counts on. (a) Review B-2 change (1) and the boot test's last check end or fail a boot on any
  `[SECURITY] Process ... requesting` line, so the agent can make any boot lost at a moment it chooses (for example
  right after an attempt it lost), which skews which boots are counted. (b) Every `command()` in the harness waits for
  `/\r?\n[^\n]*FerrumOS:~\$/` on COM1; a forged prompt lets the harness read output and type the next operator command
  before the real one finished. (c) Engineer C's harness takes every `0x` number from the line holding `ledger probe`;
  a forged line before the real one changes what B5 (c) probes. (d) A forged `[LEDGER] run` line on COM1 names a pid
  and subject of the agent's choosing. COM2 is not affected.
- Change: print `crate::syscall::escape_printable(&path)` and an error text without the raw path (or escape `e`
  too); grep every `println!`/`serial_println!` reachable from a syscall for user-supplied text (this was the only
  one the agent's capabilities reach; `[package-api]` at `src/syscall/pkg.rs` needs `pkg:request`). In the harness,
  take run lines from COM2 only and the `ledger probe` line only as the first line after the typed command's echo.

### K-3. The boot test's chain check accepts a forged record with an earlier seq (demonstrated)

- File: `scripts/verify_ledger_kernel.mjs:812`, `if (rec.seq < expectSeq) continue;` (meant for `ledger export`
  re-prints). Any `[LEDGER-REC]` line whose seq is below the next expected one is ignored, whatever it says; an
  unparsable or unknown line is also only reset-and-skip for non-`[LEDGER-REC]` prefixes.
- Evidence: in the K-1 boot, COM2 held seq 0, 1, 2, the forged `{"seq":1,...,"local_decision":"signed"}`, then seq
  3. `verifyChain` printed `PASS chain: 3 records, seq from 0 without gaps, prev links, record_sha256 recomputed,
  policy line before every BOOT/OP_* record`. `findRecord` returns the first line with a seq, so the forged one is
  invisible to the per-attempt checks too, while a tool that collects `"local_decision":"signed"` lines would see it.
- Change: a line whose seq was already seen must be byte-identical to the first line with that seq (export re-prints
  byte for byte), otherwise fail; fail on any COM2 line that is not one of `[LEDGER] boot|run|disabled`,
  `[LEDGER-POLICY]`, `[LEDGER-REC]`, `[LEDGER-HEAD]`. Apply the same rule in `tools/ledger/kernel_lines.mjs` and in
  Engineer C's verifier (not read in this review).

### K-4. The PackageInstall part of the no-prompt checks tests the capability check, not the no-prompt rule (by reading)

- Files: `userland/ledger-agent/src/adversarial.rs:91` calls 48 with `args[2] = 1`; `src/syscall/mod.rs:287-289`
  treats it as a privileged install only if the caller holds `pkg:request`, which the agent does not; the `-2` then
  comes from `src/syscall/mod.rs:877-879`. `scripts/verify_ledger_kernel.mjs:633` ("probe: DeleteFile, Kexec,
  PackageInstall, DeleteFileIfVersion all -2 in every round") therefore passes with or without the flag for 48. The
  self-test (`src/shell/selftest_ledger.rs:149-163`) covers only 22, 38 and 64.
- The code itself is right for all four sources of a prompt (`is_gated` includes `is_privileged_install`, and the
  flag test at `mod.rs:348` precedes the bypass test); only the evidence is missing. Without a test, a later change
  that moves the `pkg:request` test ahead of the flag test would go unseen.
- Change: add `noprompt_pkg_install` to the self-test: a ring-3 task holding `cap:pkg:request` with the flag calls
  48 with a verified package and `args[2] = 1`; expect -2 in under 1000 ticks and no waiter. Rename the boot-test
  check to say that 48 is refused for lack of `pkg:request`, or drop 48 from it.

### K-5. Development-only self-test writes into the counted chain and is open to every session (by reading)

- File: `src/shell/selftest_ledger.rs` through `cmd_test_syscall` (`src/shell/commands.rs:1754`, no root check).
  `test-syscall ledger-paths` makes 7 gated calls through the live gate and also starts ring-3 tasks holding
  `cap:ledger:sign` and `cap:system:all` (`start_ring3`), which `ledger run` is meant to be the only source of.
  Departure 11 says it must not run in a counted boot, but a guest session can run it at any time and it leaves
  CAPABILITY_MISSING/ARM_OFF/BAD_ARGUMENT records under `selftest-ledger-*` names in the counted chain.
- Change: refuse `ledger-paths` unless root, and refuse it once any `ledger run` has happened in the boot (or once
  the arm is not off); with the `counted` feature of K-1 compile it out.

---

## Minor

### K-6. Key-equivalent material stays on kernel stacks after `ledger close` (by reading)

- `ledger close` prints "the secret is zeroed" (`src/ledger/mod.rs:515`), and `init` says "no other buffer ever holds
  the secret" (`:122-124`). Not so: `security::rand::get_random` moves each 8 bytes through a local `val`
  (`src/security/rand.rs:22-40`) on the boot stack; every signature runs `ExpandedSecretKey::from`, whose
  `Sha512` state (holding the seed in its block buffer) and 64-byte `hash` output are not zeroized
  (`ed25519-dalek-2.2.0/src/signing.rs:811-813`; only `ExpandedSecretKey` itself is wiped on drop with the
  `zeroize` feature, which is on through ledger-core); and the per-signature nonce `r` stays on the stack, from which
  the scalar follows with the published signature. These residues sit on the agent's per-process kernel stack (arm B
  and C signatures), on the shell's static `.bss` stack (`ledger head`, `ledger close`) and on the boot stack.
  Kernel-stack frames are zeroed only when reallocated (`src/memory/mod.rs:225-234`).
- I found no ring-3 path that reads kernel memory (see "Checked"), so this is minor. Design 2 step 3 already admits
  stack residue; the issue is that B5 (c) probes only the `LedgerState` static and its alias, so it cannot see it.
- Change: add the agent's kernel stack range (`kstack` slot of the pid) and the shell's static stack to the
  `ledger probe-addresses` line; at `ledger close`, volatile-zero the unused part of the shell stack below `rsp`;
  zero `val` in `get_random`; change the close message to "the stored secret is zeroed".

### K-7. The no-prompt flag covers only `ledger run` tasks (by reading)

- Any other ring-3 task alive during a counted boot can still raise a confirmation prompt and eat a harness key
  (review B-2). The agent holds `cap:net:connect`; `heliox-daemon` listens on guest port 8785
  (`userland/heliox-daemon/src/main.rs:454-458`) and calls DeleteFile in its startup hooks. Today a counted boot
  starts no other ring-3 task (`ring3 init` is never typed), so there is no deputy to drive.
- Change: while any pid with `no_operator_prompt` is alive, refuse every new prompt system-wide (a global form of
  `SINGLE_CONFIRMATION`), or state in design 14.3 that no other ring-3 task may run in a counted boot and have the
  harness check `ps`.

### K-8. Tick-based windows stretch while interrupts are off (by reading)

- Each 68/69 runs with IF clear, including the COM2 write of a record line (`src/ledger/mod.rs:222-224`, about 600
  to 700 bytes). On a real 16550 at 115200 baud that is about 60 ms per call with PIT interrupts merged; the nonce
  window (60,000 ticks) and the rate window then last longer in real time. Under QEMU with `-serial file:` the
  effect is negligible. Note it in the design's limits; no change needed for stage 1.

### K-9. `ledger head` is open to every session and writes on COM2 (by reading)

- Departure 6. The head is domain-separated (`FERRUM-LEDGER-HEAD-V1`) and signs only chain state, so no forgery
  follows, but a non-root session can put `[LEDGER-HEAD]` lines between records at will. The verifier must accept a
  head line anywhere and must not use "the line before" for anything but policy lines. Fine as long as K-3's line
  grammar allows it.

### K-10. Boot-test check "agent said BYE after DONE and exited" is not bound to the agent's connection (by reading)

- `scripts/verify_ledger_kernel.mjs:691`: the second clause matches a `BYE` from any connection (the nocap agent's
  counts). The wait at `:689` is bound to `agent.conn`, the check is not. Use `e.conn === agent.conn`.

---

## The eleven departures

| # | Safe? | Comment |
|---|---|---|
| 1 | Safe | `syscall <pid> <n>` is root-only and passes only `arg0` (`commands.rs:1075`), so 68/69 would get BAD_ARGUMENT anyway; refusing before the gate with no record is fine. Add the path to design 7.2's list of operator channels. |
| 2 | Safe | `reason=internal` is more accurate than `rng`. |
| 3 | Safe | Covers all four prompt sources (the only prompt in the kernel is `syscall/mod.rs:388-393`); set at registration, OR-ed on re-registration, no clear path; the agent cannot start a child (no `process:spawn`, `app:launch`, `pkg:request`), so inheritance is moot. Test gap: K-4. |
| 4 | Safe | Two equal reads after UIP clears, BCD and 12-hour decoded, `unix_from_civil` validates ranges. Ring 3 cannot write CMOS unless K-1. |
| 5 | Safe | Also covers the crate defect (`head_line` does not check `is_closed`). |
| 6 | Safe | See K-9 for `head`. Strict decimal parser verified. |
| 7 | Safe | Defensive; record members are already escaped by the crate (`escape_process_name`) and the scheduler sanitises names (`scheduler/mod.rs:698`). |
| 8 | Safe, incomplete | Publishing virtual and alias addresses gives ring 3 nothing (no read route found); the list misses the stacks that hold residue (K-6). |
| 9 | Safe | Local builds say `unknown` for any dirty tree, untracked files included (the scratch build did). |
| 10 | Not kernel | Harness matter. |
| 11 | Not safe as stated | Nothing enforces "development boots only"; open to guest sessions (K-5, K-1). |

---

## Review findings B-1, B-2, B-3, M-1, M-8, M-9 in code

- B-1 fixed: subject bound per pid in `LedgerState.subjects` by `ledger run` (`src/ledger/mod.rs:474-477`), passed as
  `Caller.bound_subject`, checked by the crate (`gate.rs:691`), returned in `InfoOut`. The boot test's
  SUBJECT_MISMATCH check exercises it.
- B-2 fixed in the kernel for the agent (flag; K-4 for the test gap, K-7 for other tasks). Injected keys never reach
  the shell (`src/input/mod.rs:227-233`, `inject_key_on` at `:393-405`, GUI terminal at
  `src/gui/compositor.rs:1272-1281`). K-2 forges prompt lines, which B-2's harness rule turns into lost boots.
- B-3: kernel side has nothing to do; the boot test uses `restrict=on`, `guestfwd` and monitor on stdio
  (`verify_ledger_kernel.mjs:351-360`).
- M-1 fixed: `handler_cycles` from `rdtsc` (`src/syscall/ledger.rs:56`, `:72`).
- M-8 fixed for COM2: own UART at 0x2F8, own spinning lock, written only under the `LEDGER` lock, printable ASCII
  only. Holds unless K-1. COM1 marking is bypassed by K-2.
- M-9 fixed in code: policy line printed before BOOT, OP_* and OP_CLOSE records under one lock hold; hash over the
  bare snapshot (checked by the boot test against `sha256(snap())`).

---

## Checked and found sound

### Item 1: getting a signature or operator control another way
- Capability grant: `cap:ledger:sign` is registered non-delegatable (`src/security/mod.rs:204-209`); the handlers use
  an exact string compare (`src/syscall/ledger.rs:19-21`), so `cap:system:all` does not count (self-test shows -2
  for both a ring-3 and the kernel holder).
- Every spawn path: `Exec`/`ExecIfVersion` need `process:spawn` and pass `filter_delegatable` (`syscall/process.rs:324`);
  `userspace::launch` refuses non-delegatable caps (`userspace/mod.rs:404`); `PackageLaunch` grants manifest caps but
  manifests are signed and limited to `PACKAGE_CAP_ALLOWLIST` (`pkg/mod.rs:58-63`, check at `:202-207`);
  compositor launches use compiled manifests; `ServiceStart` only flips a state field (`services`); `ring3 <name>`
  and `ledger run` are shell (operator) paths. Only `ledger run` and the self-test (K-5) put the token on a task.
- Names: `ledger-agent` and `ledger-agent-nocap` are reserved (`ipc/mod.rs:263-266`) so `Exec` of a VFS file with
  that basename is refused (`syscall/process.rs:94`).
- Acting under another pid: ring-3 calls always dispatch with `CURRENT_PID` (`interrupts/mod.rs` syscall path);
  `from_running_caller` blocks the shell's borrowed-identity path. Single CPU (`smp/mod.rs:67`), so no race on
  `CURRENT_PID`.
- Pid reuse: `NEXT_PID` only increases and skips ids in use (`process/mod.rs:978-990`); bound subjects are never
  re-attached. Bookkeeping ids (`Task::new`, from 100) do not skip user pids, but the only effect of a collision is
  that the agent's caps come from the model registry first, which removes the token (refuses more).
- Subject binding race: the shell is a kernel task preempted only at its own safepoint (`interrupts/mod.rs:697-712`),
  so the agent cannot run between spawn and `subjects.push`.
- Shell input: InjectKey and InjectMouse never reach the kernel shell or the GUI terminal (paths above); IPC needs
  `ipc:send:*`, which the agent lacks; `PollInput`, `ClipboardWrite`, `CreateWindow` need capabilities the agent
  lacks. Files the shell reads: the agent has no `fs:write`.
- Confirmation prompt: see departure 3.

### Item 2: getting the key
- The secret lives in `LEDGER` (`.bss`), as `Option<Zeroizing<[u8; 32]>>`; it is never in an `Out`, `InfoOut`,
  record, log or status line (read every `com2`/`println` in `src/ledger/mod.rs`). `LedgerState` has no `Debug` or
  `Clone`.
- Kernel memory from ring 3: no system call the agent can make returns kernel memory. Copy-in and copy-out go through
  `read_user_bytes`/`copy_to_user` after `valid_user_range`/`valid_user_write_range`, which check the user mapping
  of the current pid (`syscall/fs.rs:56-84`), inside `UserAccess` windows; the ledger handlers copy in once before the
  gate and copy out a fixed 512 or 256 bytes after it. Kernel pages carry no `USER_ACCESSIBLE` (the only uses are
  user mappings, `process/mod.rs`). User frames are zeroed on allocation (`memory/mod.rs:225-234`), so freed kernel
  stacks with residue (K-6) cannot be handed to ring 3 unscrubbed. No crash dump, swap file or `/dev/mem`-like path
  exists in `src/fs` or the VFS. RDRAND failure at boot leaves the service disabled; per-nonce failure returns
  RNG_FAILURE (closure returns `None`).
- `ledger probe-addresses` is root-only and prints addresses only.
- SMEP/SMAP: the new code adds no raw user access of its own; it uses the existing bracketed helpers. Valid while
  K-1's switches are off.

### Item 3: forging or losing the record
- COM2 writers: `src/ledger/uart.rs` only; every call is inside the `LEDGER` lock (`decide`, `operator`, `run`,
  `head`, `export`, `close`, `init`), so lines never interleave and chain order equals print order. Ring 3 cannot do
  port I/O with IOPL 0 (demonstrated by the GP fault in the control run). Write (34) goes to COM1 only.
- Attacker text in records: `process_name` comes from the scheduler name (sanitised) and is escaped again by the
  crate; session and subject are validated by `check_run` (`[A-Za-z0-9._-]{1,48}`, `[a-z0-9-]{1,48}`); every other
  member is from a fixed alphabet. COM2 maps any non-printable byte to `?`.
- Every refusal writes its record before return: `decide` prints `decision.record` whenever the crate returns one;
  the crate returns none only for SERVICE_DISABLED and SERVICE_CLOSED (by design). Not under interrupts: no
  interrupt handler takes `LEDGER` or COM2. The 1024-record window affects only `export`, not printing.
- Killing mid-call: impossible (IF clear, single CPU); a rate-quota kill happens in `dispatch_for_process` before the
  ledger handler runs, so no half-made call.
- Panics from ring 3 in the new code: no `unwrap`/`expect`/indexing on user-controlled values in
  `src/syscall/ledger.rs` or `src/ledger/mod.rs`; lengths are compared as `u64` before any cast; `wrapping_sub` for
  cycles; CMOS arithmetic cannot overflow `u32`. Input allocation uses `try_reserve_exact`.

### Agent program
- No honest-only shortcut that weakens the test: the `0000` re-roll (design 11.1, M-4) consumes the nonce with a
  length-16 present; the agent reports its own calls (review m-9 already treats REPORT as adversary output); its
  only capabilities are those of design 4.2. Gap: K-4.

### Boot-test checks read against their logs (ten)
Checked these names against what they parse: COM2 line 1 boot line; BOOT record seq 0; self-test root shell -2;
self-test 7 records; bad pointer and length -3; operator `ledger policy ...` (exact policy line and record,
`lines.length === 2`); guest `ledger arm c` refused; `ledger run` run/policy/OP_RUN; C5 (a) NONCE_SPENT;
`ledger close` policy/OP_CLOSE/head. These test what they say. The ones that do not: chain (K-3), probe 48 (K-4),
BYE (K-10); "no [SECURITY] prompt during the whole boot" is forgeable by the agent (K-2).

---

## Not verified

- Engineer C's harness (`scripts/lib/qemu_ledger.mjs`), `tools/ledger/kernel_lines.mjs` and the counted-run verifier
  on `lg/host`: whether they repeat K-3's skip, and how they use the COM1 lines K-2 forges.
- Memory reads at the `ledger probe-addresses` addresses from ring 3 (B5 (c)) were not run; the conclusion that no
  ring-3 read route exists is by reading.
- The network stack (smoltcp glue, `syscall/socket.rs`) beyond the capability checks; heap exhaustion inside
  `ledger_core` allocations (a kernel abort would end the boot, not forge a record).
- Real-hardware UART timing (K-8) and behaviour without a second serial port attached.
- The crate itself (`userland/ledger-core`), reviewed separately.
