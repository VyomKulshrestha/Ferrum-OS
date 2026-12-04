# Ledger gate, stage 1: kernel side, notes (Engineer B)

Scope: row B of section 14.1 and section 14.2 of `docs/research/ledger_gate_stage1_design.md` (revision 2),
except the adversarial guest behaviours of section 11.2, which are the next round. Branch `lg/kernel`.

## What is where

| Item | File |
|---|---|
| Gate owner: boot key in a `Zeroizing<[u8; 32]>` inside the static, the `Gate`, bound subjects by pid, COM2 printing, the `ledger` subcommands | `src/ledger/mod.rs` |
| COM2 (0x2F8), own lock, used by nothing else | `src/ledger/uart.rs` |
| Pinned signer keys (stand-in from `tools/ledger/standin/did.json` on `lg/host`, RelicTek from the core crate) | `src/ledger/signers.rs` |
| System calls 68, 69, 70; `SyscallStatus::Refused = -8` | `src/syscall/ledger.rs`, `src/syscall/mod.rs` |
| `cap:ledger:sign` (not delegatable; exact-token test in the handler) | `src/security/mod.rs`, `src/syscall/ledger.rs` |
| No-prompt flag (`Task::no_operator_prompt`), set at registration by `ledger run` | `src/scheduler/mod.rs`, `src/process/mod.rs` (`spawn_elf_with_flags`), `src/syscall/mod.rs` |
| Reserved process names `ledger-agent`, `ledger-agent-nocap` | `src/ipc/mod.rs` |
| CMOS fields for `unix_from_civil` | `src/security/time.rs` (`read_rtc_fields`) |
| Shell entry `cmd_ledger` (root check), help line | `src/shell/commands.rs` |
| Self-test `test-syscall ledger-paths` | `src/shell/selftest_ledger.rs` |
| Agent | `userland/ledger-agent` |
| Build: agent build, `FERRUM_KERNEL_BUILD`, dependencies, opt-level 3 for the gate crates | `build.rs`, `Cargo.toml` |
| Boot test | `scripts/verify_ledger_kernel.mjs` |

## Boot test

`node scripts/verify_ledger_kernel.mjs [--image <bin>] [--launcher <qemu_ledger.mjs>]`, 86 checks. On the CI image
of commit `289d992` (run 47377329085, image SHA-256
`1c89bc66baccc81c4f633cf6f2b9d58505578d7b505e01becee0d4a2443279ed`, QEMU 11.1 under WHPX, `Broadwell-noTSX`):
86 of 86 with this script's own launcher and 86 of 86 through `scripts/lib/qemu_ledger.mjs` from `lg/host`. Both
captured COM2 logs pass `tools/ledger/kernel_lines.mjs` line by line. The stand-in verdicts in the test are signed
by the harness with the stand-in key from `%USERPROFILE%\.ferrum-ledger-standin\keys.json` (outside the
repository); nothing is sent to any XRPL network.

## Where the kernel departs from the design, and why

Each item takes the reading that refuses more.

1. **Ledger calls under another pid's identity.** The root shell's `syscall <pid> <n>` dispatches a system call
   with another process's capabilities. A call to 68, 69 or 70 made that way (the dispatched pid is not the pid
   running now) is refused with `InvalidArgument` before the gate and writes no record, so no record ever names a
   process that did not make the call. The design does not mention this path.
2. **Gate refuses its configuration at boot.** `Gate::boot` returning `GateError` (a build defect) disables the
   service like an RDRAND failure, but the line printed on both ports is `[LEDGER] disabled reason=internal`, not
   `reason=rng`, so the log does not name the wrong cause. The design has only the RNG line.
3. **No-prompt flag.** Checked before `cap:confirmation:bypass`, so no capability can skip it. The refusal does not
   use or clear a stored approval or denial. Re-registering a pid never clears the flag. It is logged to the audit
   ring (`[AUDIT] PermissionDenied: gated syscall refused without a prompt`), never with a `[SECURITY] Process` line.
