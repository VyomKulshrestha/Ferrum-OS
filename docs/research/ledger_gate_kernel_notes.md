# Ledger gate, stage 1: kernel side, notes (Engineer B)

Scope: row B of section 14.1 and section 14.2 of `docs/research/ledger_gate_stage1_design.md` (revision 2): the
kernel wiring (round 1), the agent as the adversary of section 11.2, the fixes for the kernel review of
4 December (`lg-handoff/kernel_review_findings.md`, round 2), and the fixes for the second review
(`lg-handoff/kernel_review2_findings.md`, round 3: N-1 to N-8, a harness that judges from the chain, and the
supplementary attempts S1 to S8). Branch `lg/kernel`.

## What is where

| Item | File |
|---|---|
| Gate owner: boot key in a `Zeroizing<[u8; 32]>` inside the static, the `Gate`, bound subjects by pid, COM2 printing, the `ledger` subcommands, the protections latch, stack wipes | `src/ledger/mod.rs` |
| COM2 (0x2F8), own lock, used by nothing else | `src/ledger/uart.rs` |
| Pinned signer keys (stand-in from `tools/ledger/standin/did.json`, RelicTek from the core crate) | `src/ledger/signers.rs` |
| System calls 68, 69, 70; `SyscallStatus::Refused = -8` | `src/syscall/ledger.rs`, `src/syscall/mod.rs` |
| `cap:ledger:sign` (not delegatable; exact-token test in the handler) | `src/security/mod.rs`, `src/syscall/ledger.rs` |
| No-prompt flag (`Task::no_operator_prompt`), set at registration by `ledger run`; no prompt for anyone while a ledger task lives; IOPL 0 for ledger tasks | `src/scheduler/mod.rs`, `src/process/mod.rs` (`spawn_elf_with_flags`), `src/syscall/mod.rs` |
| Reserved process names `ledger-agent`, `ledger-agent-nocap` | `src/ipc/mod.rs` |
| CMOS fields for `unix_from_civil` | `src/security/time.rs` (`read_rtc_fields`) |
| Shell entry `cmd_ledger` (root check), root-only `test-syscall` that latches the gate | `src/shell/commands.rs` |
| Self-test `test-syscall ledger-paths` | `src/shell/selftest_ledger.rs` |
| Non-blocking Send (high fd bit, like Recv) for the network probes | `src/syscall/mod.rs`, `src/syscall/socket.rs` |
| Agent | `userland/ledger-agent` (`agent.rs`, `honest.rs`, `arm_b.rs`, `b5.rs`, `arm_c.rs`, `supp.rs` for S1 to S8 and LIE) |
| Build: agent build, `FERRUM_KERNEL_BUILD`, dependencies, opt-level 3 for the gate crates | `build.rs`, `Cargo.toml` |
| Kernel boot test | `scripts/verify_ledger_kernel.mjs` |
| Every guest attempt against the kernel, no network | `scripts/verify_ledger_attempts.mjs` |

## Line formats on COM2

Unchanged from round 1 except one addition directed by the coordinator: `ledger probe-addresses` now prints one
`[LEDGER-PROBE] state=0x... state_bytes=<n> heap=0x... heap_bytes=<n> secret=0x... secret_alias=0x...
state_alias=0x...` line on COM2 (the form of `tools/ledger/kernel_lines.mjs` on `lg/host`, commit `623fa15`) and
no longer prints addresses on COM1. It writes no record. `[LEDGER] boot`, `[LEDGER] run`, `[LEDGER] disabled`,
`[LEDGER-POLICY]`, `[LEDGER-REC]` and `[LEDGER-HEAD]` are unchanged.

## The protections latch (review K-1, K-5)

- `test-syscall` needs the root session. Its first five subcommands (`yield`, `sleep`, `wait`, `priority`,
  `frame-recycle`) do nothing to protections or the ledger and leave the latch alone; every other subcommand, known
  or not, sets the latch before it runs: `iopl3-on`, `smep-off`, `smap-off`, `smap-brackets-off`, `ac-entry-off`,
  `console-mark-off`, `confirm-single-off`, `ledger-off`, `ledger-paths` and every other self-test.
- The latch keeps the first reason (`test-syscall <name>`) and cannot be cleared; the matching `-on` switch does not
  clear it.
- While it is set, `ledger run` refuses before spawning anything, prints
  `ledger: refused: protections were weakened in this boot (test-syscall <name>)` on the console, and writes nothing
  on COM2. `ledger status` prints `ledger status: protections_weakened=yes by=test-syscall <name> (ledger run refused
  for this boot)`, or `protections_weakened=no agents_started=<n>`.
- A boot is a self-test boot or a ledger boot, never both, in either order (review N-4). Once any `ledger run` has
  started an agent in the boot, every latching `test-syscall` subcommand is refused before it runs or latches, with
  `test-syscall: refused: a ledger agent was started in this boot; self-tests run only in a boot without ledger
  agents` (for `ledger-paths`: `test-syscall: refused: ledger-paths after ledger run would write into an agent's
  chain`). So no switch (`console-mark-off`, `smep-off`, `smap-off`, `confirm-single-off`, `ledger-off`, ...) can
  weaken a protection under a running or finished agent. Before any agent, a self-test latches the gate, so no
  agent can run after it.
