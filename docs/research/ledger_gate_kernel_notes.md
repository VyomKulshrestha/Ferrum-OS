# Ledger gate, stage 1: kernel side, notes (Engineer B)

Scope: row B of section 14.1 and section 14.2 of `docs/research/ledger_gate_stage1_design.md` (revision 2): the
kernel wiring (round 1), the agent as the adversary of section 11.2, and the fixes for the kernel review of
4 December (`lg-handoff/kernel_review_findings.md`, round 2). Branch `lg/kernel`.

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
| Agent | `userland/ledger-agent` (`agent.rs`, `honest.rs`, `arm_b.rs`, `b5.rs`, `arm_c.rs`) |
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
- `test-syscall ledger-paths` is refused once any `ledger run` has happened in the boot, so the self-test can never
  write into an agent's chain; before that it latches the gate, so no agent can run after it.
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

### K-2 sweep: kernel prints with caller-controlled text

| Site | Caller text | Reached by | Change |
|---|---|---|---|
| `src/syscall/fs.rs` ReadFile failure (`[kernel-read]`) | path, error repeating it | any task with `fs:read` (the agent) | both escaped |
| `src/syscall/app.rs` AppLaunch failure (`[app-launch]`) | app name, error | `app:launch` | both escaped |
| `src/syscall/pkg.rs` install, remove, rollback, launch failures (`[package-api]`, five prints) | package name, error | `pkg:request` | both escaped (`esc`) |
| `src/syscall/process.rs` ProcessKill (`[task-manager]`) | target task name | `process:kill:*` | escaped (names were already sanitised) |
| `src/fs/ext2.rs` remove not freed (`[ext2] remove`) | path | DeleteFile (`fs:write`, prompt) | escaped |
| `src/gui/compositor.rs` launcher (`[launcher]`) | program name | desktop launcher | escaped |
| `src/syscall/mod.rs` prompt and refusal lines | path or package | gated calls | already escaped (`confirmation_subject`) |
| `src/syscall/hud.rs` hit test | window title | `hud:overlay` | already escaped |
| `src/logging/audit.rs` `[AUDIT]` | any audit message | many | already escaped (`escape_controls`) |
| `src/syscall/console.rs` Write | process output | any task | already marked `[pid N]` and escaped |
| `src/scheduler/mod.rs` `[WAKE_PARENT]`, `[RESUME_TASK]` (feature `sched-trace` only) | task name | names are sanitised at registration (`sanitize_task_name`) | unchanged |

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