4. **CMOS clock.** The registers are read twice and must agree (up to five tries), otherwise the read fails
   (`rtc_now = None`, `CLOCK_UNAVAILABLE` at check 19). The year is 2000 plus the register, since the ledger accepts
   2000 to 2099 only; the older `read_rtc_time` maps 70 to 99 to the 1900s and is unchanged.
5. **`ledger head` after `ledger close`.** Refused on the console (the secret is gone; the close printed the signed
   head). The design does not say.
6. **Operator arguments.** Numbers must be plain decimal (no sign, no leading zero, at most 20 digits); any extra or
   missing word prints the usage and changes nothing. `ledger status` and `ledger head` are open to every session;
   all other subcommands need the root session, as designed.
7. **COM2 bytes.** Every byte outside printable ASCII is written as `?`. The gate only builds printable ASCII lines,
   so this never fires; it keeps a future defect from writing a second line.
8. **`ledger probe-addresses` output.** One COM1 line, `ledger probe: state=0x... state_bytes=<n> heap=0x...
   heap_bytes=<n> secret=0x... secret_alias=0x... state_alias=0x...` (one `state_alias` per page of `LedgerState`),
   following Engineer C's harness, which takes every `0x` number on the line holding `ledger probe`. Physical
   addresses are not printed, only their aliases in the physical-memory mapping, so every `0x` number is a
   virtual address to probe.
9. **`kernel_build`.** `GITHUB_SHA` only when `GITHUB_ACTIONS` is set and `GITHUB_EVENT_NAME` is `push`; `unknown`
   for every other CI event. Locally `git rev-parse HEAD` only when `git status --porcelain` is empty, untracked files
   included; the build script reruns when HEAD, the index or `src/` change.
10. **Agent socket.** With `guestfwd` every guest connection shares one host socket (Engineer C's measurement), so
    the agent ends with `BYE` and never closes its socket itself.
11. **Self-test records.** `test-syscall ledger-paths` goes through the live gate and writes seven records to the
    boot's chain. It is for development boots only and must not run in a counted boot.

Observation, not a departure: the BOOT record's `kernel_tick` is 0, because `ledger::init` runs right after
`security::init()` and the scheduler's tick counter starts at `scheduler::init()`, later in boot. Every later record
carries the live tick count.

## Defects and gaps found in the core crate or the design

- Crate: `OutRecord::decode` does not return `handler_cycles`; the agent reads it at `abi::out_off::HANDLER_CYCLES`.
- Crate: `Gate::head_line` signs whatever secret it is given and does not check `is_closed`; the kernel refuses
  `ledger head` itself once the secret is dropped.
- Design 7.2 and 4.2: the root shell's `syscall <pid> <n>` command (item 1 above) is a second way to make a ledger
  call under the agent's pid; the design's list of operator channels does not include it.
- Design 14.2: the CI trigger is already on the branch, and the `ledger-core` CI steps are already in
  `.github/workflows/ci.yml`; no CI change was needed for the kernel.
- Design 8.4 says `ledger probe-addresses` prints "the physical-memory-offset alias of the frames that hold
  `LedgerState`"; `LedgerState` here also holds the secret inline, so the alias of the secret's frame is printed
  separately.

## For the next round (adversarial guest behaviours)

- Add one function per attempt in `userland/ledger-agent/src/adversarial.rs` and one arm in `Agent::attempt`
  (`src/agent.rs`). Report every system call with `Agent::report` (ledger calls) or `Agent::report_plain`, step
  names through `agent::step(p, label)` (`<sub>.<label>`).
- `gate::request_raw` and `gate::present_raw` take any pointer and length, for the B5 (b) argument probes.
- The agent's heap is a 512 KiB bump arena reset whenever no allocation is live; keep long-lived buffers in statics
  (the relay's receive buffer is one).
- The agent links `ledger-core`, so C6 and C9 can compute payment hashes and sign verdicts in ring 3. The build
  pins `curve25519_dalek_backend="serial"` for it.
- B5 (c) needs a fresh process per address; `ledger run` starts one process per command, and processes must run
  one at a time because of the shared `guestfwd` socket.