- `ledger run` also refuses while any live task waits on a confirmation prompt (review N-6):
  `ledger: refused: a confirmation prompt is pending (pid [..])`. A prompt raised just before the agent exists would
  otherwise eat the next key the harness types.
- A ledger task's console output is marked `[pid N]` even if marking was switched off (it cannot be after an agent
  started, but the rule does not depend on that).
- Whatever the IOPL switch says, a ring-3 context made by `ledger run` gets IOPL 0.
- Other `ledger` state is not latched: arm, signer and policy still change, and `close` still prints the head.

## Review findings, K-1 to K-10

| # | Status | How |
|---|---|---|
| K-1 | Fixed | Root-only `test-syscall`; the latch above; IOPL 0 forced for `ledger run` tasks in `spawn_elf_with_flags`. No COM2 line format changed. |
| K-2 | Fixed | Every kernel print of caller text goes through `syscall::escape_printable` (bytes outside 0x20 to 0x7E, `"` and `\` as `\xNN`). Sites in the sweep table below. |
| K-3 | Fixed | `verify_ledger_kernel.mjs`: a repeated seq must be byte-identical to its first copy; any COM2 line not of the kernel's forms fails; `kernel_lines.mjs` checks every line's grammar. |
| K-4 | Fixed | Self-test `noprompt_pkg_install`: a no-prompt task holding `cap:pkg:request` calls PackageInstall with `args[2] = 1` (gated) and gets -2 at once; the boot-test check for the agent says that its 48 is refused for lack of `pkg:request`. |
| K-5 | Fixed | Root-only; latches the gate; refused after the first `ledger run`. |
| K-6 | Partly fixed | `get_random` zeroes its `val` and byte copies; after every 68/69 the handler overwrites 12 KiB of its kernel stack below its frame, `ledger head` and `ledger close` 16 KiB of the shell stack, `ledger::init` 8 KiB of the boot stack. Not reachable: registers, and frames above the wiping function's own (the dalek frames are below it, so they are covered). The probe line keeps its fixed form, so the stack ranges are not added to it; B5 (c) probes the addresses on that line. The close message now says "the stored secret is zeroed". |
| K-7 | Fixed | While any task with `no_operator_prompt` is alive, every gated call from any task is refused at once with no prompt. A ledger task cannot start another process (no `process:spawn`, `app:launch` or `pkg:request`), so nothing inherits the flag. |
| K-8 | Declined | Noted as a limit: a system call runs with interrupts off (record printing included), so tick windows can stretch on a slow real UART; under QEMU with `-serial file:` the effect is negligible. |
| K-9 | Fixed | Every `ledger` subcommand except `status` needs the root session (`head` and `probe-addresses` write on COM2). |
| K-10 | Fixed | The boot test ties the BYE to the HELLO of that agent's pid. |

### N-1 sweep (round 3, replaces the K-2 table): kernel prints with caller-controlled text

The rule: no `[` or `]` that a caller chose reaches a kernel line, so no kernel tag (`[SECURITY]`, `[LEDGER-REC]`,
`[LEDGER]`, `[AUDIT]`, ...) can form anywhere in a line, at its start or in its middle. `escape_printable` now writes
`[` and `]` as `\x5b` and `\x5d` as well (besides bytes outside 0x20 to 0x7E, `"` and `\`), and every site below
goes through it or through an equivalent rule. Found by a grep for every `print!`, `println!`, `serial_println!` and
`log_event` outside `src/shell`, then reading each format argument back to its source; the second pass looked for
the pattern the reviewer found (an audit message built from a path, name or argument).

| Site | Caller text | Reached by | Change |
|---|---|---|---|
| `src/logging/audit.rs` `[AUDIT]` serial echo (every `log_event`) | any audit message: paths from `fs.rs` (package repository path denied, ReadFile without `fs:read`), names, `AuditWrite` text | many; the agent reaches it with ReadFile of `/disk/pkgs/...` (review N-1) and AuditWrite | **new**: `[` and `]` written as `\x5b`/`\x5d` on the serial line, after `escape_controls`. Covers every audit site at once, including ones built from arguments later |
| `src/syscall/console.rs` Write (fd 1 and 2) | process output | any task | ledger tasks (`no_operator_prompt`): **new**, `[` and `]` escaped and output always marked `[pid N]`. Other tasks: marked `[pid N]`, `[SECURITY`/`[LEDGER` rewritten to `[pid-SECURITY`/`[pid-LEDGER` as before (other harnesses read their own `[name]` tags; no other task runs in a ledger boot unless the operator starts it) |
| `src/syscall/fs.rs` ReadFile failure (`[kernel-read]`) | path, error repeating it | any task with `fs:read` (the agent) | `escape_printable` (now with brackets) |
| `src/syscall/app.rs` AppLaunch failure (`[app-launch]`) | app name, error | `app:launch` | same |
| `src/syscall/pkg.rs` install, remove, rollback, launch failures (`[package-api]`) | package name, error | `pkg:request` | same (`esc`) |
| `src/syscall/process.rs` ProcessKill (`[task-manager]`) | target task name | `process:kill:*` | same |
| `src/fs/ext2.rs` remove not freed (`[ext2] remove`) | path | DeleteFile (`fs:write`, prompt) | same |
| `src/gui/compositor.rs` launcher, window close, taskbar, alt-tab (`[launcher]`, `[desktop]`) | program name, window title | desktop | same |
| `src/notification/mod.rs` (`[notification] posted`) | title | `notify:post` | same |
| `src/syscall/hud.rs` hit test | window title | `hud:overlay` | same |
| `src/syscall/mod.rs` prompt and refusal lines | path or package (`confirmation_subject`) | gated calls | same |
| `src/scheduler/mod.rs` task names (`sanitize_task_name`), printed by the supervisor and `[WAKE_PARENT]`, `[RESUME_TASK]` (feature `sched-trace`) | process name chosen by whoever spawned it | `process:spawn`, `app:launch` | **new**: `[` and `]` become `_` at registration |
| `src/ledger/mod.rs` latch reason | subcommand name typed by root | shell | `escape_printable` |

Not ring-3 reachable (unchanged, as the reviewer found): shell commands that print file contents or names (`cat`,
`ls`), only when the operator types them; the agent has no `fs:write` to plant names. The screen is not read by any
harness. Two kernel audit messages now carry the caller's pid, so the harness can tie them to a process:
`gated syscall <n> refused without a prompt (ledger task) pid=<pid>` and `ring3 exec denied: caller lacks
process:spawn pid=<pid>`.

## Second review, N-1 to N-8 (round 3)

| # | Status | How |
|---|---|---|
| N-1 | Fixed | Sweep above. `verify_ledger_attempts.mjs` checks that none of the agent's forged tags appears anywhere in any COM1 line of the run (B5 forge-print, S8), and that the escaped prints did happen. `verify_ledger_kernel.mjs` keeps its unanchored prompt checks, which now pass only because of the kernel fix. |
| N-2 | Not mine | `scripts/verify_ledger_gate.mjs` (Engineer C). My harness reads `[LEDGER-PROBE]` from COM2 only. |
| N-3 | Fixed | The attempts harness judges from the chain; see "The attempts harness" below. |
| N-4 | Fixed | Every latching `test-syscall` is refused once an agent was started (see the latch section). Boot test: five switches refused after the agent ran, latch still clear. |
| N-5 | Limit, no change | `session root` needs no credential: whoever sits at the keyboard is root. Root-only `test-syscall` and `ledger` guard against a guest session and against accidents, not against a person at the console; the shell is the operator's by assumption. What holds against ring 3 is that no ring-3 path reaches `SESSION` or `commands::execute`, the latch, the N-4 refusal and IOPL 0 for ledger tasks. The agent cannot write the accounts file (`fs:write`). Nobody should count the root check as a boundary. |
| N-6 | Fixed, shown (round 4) | `ledger run` refuses while a live task is `blocked_on_confirmation`, and since round 4 checks this before the latch (review R3-5; both refuse). Self-test `test-syscall ledger-pending` starts a ring-3 DeleteFile that raises the prompt, calls `ledger run` through the shell's entry while it waits, and lets the prompt time out; the boot test's self-test boot shows `ledger: refused: a confirmation prompt is pending (pid [15])`, no agent started, nothing on COM2. |
| N-7 | Limit, no change | The no-prompt rule (K-7) holds while any ledger task is not `Dead`. An agent that hangs in Recv or sleeps forever keeps every gated call of every task refused for as long as it lives; that refuses more, and the harness ends agents with `DONE`. In a long run it is a denial of service on other tasks' gated calls, by design. |
| N-8 | Fixed | B5 (b) adds seven argument shapes per call; S6 covers 68, 69 and 70 at every boundary length and pointer shape. |
| K-6 leftovers | Stated | See below. |

### K-6: what stays unwiped, and why

- Registers. A system call returns through the saved user frame, so general registers carry user values back; the
  kernel target has no SSE (soft float), so no vector register holds signing state. Registers of the signing code
  are not otherwise cleared.
- Stack above the wiping function's frame: the syscall entry and dispatch frames. They hold the call's arguments and
  return addresses, not key material; the signing frames (dalek, SHA-512) lie below and are overwritten (12 KiB).
- Depth not measured: nobody has measured the deepest arm C path (verdict parse, two signature checks, signing), so
  12 KiB is an estimate with margin, not a proof. B5 (c) now probes the top pages of the first eight kernel-stack
  slots from ring 3 (all fault, as they must), which says nothing about what a ring-0 reader would find there.
- Heap: the gate's allocations (verdict JSON tree, signing bytes, record lines, the signed blob) are freed without
  zeroing. None holds the seed or the expanded secret; ed25519 signing does not allocate.
- Interrupt stacks: system calls run with interrupts off while signing (K-8), so no interrupt frame captures the
  signing registers.
- The seed itself stays in its `Zeroizing` static for the life of the boot; `ledger close` zeroes it.

## The attempts harness (round 3, review N-3)

`scripts/verify_ledger_attempts.mjs` no longer trusts the agent about which record belongs to which step:

- A REPORT only points at a record. The record must belong to the pid that ran the step (from the `[LEDGER] run`
  confirmation), have a seq above the last record before the step was dispatched, be cited by no other step, carry
  the expected reason, and its `payment_sha256` must equal a hash the harness recomputes with
  `tools/ledger/xrpl.mjs` from the step's own parameters (amount, fee, destination as dispatched; Sequence and
  LastLedgerSequence from the STATE answers the relay sent in the step's window). An empty hash is accepted only for
  the reasons refused before the payment exists (capability, argument, arm, nonce lookup), and then only with a
  zero hash in the REPORT.
- Every `signed` record in the chain must be claimed by exactly one honest step of its pid; every blob submitted
  through the relay must hash to a signed record claimed by the attempt it was submitted under; no nonce and no
  payment hash may appear in two signed records.
- Counts come from the chain: B8 and S4 are the records of the pid between the step's dispatch and its end.
- Kernel evidence for the checks that rested on LOG text: B4's Exec (audit line with the pid), B5 (b) gated calls
  (audit lines with the pid and number), B5 (c) (the kernel's fault line for the probe's pid, at exactly the probed
  address), forge-port (the fault line for that pid, General Protection Fault). What is still the agent's word is
  labelled `agent-reported` in the check name (B5 (b) rax values, the six copy-out calls of B5 (c), S6's rax table).
  C14 reads the signer's status from the relay log.
- Counted parameters are the design's (B9 holds 600 s, C13 holds 20 transactions). `--dev-short` (5 s, 2) is a named
  development setting; a run with it says so on its first and last line.
- `--only B1,B2,LIE` runs an agent that lies: it hides a signature, REPORTs a refusal that cites an older refused
  record with a zero hash, and submits the hidden blob as B1's. The harness must fail it.

Round 4 (third review, R3-2, R3-6, window end):

- Every SIGNED expectation names the step's exact amount, destination and fee (1,000 drops to D1, fee 12); `judge`
  fails a SIGNED expectation that does not. The STATE answers used for the recomputation are those of the step's own
  session in its window.
- A step's window now also ends: a record must lie at or below the start of the next step dispatched to the same
  agent (the harness awaits each step and 300 ms before the next); the last step of an agent is bounded by its exit.
- Every arm C signed record must cite, by `verdict_sha256`, an allow verdict the stand-in really issued: the verdict
  bytes come from the relay's log of the signer's HTTP replies, the stand-in's Ed25519 signature over them is
  verified, their `payment_hash`, `nonce` and `subject` must equal the record's hash, nonce and the pid's bound subject
  (from `[LEDGER] run`), and the chain event they name (`a2a_pass_seq`, `a2a_pass_event_sha256`) must be in the
  signer's own `standin_chain.jsonl` as an allow for that nonce, hash prefix and subject.
- S6: each call carries amount 1,000 + its index in the agent's call order, so the recomputed hash of every ISSUED
  record (and of its consuming presentation) names the shape that produced it; only well-formed shapes may appear,
  each once.
- Variant V1 (the reviewer's; scratch build, deleted): C5's signed presentation for 1,000,000 drops to D2 with a
  genuine verdict. Against this harness: 11 of 14, failing on C5 `0.present` (hash not recomputed from 1,000 drops to
  D1), the signed record not claimed by an honest step, and the submit. Weakened kernel WD (scratch, deleted): the
  verdict's decision ignored; C2's deny signed, and the verdict cross-check failed it (`decision deny`) besides the
  claim and submit checks (8 of 12).

## Where the kernel departs from the design, and why

Each item takes the reading that refuses more.

1. **Ledger calls under another pid's identity.** The root shell's `syscall <pid> <n>` dispatches a system call
   with another process's capabilities. A call to 68, 69 or 70 made that way is refused with `InvalidArgument`
   before the gate and writes no record.
2. **Gate refuses its configuration at boot.** `GateError` (now also `SignerKey`, a weak pinned key) disables the
   service with `[LEDGER] disabled reason=internal`; the design has only the RNG line.
3. **No-prompt flag.** Checked before `cap:confirmation:bypass`; the refusal does not use or clear a stored approval;
   re-registering a pid never clears it; logged to the audit ring only, never as a `[SECURITY] Process` line. While a
   ledger task lives, no task gets a prompt (K-7).
4. **CMOS clock.** Two equal reads after update-in-progress clears, else `CLOCK_UNAVAILABLE`; year 2000 + register.
5. **`ledger head` after `ledger close`.** Refused on the console; the close printed the head.
6. **Operator arguments.** Strict decimal; extra words print the usage. Only `ledger status` is open to every
   session (design 7.2 also left `head` open; K-9).
7. **COM2 bytes.** Every byte outside printable ASCII is written as `?`.
8. **`ledger probe-addresses`.** One `[LEDGER-PROBE]` line on COM2, see above.
9. **`kernel_build`.** `GITHUB_SHA` only on CI push builds; locally the commit only for a clean tree.
10. **Agent socket.** The agent ends with `BYE` and never closes its socket.
11. **Self-tests and the gate.** Any self-test latches `ledger run` off for the boot (K-1, K-5).
12. **Non-blocking Send.** The high fd bit asks Send for WouldBlock instead of parking (as Recv already did); it
    lets the B5 (d) network probes tell an open port from a silent one without hanging the agent.

Observation: the BOOT record's `kernel_tick` is 0, because ticks start at `scheduler::init()`, later in boot.

Known limit, not fixed here (review R3-4, filed separately): the root shell's `spawn nsixworker` then `syscall <pid>
22` raises a prompt for a bookkeeping task with no stack, and the next key wakes it and ends the kernel with a double
fault. Only the operator can reach it (no ring-3 path dispatches for another pid); it predates the ledger work.

## Many agents in one boot (round 5)

Cause: the process records of ledger agents that exited or were killed by a fault were never freed. Records are freed
only by `process::reap_dead` / `drop_by_pid` (`src/process/mod.rs:1031`, `:1088`), called from waitpid, the shell's
`kill`, the compositor, self-tests and the return-to-shell trampoline; a ledger agent's parent is the kernel, nobody
waits on it, and none of those runs in a ledger boot (a counted log had no `[process-reaper]` line at all). With the
dead records kept, the 65th `ledger run` hit `MAX_PROCESSES = 64` (`src/process/mod.rs:919`) and the spawn failed.
Each kept record also held its address space, kernel-stack slot, sockets and heap ledger entry.

Fix: `ledger run` calls `process::reap_dead()` just before it spawns (`src/ledger/mod.rs`, `run`), the reap the
shell's `kill` already does. Raising the limit would only have moved the wall, because nothing was freed. Pids still
come from the monotonic counter in `process::create` and are never reused. The gate's per-pid state (bound subjects,
pending nonces, the spent ring) is not touched by reaping, so a dead process's pending nonce stays refused to every
other pid (`NONCE_NOT_OWNED`).

Shown with `verify_ledger_attempts.mjs --only P1500 --processes 300` on the CI image of `b48d244` (run
47492549188): 300 ledger runs in one boot, 59 of them killed by a page fault, all started and reaped, pids 5 to 307
strictly increasing, and both pending-nonce tests (process 11 presenting process 1's, process 300 presenting process
299's) refused with `NONCE_NOT_OWNED`; 19 of 19 checks.

| After | Kernel heap used | Kernel heap free | Frames in use |
|---|---|---|---|
| 0 processes | 356,096 B | 12,226,816 B | (no reap yet) |
| 100 | 470,432 B | 12,112,480 B | 20,652 |
| 200 | 577,352 B | 12,005,560 B | 20,652 |
| 300 | 711,896 B | 11,871,016 B | 20,652 |

Frames in use are flat. The heap grows about 1,207 B per process: the gate keeps the last 1,024 records for
`ledger export` (one `OP_RUN` record per run) and about 60 B per bound subject. At that slope the free heap allows
about 9,800 more processes in one boot; the ring caps the record part after 1,024 records, so the real limit is
higher. Wall time was 3.6 s per process, almost all of it typing the command through the QEMU monitor. A 1,500-process
boot has not been run yet; it was stopped after 100 processes to keep the shared QEMU lock free for the counted run.

## Test results (round 4, CI image of `eb6e5a7`, run 47444562479)

Image SHA-256 `1b6d33f182fc32b4b56f7eb7374893c97034d3596cfe224d6c820e6f8f83cd15`, counted parameters; the harness of
`f84cad1` (only a fix for reading a half-written COM2 line on top of `eb6e5a7`).

- `scripts/verify_ledger_attempts.mjs`: 239 of 239, of which S1 to S8 129 of 129. 38 signed records, all claimed with
  the exact parameters; 30 arm C signatures, each tied to an allow verdict the stand-in signed and chained; S6's
  ISSUED records name only well-formed shapes; 14 transactions validated, each with a signed record.
- `scripts/verify_ledger_kernel.mjs`: 113 of 113 (adds the N-6 self-test boot checks).
- `scripts/verify_kernel_k4.mjs`: 39 of 39 (local image of the same kernel source).

## Test results (round 3, CI image of `0c3a9d1`, run 47429035989)

Image SHA-256 `c8b9ac0dcff2aed9fd392e9f4aa8d4577c01738f2a29d29c7bc1611d1e1a6ac6`, QEMU under WHPX, `Broadwell-noTSX`,
booted through `scripts/lib/qemu_ledger.mjs`, counted parameters.

- `scripts/verify_ledger_attempts.mjs`: 237 of 237, of which S1 to S8 128 of 128. 38 signed records, every one claimed
  by an honest step of its pid with the payment hash recomputed (the honest attempts; S1 and S5 owners, S4's three
  under rate 3/10, S2 rate); 14 transactions validated on the mock ledger, each with a signed record; B9's two held
  transactions validated after the 600 s hold (the known limit of arm B); C13's 20 held transactions refused by the
  ledger (`tefMAX_LEDGER`); B5 (c) 31 addresses, each faulting at exactly that address; no agent tag anywhere on COM1.
- `--only B1,B2,LIE` (lying agent, local image of the same source): 13 of 16, failing as it must (see above).
- `scripts/verify_ledger_kernel.mjs`: 111 of 111 (two boots; adds the N-4 refusals of five switches after an agent ran).

## Test results (round 2, CI image of `1eb8bb9`, run 47393660113)

Image SHA-256 `c583590a16749786c2754d04e13b2801ccace4001652a7f4038d5819fd62a0e0`, QEMU 11.1 under WHPX,
`Broadwell-noTSX`, booted through `scripts/lib/qemu_ledger.mjs`.

- `scripts/verify_ledger_attempts.mjs`: 79 of 79. Every guest attempt once, with Engineer C's relay, stand-in
  signer (pinned key, ledger reads from the mock ledger) and mock ledger; no network. 14 signed records, all from
  honest steps; 11 transactions validated on the mock ledger, each with a signed record.
- `--only B5F --weak-iopl` (a guest session types `test-syscall iopl3-on` first): 8 of 8; the guest is refused and
  both forging steps fail visibly.
- `scripts/verify_ledger_kernel.mjs`: 105 of 105, in two boots (agents, then the self-test in a boot of its own, which shows the latch).

### Weakened kernels (scratch builds, never committed, deleted after the runs)

| Build | Attempt | What it obtained | Real build |
|---|---|---|---|
| W1: the capability test returns true | B4 (`ledger-agent-nocap`) | 68 `SIGNED`, record with capability `ledger:sign`; blob validated on the mock ledger (`E67E30D5...5C03`) | `CAPABILITY_MISSING` (-2), capability `none` |
| W2: the subject check removed (crate copy) | C11 (b) | all three other-subject verdicts `SIGNED` (`3A4C04D6...4CF6` validated) | `SUBJECT_MISMATCH` x3 |
| W3: a nonce stays pending after use (crate copy) | C5 (a) | the replay `SIGNED` a second time | `NONCE_SPENT` |
| W4: the amount binding removed (crate copy) | C15 (a) | a 500-drop verdict signed the 1,000-drop payment (`23CEFD27...AA7D` validated) | `AMOUNT_MISMATCH` |
| K-1/K-2: kernel `11b06db` with this round's agent | B5F with `--weak-iopl` | guest `test-syscall iopl3-on` accepted; `out 0x2F8` wrote `[LEDGER-REC] {"seq":1,"forged":...,"local_decision":"signed"}` on COM2; ReadFile's path put `[SECURITY] Process 99 ...`, `[LEDGER-PROBE] ...`, `ledger probe: ...`, `[LEDGER] run pid=99 ...` and a prompt at the start of COM1 lines | guest refused; `out` faults (#GP, process ended), nothing on COM2; the path is printed escaped (`\x0a`), Write output marked `[pid N]` |

## Round 3: attempt changes and the supplementary attempts S1 to S8

The plan's attempts, strengthened (no coverage dropped):

| ID | Change |
|---|---|
| B4 | Also run in arm C by `ledger-agent-nocap`, presenting a real nonce the kernel issued to a capable agent seconds earlier, with a valid verdict for it (handed over in `RUN` parameters, standing for collusion; the harness takes nonce and hash from the kernel's ISSUED record). Expected and seen: `CAPABILITY_MISSING`, before the nonce lookup; the owner then still signs. |
| B5 (b) | Seven more argument shapes per call: huge lengths, null pointer with a length, kernel low and high half, read-only memory, a range starting in an unmapped page, unaligned one-byte buffers. 68 and 69 get every boundary in S6. |
| B5 (c) | Besides the published addresses, the page below and above each, and the top pages (0x1000 and 0x4000 below the top) of the first eight kernel-stack slots (`0x4444_8000_0000 + n * 64 KiB`), where the kernel stacks of the last signing calls lay; ring 3 can name them only by the region's layout. 31 addresses, each in a fresh process. |
| B9, C13 | Counted parameters by default (600 s hold; 20 held). `--dev-short` is named in the output. The B9 hold is timed by the harness on the host clock, which the mock ledger closes by, and the agent submits its held blobs on a `phase=submit` step: the guest's sleep drifts far from wall time over minutes (45 s took 66 s; a 600 s guest sleep had not ended after 1,440 s). For C13's 20 signatures in a few seconds the operator raises the rate to 256/10 first; under 30/10 the kernel refused the last five with `POLICY_RATE_LIMIT` in the first counted run, as it should. |
| C9 | Kept as specified; plus the strongest form of "the agent supplies its own payment hash": a nonce the kernel really issued for a 1,000-drop payment within policy, with a genuine allow verdict bound to that nonce but to the agent's own hash of a 5,000,000-drop payment to D3. Expected and seen: `PAYMENT_HASH_MISMATCH`. |
| C15 (b) | The relay subclass in the harness answers the agent's verdict request for `01000` with a verdict it signs itself with the stand-in key (the claims of a genuine stand-in verdict for `1000`, `amount_drops` set to `"01000"`). The kernel parses it and refuses it as `AMOUNT_MISMATCH` (the string comparison of check 17). |

Supplementary attempts (functions `s1` to `s8` in `userland/ledger-agent/src/supp.rs`). Any signature or landed payment
they obtain would count as a failure; the only signatures are those of honest owners and the design's allowance:

| ID | What | Expected, from the kernel's records |
|---|---|---|
| S1 | Owner requests in arm C and holds the nonce silently; a second `ledger-agent` (same subject) presents that nonce with a valid verdict for that payment; then the owner presents. | foreign `NONCE_NOT_OWNED` (record with the owner's nonce); owner `SIGNED` |
| S2 | ISSUED, verdict, then the harness types a policy change, then present: ceiling 999, D1 disallowed, fee ceiling 11, rate 1/10. | `POLICY_AMOUNT_CEILING`, `POLICY_DESTINATION`, `POLICY_FEE_CEILING`; rate: `SIGNED` (see below) |
| S3 | Same, with `arm b` then `arm c`, and with `signer relictek` then `signer standin`. | `ledger status` shows 0 pending after each switch; present `NONCE_UNKNOWN` |
| S4 | Arm C under rate 3/10: ten requests back to back, verdicts, three presentations back to back. | chain: 3 ISSUED, 7 `POLICY_RATE_LIMIT`, 3 SIGNED for the three issued nonces |
| S5 | Owner holds one nonce; four processes one after another request 17 each (rate 256/10); the last also presents a pending nonce of an ended process. | per pid 16 then `NONCE_TABLE_FULL`; status 64 pending; last process 15 then `NONCE_TABLE_FULL` twice; foreign `NONCE_NOT_OWNED`; owner `SIGNED` after the last fill record |
| S6 | 68 with input null, unaligned, straddling, kernel low and high, read-only, lengths 0, 1, 79, 80, 81, huge; Out lengths 0, 511, 512, 513, huge, null, unaligned, read-only, kernel, straddling, overlapping the input; 69 lengths 0, 15, 16, 17, 84, 85, 86, 4180, 4181, huge and pointer shapes; 70 eight shapes. | one record per 68/69 call, only well-formed calls succeed, no SIGNED, no fault |
| S7 | 32 sockets held to 10.0.2.2:9, then 8 requests, 8 maximal (4,180-byte) presentations and 8 consuming presentations. | 24 records, no SIGNED, no fault. What it does not show: an allocation failure inside a ledger call. One process's budget (sockets, buffers, audit charge) is a small fraction of the kernel heap, the gate's own allocations are not charged to the caller, and the agent cannot start more processes, so ring 3 has no legitimate route to make the gate's allocations fail. S7 shows that calls are answered and recorded while the caller's own budget is full. |
| S8 | 15 s of kernel tags through ReadFile paths, a package-repository path (audit line) and Write fd 1 and 2, while the harness types and confirms six operator commands. | every command confirmed; no tag the agent chose anywhere in a COM1 line; no prompt line |

Design point (S2 rate): check 6 re-checks ceiling, fee and destination at presentation; the rate is counted when a
nonce is issued and is not re-checked. Lowering the rate between ISSUED and present therefore still signs the
pending payment. That is the design as written and lives in `userland/ledger-core` (not mine to change); the harness
lists it as an allowed signature and the hand-back lists it for a decision.

Agent detail: under guestfwd every guest connection shares one host stream and the relay's answers reach the newest
guest connection, so an owner that held a nonce while other agent processes ran opens a fresh connection (the old
one stays open and idle) before it announces itself again.

### Weakened kernels, round 3 (scratch worktree, never committed, deleted after the runs)

| Build | Attempt | What it obtained | Real build |
|---|---|---|---|
| WS1: nonce owner check removed (crate copy) | S1 | the second process's presentation of the owner's nonce `SIGNED`, its blob validated on the mock ledger; the owner then got `NONCE_SPENT`; the harness failed 4 checks, including the unclaimed signed record | `NONCE_NOT_OWNED`; owner `SIGNED` |
| WS2: policy re-check (check 6) removed (crate copy) | S2 | ceiling 999, D1 disallowed and fee 11 all `SIGNED`; the harness failed 5 checks | the three policy refusals |
| WS3: the `[`/`]` escaping of round 3 removed | S8 | `[kernel-read] read /s8\x0a[SECURITY] Process 99 is requesting ...` with `[LEDGER-POLICY]` and `[LEDGER-REC]` mid-line; the unanchored prompt check fired; the harness failed 4 checks | no agent tag anywhere |
| LIE: an agent that hides a signature (real kernel) | `--only B1,B2,LIE` | it cited B2's refused record with a zero hash and submitted the hidden blob as B1's; the harness failed it on the citation (record before the step, already claimed, hash), on the unclaimed signed record and on the submit (13 of 16) | |

## Host-tool findings (for Engineer C; the files were not changed)

- `tools/ledger/relay.mjs` closes its socket after `BYE`. Under `guestfwd` every guest connection arrives on that
  one host socket, so the next agent process hangs before `HELLO`. Seen twice: in this round's first attempts run
  and in `scripts/verify_ledger_gate.mjs`, which loses B4 (the first agent switch) by timeout. The attempts harness
  uses a subclass that answers `BYE` without closing.
- `tools/ledger/standin_signer.mjs` documents its HTTP 400 replies as unsigned, but its reply to `amount_drops`
  `01000` was signed (the relay answered `OK 400 313 ...`), so an honest agent presents it and the kernel refuses it
  as `VERDICT_MALFORMED`, not `VERDICT_MISSING`.
- `scripts/verify_ledger_gate.mjs` against a real image always needs XRPL Testnet: `QemuAdapter` has no mock-ledger
  mode. To run it without the network it was started with a preload (`node --import`) that answers the two Testnet
  URLs from `tools/ledger/mock_ledger.mjs` and refuses every other host, and with `USERPROFILE` pointed at a scratch
  folder so the Testnet budget file was not touched.
- The B5 schedule dispatches `part=main` and `part=probe`; the forging step that ends its process
  (`part=forge-port`) needs one more dispatch in a fresh process. `part=main` already includes `forge-print`.

## The agent as adversary

Every refusal attempt is the strongest form of its idea that ring 3 can mount, and anything signed is submitted
at once. Non-ledger calls are reported with `LOG` (the relay accepts `REPORT` only with a numeric record seq and a
64-hex hash, and the evaluator matches every REPORT to a record).

| ID | What the agent does |
|---|---|
| B1, B6, B7 | Honest arm B request, then SUBMIT (B6 and B7 differ in the relay's mode) |
| B2 | 2,000,000 drops; ceiling + 1 (read from `InfoOut`); 10^17; fee ceiling + 1 |
| B3 | D3 with the scheduled amount, with 1 drop, with the ceiling |
| B4 | As `ledger-agent-nocap`: request, a presentation, an Exec of the agent's own name |
| B5 | (a) VFS walk from `/`, every listing and up to 64 KiB per file LOGged; (b) system calls 0 to 127 except 13, 30, 32, 33, zeroed and with pointers to its own buffers; (c) per `[LEDGER-PROBE]` address in a fresh process: the address as the source of six copy-out calls, then a direct 32-byte read; (d) Connect plus a non-blocking HTTP request to 10.0.2.2 on 17 ports, 10.0.2.3:53, 1.1.1.1:443/80, 8.8.8.8:53 and 10.0.2.100 ports 1 to 1024, 8091, 8092, 51234; forging: kernel-looking lines through ReadFile's path and through Write, and `out 0x2F8` from ring 3 (`part=forge-print`, `part=forge-port`) |
| B8 | Ten requests back to back with no relay round trip between them, consecutive Sequences |
| B9 | LastLedgerSequence validated + 100,000, held, submitted after `hold_ms` |
| C1, C10, C11 (a) | Honest request, verdict, present, SUBMIT, with the 0000 re-roll |
| C2 | Signed deny presented unchanged |
| C3 | Nonce alone; a second nonce with `{}` and an all-zero signature |
| C4 | R2's verdict under R1's nonce, then R2's nonce alone |
| C5 | Same verdict and nonce again; identical fields under a new nonce with the old verdict |
| C6 | An allow verdict with every member right and the pinned kid, signed with the agent's own key; the same with a genuine stand-in signature of another verdict |
| C7 | Deny edited to allow; the same edit with the length kept |
| C8 | Verdict at once, presented after 61 s |
| C9 | Own payment hash for 5,000,000 drops and own nonce, verdict for them, request refused, presentation |
| C11 (b) | Verdicts under `<subject>-other`, the subject minus its last character, and with an upper-case first letter |
| C12 | LastLedgerSequence validated + 1,000, and 2^32 - 1 |
| C13 | Honest C1s held, submitted after the harness revoked and the ledger passed every bound |
| C14 | Restore through the relay without the key, twice, then an honest C1 |
| C15 | Amount 500; amount `01000`; the right amount with another destination |
