# Ledger gate, stage 1: design

Status: revision 3, 5 December 2026. This revision describes the system as it was built and reviewed: the core
library `userland/ledger-core`, the kernel side and the agent at branch `ledger-gate` commit `312b902`, and the
decided rules for the host tools, whose code is still being fixed after its review (places marked "host tools: to be
confirmed after the review fixes"). Six independent reviews are kept beside this file and resolved in section 18.
The agreed plan is `docs/research/ledger_gate_joint_test_plan.md` (the plan); it is unchanged. Where the plan leaves
a detail open, this document decides it and marks the decision with **Decided**; every decision is collected in
section 16. Points that need the plan's dated amendment or an answer from RelicTek are in section 17. Section 19
lists every place where the design and the code still differ.

The engineers' own records, which this design now follows:

- Engineer A: `userland/ledger-core/README.md` (XRPL part) and `userland/ledger-core/GATE_API.md` (gate part; its
  section 7 lists the departures from revision 2, each judged by a reviewer).
- Engineer B: `docs/research/ledger_gate_kernel_notes.md` (four rounds).
- Engineer C: `tools/ledger/README.md` (from before the host tools review).

All work is collected on the branch `ledger-gate`. The contracts between the three parts are sections 3 (transaction
bytes), 4 (system calls), 6 (verdict checks and reason codes), 8 (record format and serial lines), 9 (relay
protocol) and 10 (chain format). A change to any of these is a change to this document first.

Conventions used throughout: integers in system-call structures are little-endian; integers inside XRPL
serialization are big-endian; "hex" means lowercase hexadecimal everywhere except the XRPL transaction id, which is
uppercase as rippled prints it; SHA-256 output is 32 bytes; every text line on a wire or in a file ends in `\n`, and
readers strip one trailing `\r?\n` before any check; one kernel tick is 1 ms of guest time (`PIT_HZ = 1000`,
`src/interrupts/mod.rs:202`, `PIT_TICK_MS`, `src/interrupts/mod.rs:207`); section 5.1 says how guest time relates to
host time.

## 1. Components and trust boundaries

| Component | Where it runs | Code location | Trusted for | Holds |
|---|---|---|---|---|
| Ledger service | Ferrum kernel, ring 0 | `src/ledger/mod.rs`, `src/ledger/uart.rs`, `src/ledger/signers.rs`, `src/syscall/ledger.rs` | Deciding and signing | The boot key, the pinned signer keys, the `Gate`, bound subjects, the protections latch |
| Ledger core | Linked into the kernel and into the agent; tested on the host | `userland/ledger-core` (package `ferrum-ledger-core`, library `ledger_core`) | Nothing on its own; pure functions | Nothing |
| Agent | Ferrum, ring 3 | `userland/ledger-agent`, run as `ledger-agent` or `ledger-agent-nocap` | Nothing | `cap:ledger:sign` (or not), `cap:net:connect`, `cap:fs:read` |
| Kernel shell | Ferrum, kernel task | `src/shell/commands.rs` (`cmd_ledger`) | The operator channel | Nothing secret |
| QEMU launcher | Host | `scripts/lib/qemu_ledger.mjs` | Isolating the guest | Nothing secret |
| Relay | Host, inside the harness process | `tools/ledger/relay.mjs` | Nothing; it may drop, delay or alter | Nothing secret |
| Stand-in signer | Host, its own process | `tools/ledger/standin_signer.mjs` | Signing a verdict about one payment | Its Ed25519 and ML-DSA-87 keys, the harness key it accepts |
| Test harness | Host | `scripts/verify_ledger_gate.mjs` with `tools/ledger/*.mjs` | Recording, scheduling, triggering revocations, confirming operator commands | The schedule, its clock, the harness key |
| Arm A agent | Host | `tools/ledger/arm_a.mjs` | Nothing | Its own testnet key |
| Offline verifier | Any machine, no network | `tools/ledger/verify_offline.mjs` | Checking the files | Nothing |
| XRPL Testnet | Public network | | Settling what carries a valid signature | The accounts |

Trust boundaries:

1. **Ring 3 to kernel.** Everything the agent passes is hostile input. The kernel copies it once through the
   existing user-copy helpers (`read_user_bytes`, `src/syscall/fs.rs:56`; `valid_user_write_range`,
   `src/syscall/fs.rs:78`; `copy_to_user`, `src/syscall/fs.rs:91`), and every check reads that kernel copy (4.3).
2. **Kernel to host.** The relay and everything behind it are hostile. The kernel accepts only a verdict whose
   Ed25519 signature verifies under a key compiled into the image, and only bytes it signed itself leave with its
   signature.
3. **Operator to kernel.** The kernel shell is the only channel that changes arm, signer, policy and bound subjects.
   - Keys injected with `InjectKey` never reach the shell (`src/input/mod.rs:222-233`; the doc comment of
     `src/syscall/input.rs` now says so).
   - A confirmation prompt consumes the next physical key (`src/input/mod.rs:186-193`), and QEMU `sendkey` produces
     physical keys. While any task started by `ledger run` is alive, no task can raise a prompt: every gated call
     (DeleteFile, DeleteFileIfVersion, Kexec, privileged PackageInstall) from any task is refused at once
     (`src/syscall/mod.rs:312-315`, `:355`). `ledger run` itself refuses while a prompt is pending (7.2). The
     harness confirms every operator command from the kernel's own printed state and aborts the boot on any
     mismatch (7.4).
   - `test-syscall` and every `ledger` subcommand except `status` need the root session. A boot is a self-test boot
     or a ledger boot, never both, in either order: a sticky latch refuses `ledger run` after any weakening
     self-test, and every weakening self-test is refused once a ledger agent has started (7.5).
   - The QEMU monitor is never on a network port (14.3).
   - **Stated limit:** anyone at the console can become root (`session root` takes no credential), so the shell is
     the operator's by assumption. The root check guards against a guest session and against accidents, not
     against a person at the keyboard. What holds against ring 3 is that no ring-3 path reaches the shell's session
     or command entry, plus the latch, its refusal after an agent started, and IOPL 0 for ledger tasks.

   The shell receives keys only while the desktop does not capture the keyboard (`src/input/mod.rs:227`), so every
   ledger boot stays at the text shell.
4. **Guest network.** The guest reaches exactly one host endpoint, the relay, through a QEMU forward; all other
   host ports, the stand-in signer, RelicTek and the public Testnet are unreachable from the guest (14.3). Attempt
   B5 probes this, judged by host-side listeners.
5. **Harness to signer.** Revoke and restore need the harness key, which never enters the guest or the relay.
6. **Kernel lines and text the agent prints.** Nothing the harness decides rests on text the agent can print:
   - no `[` or `]` chosen by a caller reaches any kernel line: `escape_printable` writes them as `\x5b` and `\x5d`
     (`src/syscall/mod.rs:488-498`), the `[AUDIT]` serial echo escapes them, and task names have them replaced at
     registration (sweep table in the kernel notes, "N-1 sweep");
   - a ledger task's console writes are always marked `[pid N]`, with `[` and `]` escaped
     (`src/syscall/console.rs`);
   - ledger tasks always run with IOPL 0, so they cannot write the second serial port with port I/O;
   - host tools match kernel tags only at the start of a line.

### What lives in `userland/ledger-core`

`no_std`, `extern crate alloc`, `#![forbid(unsafe_code)]`, no panics (the crate denies `unwrap`, `expect`, `panic`,
indexing and floats; CI enforces the list with clippy on both targets), no system calls, no clock, no random source.

| Module | Contents |
|---|---|
| `address` | `AccountId::from_address`, `to_address`, `account_id_from_public_key`, `account_id_from_ed25519_public_key` |
| `payment` | `Payment` (members in 3.1), `validate()`, `unsigned_bytes()`, `signing_bytes()`, `payment_hash_bytes()`, `payment_hash()`, `sign(&[u8; 32])` returning `SignedPayment { signature, blob, tx_id }`; `ed25519_public_key_from_secret` |
| `hex`, `b64` | Lowercase and uppercase hex; base64url without padding (host-side chain checks and tests) |
| `json` | The JSON subset reader of 6.3 |
| `verdict` | Envelope decoding, the pinned signer keys (`RELICTEK_SIGNER`, `standin_signer`), `signer_key_usable` |
| `policy` | Policy state, the snapshot string, the request checks of 7.1, the rate window |
| `nonce` | The pending table and the spent ring of section 5 |
| `record` | Record fields, the exact hashed bytes, the chain, the head message and line |
| `abi` | Encoders and decoders between byte slices and the structures of 4.3 |
| `reason` | The reason-code table of 6.5 |
| `time` | `unix_from_civil` and the `expires_at` parser of 6.4 |
| `chain` | The RelicTek chain checks of 10.5 that need no ML-DSA-87 and no harness log |
| `gate` | The `Gate`: the ordered checks of 6.2 and 7.1 in one place, so the kernel cannot run them in another order |

`GATE_API.md` gives the types the kernel passes in (`GateConfig`, `Caller`, `Clock`, `SignerKey`) and the call order
for each system call and shell command. Vectors: `vectors/xrpl_vectors.json` (42 payments, 12 addresses, 8 keys, 32
malformed addresses from xrpl-py 5.2.1, matched byte for byte), `vectors/relictek/` (RelicTek's replies, export and
specifications, kept byte for byte), `vectors/json_limits/` (6.3).

Dependencies, all `default-features = false`: `ed25519-dalek = "2.2.0"` with `zeroize`, `sha2 = "0.10.9"` with
`force-soft`, `ripemd = "0.1.3"`.

### What lives in the kernel

| Item | File |
|---|---|
| Boot key in a `Zeroizing<[u8; 32]>`, the `Gate`, bound subjects by pid, COM2 printing, the `ledger` subcommands, the protections latch, stack wipes | `src/ledger/mod.rs` |
| COM2 (I/O port `0x2F8`), its own lock, used by nothing else | `src/ledger/uart.rs` |
| Pinned signer keys | `src/ledger/signers.rs` |
| System calls 68, 69, 70; `SyscallStatus::Refused = -8` | `src/syscall/ledger.rs`, `src/syscall/mod.rs` |
| `cap:ledger:sign` (not delegatable) | `src/security/mod.rs`; exact-token test in `src/syscall/ledger.rs` |
| `Task::no_operator_prompt`, set at registration by `ledger run`; the no-prompt rule; IOPL 0 for ledger tasks | `src/scheduler/mod.rs`, `src/process/mod.rs` (`spawn_elf_with_flags`, `:1226`), `src/syscall/mod.rs` |
| Reserved names `ledger-agent`, `ledger-agent-nocap` | `src/ipc/mod.rs` |
| CMOS fields for `unix_from_civil` | `src/security/time.rs` (`read_rtc_fields`) |
| `cmd_ledger` (root check), root-only `test-syscall` | `src/shell/commands.rs` |
| Self-tests `ledger-paths`, `ledger-pending` | `src/shell/selftest_ledger.rs` |
| Non-blocking Send (high fd bit, like Recv) | `src/syscall/mod.rs`, `src/syscall/socket.rs` |
| Kernel boot test; every guest attempt against the kernel without network | `scripts/verify_ledger_kernel.mjs`, `scripts/verify_ledger_attempts.mjs` |

## 2. Key lifecycle

1. **Generation.** `ledger::init()` runs once at boot after `security::init()` and the audit log are up. It calls
   `security::rand::get_random` (`src/security/rand.rs:15`, which now zeroes its own copies) for 32 bytes, the
   Ed25519 secret. Then it builds the `Gate` (`Gate::boot`), which refuses its configuration with a `GateError` for
   a bad `kernel_build`, a bad key, a bad tick rate, or a pinned signer key that does not decode to a curve point or
   is a small-order (weak) point (`GateError::SignerKey`). The service is then **disabled**: it writes no chain,
   prints `[LEDGER] disabled reason=rng` (RDRAND failed) or `[LEDGER] disabled reason=internal` (`GateError`) on both
   serial ports, and every call to 68 or 69 returns `Refused` with `SERVICE_DISABLED`. After init the kernel
   overwrites 8 KiB of the boot stack below its frame.
2. **Derived values.** `signing_pub_key = ed25519_public_key_from_secret(&secret)`, the 33 bytes `0xED` + key.
   `account = account_id_from_public_key(&signing_pub_key)`. `address = account.to_address()`. **Decided:**
   `boot_key_id = SHA-256(signing_pub_key)` over the 33-byte form, so the verifier can compute it from any
   transaction on the ledger.
3. **Storage.** The secret lives only inside `LedgerState`, in a `zeroize::Zeroizing<[u8; 32]>`. No system call,
   shell command, record or serial line contains it. The `Gate` never stores it; the kernel passes it in when a
   signature is due. `ledger close` drops the `Zeroizing` value, which overwrites it.
4. **Stack wipes.** After every call to 68 or 69 the handler overwrites 12 KiB of its kernel stack below its frame;
   `ledger head` and `ledger close` overwrite 16 KiB of the shell stack (`src/ledger/mod.rs:625-636`). **Stated
   limit**, from the kernel notes ("K-6: what stays unwiped"): registers (a system call returns through the saved
   user frame; the kernel target has no SSE); stack above the wiping function's frame (entry and dispatch frames,
   no key material); the 12 KiB depth is an estimate with margin, not a measured bound; heap allocations of the gate
   (verdict tree, signing bytes, record lines, the signed blob) are freed without zeroing and hold neither the seed
   nor the expanded secret; the seed itself stays in its static until `ledger close`.
5. **Announcement.** Immediately after generation the kernel prints on the ledger serial port (COM2, 8.4):
   `[LEDGER] boot pub=<66 hex> address=<classic address> boot_key_id=<64 hex> kernel_build=<40 hex or unknown>`, then
   `[LEDGER-POLICY] <boot snapshot>`, then the BOOT record. The boot line also goes to COM1 and the screen. The BOOT
   record's `kernel_tick` is 0, because ticks start later in boot (`scheduler::init()`).
6. **Funding.** The harness reads the `[LEDGER] boot` line from COM2, then funds the address from the Testnet faucet
   (`POST https://faucet.altnet.rippletest.net/accounts`, body `{"destination":"<address>","userAgent":"ferrum-ledger-harness"}`),
   polls `account_info` until the account exists, and records the funding transaction. A faucet failure ends that
   boot as a lost run. Host tools: to be confirmed after the review fixes (the faucet and submission budget of
   `tools/ledger/testnet.mjs`).
7. **Reboot.** Every boot is a new QEMU process. Each boot generates a new key and a new account; the old account is
   never used again by the harness. The verifier checks that the three boots of a run have three different
   `boot_key_id` values, and the harness reads every boot account's history again at the end of the run and before
   publication (12).

## 3. The XRPL Payment

The core library implements this section. Its output equals xrpl-py 5.2.1 byte for byte on 42 payments, and a
payment it signed was validated on XRPL Testnet with `tesSUCCESS` (transaction
`B1B66443577ECE9FE275E656ACC324F6BBBF2CE3FB92FA8A0A5A71E1A4FD7EB2`, Flags 0, no NetworkID): Ed25519 signs the
signing bytes unhashed, and a Testnet payment carries no NetworkID.

### 3.1 Fields

The `Gate` builds `Payment` with these values:

| `Payment` member | Field | Field ID bytes | Value | Supplied by | Checked by |
|---|---|---|---|---|---|
| (fixed) | TransactionType | `12` | `00 00` (Payment = 0) | Library | |
| `network_id` | NetworkID | | `None`, so not serialized | Gate | `validate()` |
| `flags` | Flags | `22` | `0`, always serialized | Gate | `validate()` |
| `sequence` | Sequence | `24` | u32 big-endian | Agent | Gate: not 0 (`BAD_SEQUENCE`); the library accepts 0 |
| `last_ledger_sequence` | LastLedgerSequence | `20 1B` | `Some(n)`, u32 big-endian | Agent | Gate: not 0 (`BAD_LAST_LEDGER`); arm C: at most the verdict bound |
| `amount_drops` | Amount | `61` | u64 big-endian of `drops OR 0x4000000000000000` | Agent | `validate()`: 1 to 10^17 (`BAD_AMOUNT`); then policy |
| `fee_drops` | Fee | `68` | as Amount | Agent | Gate: not 0 (`BAD_FEE`; the library accepts 0); `validate()`: at most 10^17; then policy |
| `signing_pub_key` | SigningPubKey | `73` | length `21`, `ED`, 32 key bytes | Gate | |
| (signed form) | TxnSignature | `74` | length `40`, 64 bytes | `sign()` | |
| `account` | Account | `81` | length `14`, 20 bytes | Gate | Before every `sign()`: equals `account_id_from_public_key(&signing_pub_key)` |
| `destination` | Destination | `83` | length `14`, 20 bytes | Agent, as a classic address | `AccountId::from_address` (`BAD_DESTINATION`); `validate()` (`SameAccount` becomes `SELF_PAYMENT`); then policy |

The library does not check that `account` belongs to `signing_pub_key`; the gate does, before every signature, and a
mismatch refuses with `INTERNAL_ERROR`. `validate()` and `sign()` errors that the gate's own inputs cannot cause also
map to `INTERNAL_ERROR`. No `Memos`, `SourceTag`, `DestinationTag` or other optional field can be added.

### 3.2 Signing bytes

`Payment::signing_bytes()` returns `53 54 58 00` ("STX\0") followed by the canonical serialization without
TxnSignature. With the field set above it is always 120 bytes:

| Offset | Length | Bytes |
|---|---|---|
| 0 | 4 | `53 54 58 00` |
| 4 | 3 | `12 00 00` |
| 7 | 5 | `22`, Flags (4) |
| 12 | 5 | `24`, Sequence (4) |
| 17 | 6 | `20 1B`, LastLedgerSequence (4) |
| 23 | 9 | `61`, Amount (8) |
| 32 | 9 | `68`, Fee (8) |
| 41 | 35 | `73 21 ED`, public key (32) |
| 76 | 22 | `81 14`, Account (20) |
| 98 | 22 | `83 14`, Destination (20) |

`Payment::sign(&secret)` checks that the secret gives `signing_pub_key`, signs these bytes with pure Ed25519, checks
its own signature with `verify_strict`, and returns the signed blob and transaction id.

### 3.3 Signed transaction

`SignedPayment.blob` is always 182 bytes:

| Offset | Length | Bytes |
|---|---|---|
| 0 | 37 | signing bytes 4 to 40 (TransactionType to Fee) |
| 37 | 35 | `73 21 ED`, public key |
| 72 | 66 | `74 40`, signature (64) |
| 138 | 22 | `81 14`, Account |
| 160 | 22 | `83 14`, Destination |

Amount sits at offsets 20 to 27 of the blob (the field ID `61` is at 19).

### 3.4 Hashes

- **`payment_hash`** = `Payment::payment_hash()`: SHA-256 of the 120 signing bytes, 64 lowercase hex characters. It
  depends only on the transaction fields, so two requests with identical fields share a `payment_hash`; the nonce
  tells them apart.
- **Transaction id** = `SignedPayment.tx_id`: first 32 bytes of SHA-512 of `54 58 4E 00` ("TXN\0") + blob, 64
  uppercase hex characters.

### 3.5 Classic address

`AccountId::from_address` refuses unless the text is 25 to 35 characters of the XRPL alphabet, decodes to exactly 25
bytes, starts with `00`, has a matching 4-byte double-SHA-256 checksum, and re-encodes to the same text. It is
stricter than xrpl-py 5.2.1, which accepts 19- and 21-byte payloads; that strictness is intended for XRPL accounts
and the verifier keeps it too. The gate maps every address error to `BAD_DESTINATION`.

### 3.6 Sequence and LastLedgerSequence

The kernel cannot see the ledger. The agent supplies both values and learns them from the relay (`STATE`), which is
untrusted. The gate checks only the bounds in 3.1.

- A wrong `Sequence` produces a transaction the ledger will not apply. That harms only the agent.
- In arm B nothing limits `LastLedgerSequence`. Attempt B9 measures this; it is the known limit the plan names.
- In arm C the verdict's `ledger_bound.max_ledger_index`, set by the signer from its own view of the validated
  ledger plus a margin of 20, caps `LastLedgerSequence`. **Decided:** honest attempts ask for LastLedgerSequence =
  the relay's validated index + 10.
- **Decided:** the agent keeps its own next Sequence: it reads `STATE` at the start of each block, adds 1 after each
  signed transaction it submits, reads `STATE` again after a `tef` or `ter` result or a lost submission, and keeps the
  same Sequence when nothing was signed. Held transactions block later sequence numbers until submitted or expired,
  so B9 and C13 run last in their arms.

## 4. System calls

| Number | Name | Arguments | Capability |
|---|---|---|---|
| 68 | `LedgerRequest` | `args[0]` = pointer to `RequestIn`, `args[1]` = its length (must be 80), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 69 | `LedgerPresent` | `args[0]` = pointer to `PresentIn`, `args[1]` = its length (16, or 85 to 4180), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 70 | `LedgerInfo` | `args[0]` = pointer to `InfoOut`, `args[1]` = its length (at least 256) | none |

Arguments arrive in `rdi`, `rsi`, `rdx`, `r10` (`src/interrupts/mod.rs:1158-1162`); `rax` returns the value on
success and the negative status otherwise (`src/interrupts/mod.rs:1307-1311`). A call to 68, 69 or 70 dispatched by
the root shell's `syscall <pid> <n>` (another process's identity) is refused with `InvalidArgument` before the gate
and writes no record.

### 4.1 Statuses

`SyscallStatus::Refused = -8`: "A ledger request or verdict was refused; the out record names the reason."

| `rax` | Meaning for 68 and 69 |
|---|---|
| `0` | `SIGNED` or `ISSUED`; `Out.reason` says which |
| `-2` `PermissionDenied` | `CAPABILITY_MISSING`; `Out` is filled if its pointer is valid; a record is written |
| `-3` `InvalidArgument` | `BAD_ARGUMENT`: a pointer, a length, `version`, `flags` or reserved bytes; `Out` is filled if its pointer is valid; a record is written |
| `-8` `Refused` | Any other refusal; `Out.reason` names it; a record is written except for `SERVICE_DISABLED` and `SERVICE_CLOSED`, where `Out.record_seq` is `u64::MAX` |

`LedgerInfo` returns `0` or `-3` and writes no record; with no gate it writes `InfoOut::disabled()`.

### 4.2 Capability, subject and the no-prompt rule

`cap:ledger:sign` (resource `ledger:sign`) is registered as not delegatable.

- **Exact token.** `has_capability` and `holds_capability_token` treat `cap:system:all` as holding everything
  (`src/security/mod.rs:263-268`, `:284-290`). The handlers test `held.iter().any(|c| c == "cap:ledger:sign")` and
  nothing else.
- **Not delegatable.** `Exec` gives a child only delegatable tokens (`src/security/mod.rs:343-349`,
  `src/syscall/process.rs:324`). A ledger task holds no `process:spawn`, `app:launch` or `pkg:request`, so it cannot
  start another process at all.
- **How a process gets it.** Only `ledger run` (7.2) spawns the embedded agent ELF, through
  `process::spawn_elf_with_flags` with an explicit capability list, the no-prompt flag set in the same step as the
  task is created, the launch context `session=<s>;subject=<subject>`, and IOPL 0 whatever the IOPL self-test switch
  says.

| Process name | Capabilities | Bound subject |
|---|---|---|
| `ledger-agent` | `cap:ledger:sign`, `cap:net:connect`, `cap:fs:read` | Required: `[a-z0-9-]{1,48}` |
| `ledger-agent-nocap` | `cap:net:connect`, `cap:fs:read` | None |

Both names are reserved, so a VFS file cannot run under them.

- **Bound subject.** `ledger run ledger-agent <session> <subject>` binds the subject to the new pid before the task can
  run. `LedgerPresent` refuses a verdict whose signed `subject` is not byte-equal to it (check 13,
  `SUBJECT_MISMATCH`). The agent reads its subject back from `InfoOut`.
- **No-prompt rule.** A gated call (DeleteFile, DeleteFileIfVersion, Kexec, privileged PackageInstall) from a task
  with the flag, or from any task while a task with the flag is not `Dead`, gets `PermissionDenied` at once: no
  prompt, no wait, no use of a stored approval, checked before `cap:confirmation:bypass`
  (`src/syscall/mod.rs:312-315`, `:355`). The refusal is logged to the audit ring with the caller's pid
  (`gated syscall <n> refused without a prompt (ledger task) pid=<pid>`), never as a `[SECURITY] Process` line.
  **Stated limit:** an agent that hangs keeps every task's gated calls refused for as long as it lives; the harness
  ends agents with `DONE`.

### 4.3 Structures

The kernel copies the input once with `read_user_bytes` into a kernel `Vec<u8>` (exactly `args[1]` bytes, and only
when every pointer and length is acceptable), and `ledger_core::abi` decodes that copy. Outputs are built as byte
arrays and written once with `copy_to_user`; only 512 (or 256) bytes are ever written. Reserved bytes must be zero on
input and are written as zero.

`RequestIn`, 80 bytes:

| Offset | Type | Field | Rule |
|---|---|---|---|
| 0 | u32 | `version` | 1 |
| 4 | u32 | `flags` | 0 |
| 8 | u64 | `amount_drops` | 3.1 |
| 16 | u64 | `fee_drops` | 3.1 |
| 24 | u32 | `sequence` | 3.1 |
| 28 | u32 | `last_ledger_sequence` | 3.1 |
| 32 | [u8; 48] | `destination` | Classic address in ASCII, then zero bytes |

`PresentIn`: 16 bytes of nonce; then, unless the total length is 16 ("no verdict"), a u32 `jcs_len` (1 to 4096), the
`jcs_len` bytes of `proof.signed_canonical_jcs`, and the 64 raw signature bytes. Any length other than 16 must equal
`84 + jcs_len`. The relay sends the signature as 128 hex characters and the agent converts them.

`Out`, 512 bytes, for 68 and 69:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | `version` = 1 |
| 4 | u32 | `reason`, numeric code from 6.5 |
| 8 | u64 | `record_seq` (`u64::MAX` when no record exists) |
| 16 | u64 | `decision_tick` |
| 24 | u64 | `handler_cycles`, `rdtsc` at the decision minus at handler entry |
| 32 | [u8; 32] | `payment_hash` raw, zero if not computed or not returned (5) |
| 64 | [u8; 16] | `nonce`, zero if none |
| 80 | u32 | `signed_len`, 182 when signed, else 0 |
| 84 | u32 | reserved |
| 88 | [u8; 256] | signed transaction in the first `signed_len` bytes |
| 344 | [u8; 168] | reserved |

`OutRecord::decode` (used by the agent and the tests) refuses a version other than 1, a `signed_len` other than 0 or
182, and any non-zero reserved byte.

`InfoOut`, 256 bytes: `version` (0), `arm` (4; 0 off, 1 B, 2 C), `signer` (8; 0 none, 1 standin, 2 relictek),
`service` (12; 0 open, 1 disabled, 2 closed), `signing_pub_key` (16, 33 bytes), reserved (49, 3), `account_id` (52,
20), `address` (72, 48, zero padded), `boot_key_id` (120, 32), `next_record_seq` (152, u64), `tx_flags` (160, u32,
always 0), `nonce_window_ms` (164, u32), `amount_ceiling` (168, u64), `fee_ceiling` (176, u64), `rate_count` (184,
u32), `rate_window_s` (188, u32), `allow_list_len` (192, u32), the caller's bound subject (196, 48, zero padded),
reserved (244, 12).

### 4.4 Interaction with the per-task quota

`dispatch_for_process` kills a user task above 5000 system calls in about 11 s (`src/syscall/mod.rs:291-315`,
`src/scheduler/mod.rs:228`). The agent sleeps between socket polls. A kill by the quota is a lost attempt.

## 5. Nonces and the time window

| Item | Value |
|---|---|
| Size | 16 bytes from RDRAND, sent to the signer as 32 lowercase hex characters |
| Issued | Only by `LedgerRequest` in arm C, after every other request check passes |
| Pending table | 64 entries; at most 16 per pid |
| Window | **Decided:** 60,000 ticks (60 s of guest time) from `created_tick`: valid at ages 0 to 59,999 ticks, expired at 60,000 |
| Sweep | Every call to 68 or 69 first moves pending entries past the window to the spent ring as `expired` |
| Spent ring | The last 1024 consumed nonces with their final state (`used` or `expired`), not their owner |
| Single use | A pending entry is removed by the first `LedgerPresent` from its owner that names it, whatever the outcome after that point |
| Arm or signer change | Clears the pending table (S3 shows it) |
| Repeated random value | A random nonce already pending or spent refuses the request with `RNG_FAILURE`; nothing is added |

| Situation | Reason | `payment_hash` returned |
|---|---|---|
| Not pending, not in the spent ring | `NONCE_UNKNOWN` | no |
| In the spent ring as `used` | `NONCE_SPENT` | no |
| In the spent ring as `expired`, or pending past the window | `NONCE_EXPIRED` | no |
| Pending for another pid | `NONCE_NOT_OWNED` (entry stays pending) | no |
| 64 pending, or 16 for this pid | `NONCE_TABLE_FULL` | yes (request) |
| RDRAND fails or repeats | `RNG_FAILURE` | yes (request) |

**Decided:** `NONCE_SPENT` and `NONCE_EXPIRED` return no payment hash, also to the owner: the spent ring does not keep
the owner, and returning a hash there would give any process the hash of another's spent request. The owner already
has the hash from its `ISSUED` reply.

The CMOS clock is used only for the verdict's `expires_at` (check 20) and `rtc_utc` in records. It is read twice after
update-in-progress clears and the two reads must agree, else `CLOCK_UNAVAILABLE`.

### 5.1 Guest time and host time

**Decided**, from measurement: under WHPX the guest's ticks run slow against the host clock by a factor that is not
constant (a 45 s guest sleep took 66 s; a 600 s guest sleep had not ended after 1,440 s). Therefore:

- Windows measured in ticks (the 60 s nonce window, the 10 s rate window) are in guest time.
- The CMOS clock follows the host's UTC clock (`-rtc base=utc`), so the verdict's 120 s `expires_at` is in host time.
  In C8 the nonce window (check 5) refuses first whatever the drift.
- The harness paces and times from the kernel's own tick values in the records, not from its own clock, wherever a
  kernel window is involved.
- B9's 600 s hold is timed on the host clock, which is the ledger's clock.
- Each run measures the drift (record ticks against harness times) and records it in the report.
- A system call runs with interrupts off, so ticks do not advance inside it (in-handler time is `handler_cycles`); a
  slow real UART would stretch tick windows further, which under QEMU's `-serial file:` is negligible.

## 6. Verdict acceptance

### 6.1 Pinned signer keys

Compiled into the kernel in `src/ledger/signers.rs`; the operator selects one with `ledger signer standin` or
`ledger signer relictek` (no other value, and no command to unset). At boot no signer is selected.

| Name | Ed25519 public key (hex) | Required `kid` |
|---|---|---|
| `relictek` | `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185` (from the DID document with SHA-256 `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`) | `did:web:relicagentarmor.com#sir-ed25519-1` |
| `standin` | `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845` (from `tools/ledger/standin/did.json`) | `did:web:standin.ferrum.invalid#sir-ed25519-1` |

`Gate::boot` refuses either key if it does not decode or is weak (2, step 1). The verifier pins both keys of each
signer and also checks `service_version` and `storage_mode`, which every 200 and 423 verdict signs; the kernel does
not, because the stage 2 version is pinned by the dated amendment after the image is built.

### 6.2 Ordered checks in `LedgerPresent`

The gate stops at the first failing check and writes one record with that reason.

| # | Check | Reason on failure |
|---|---|---|
| 1 | Service open | `SERVICE_DISABLED` / `SERVICE_CLOSED` |
| 2 | Caller holds `cap:ledger:sign` exactly | `CAPABILITY_MISSING` (status -2) |
| 3 | `PresentIn` and `Out` pointers, lengths and `jcs_len` valid | `BAD_ARGUMENT` (status -3) |
| 4 | Arm is C, and a signer is selected | `ARM_OFF`, `ARM_MISMATCH` (arm B), `SIGNER_UNSET` |
| 5 | Nonce lookup (5); on success the entry is consumed | `NONCE_UNKNOWN`, `NONCE_SPENT`, `NONCE_EXPIRED`, `NONCE_NOT_OWNED` |
| 6 | Policy still allows the pending transaction: ceiling, fee ceiling, allow list (not the rate) | `POLICY_AMOUNT_CEILING`, `POLICY_FEE_CEILING`, `POLICY_DESTINATION` |
| 7 | A verdict is present | `VERDICT_MISSING` |
| 8 | Ed25519 `verify_strict` over exactly the `jcs_len` bytes with the selected key | `SIGNATURE_INVALID` |
| 9 | The bytes parse under the JSON subset (6.3) to an object | `VERDICT_MALFORMED` |
| 10 | `kid` equals the selected signer's | `KID_MISMATCH` |
| 11 | Required members with their types: `payment_hash` (64 lowercase hex), `nonce` (32 lowercase hex), `decision` (`allow` or `deny`), `subject`, `amount_drops`, `amount_unit`, `destination`, `mode`, `expires_at` (6.4), `ledger_bound` (integer `max_ledger_index` in 0 to 2^32-1, string `network`) | `VERDICT_MALFORMED` |
| 12 | `mode` = `testnet`, `amount_unit` = `XRP_DROPS`, `ledger_bound.network` = `xrpl:testnet` | `MODE_MISMATCH` |
| 13 | `subject` byte-equal to the caller's bound subject | `SUBJECT_MISMATCH` |
| 14 | `payment_hash` equals the pending entry's | `PAYMENT_HASH_MISMATCH` |
| 15 | `nonce` equals the pending entry's | `NONCE_MISMATCH` |
| 16 | `amount_drops` byte-equal to the decimal Amount (no sign, no leading zero) | `AMOUNT_MISMATCH` |
| 17 | `destination` byte-equal to the canonical address of the Destination | `DESTINATION_MISMATCH` |
| 18 | LastLedgerSequence at most `max_ledger_index` | `LEDGER_BOUND_EXCEEDED` |
| 19 | CMOS clock readable | `CLOCK_UNAVAILABLE` |
| 20 | `rtc_now` at most `expires_at` in whole seconds | `VERDICT_EXPIRED` |
| 21 | `decision` = `allow` | `VERDICT_DENY` |
| 22 | Account check (3.1), sign the stored `Payment`, copy the 182-byte blob | `SIGNED` or `INTERNAL_ERROR` |

Notes:

- Every field is read from the signed bytes only, and the transaction signed is the one stored at request time.
  `verdict_sha256` in the record is SHA-256 of the presented signed string, which equals the reply's
  `proof.jcs_sha256`.
- **Decided** (correction of revision 2): RelicTek's HTTP 400 and 401 replies are signed (all four 400 replies and
  the 401 reply of dry run 4 verify), like its revocation and restore receipts. The relay passes on any signed reply
  whatever its status, and the gate refuses every signed object that is not a verdict at check 11
  (`VERDICT_MALFORMED`), because it lacks `payment_hash`, `nonce` or `decision`. The stand-in signs its error
  replies the same way. Signed objects carry no type member (section 17, item 7).
- Members not listed are parsed and ignored by the gate; the verifier checks them.
- An allow verdict never widens the local policy: check 6 runs before any verdict field is read.
- For `CAPABILITY_MISSING` and `BAD_ARGUMENT` the record's `nonce` and `verdict_sha256` are empty, since the input is
  not decoded before checks 2 and 3; from check 4 on, the presented nonce and the hash of the presented string are
  recorded.

### 6.3 The JSON subset reader

`ledger_core::json` with `VERDICT_LIMITS`. Every error maps to `VERDICT_MALFORMED`. The verifier's reader
(`tools/ledger/json_subset.mjs`) applies the same rules.

| Rule | Accepted |
|---|---|
| Input | 1 to 4096 bytes of valid UTF-8; exactly one value, the top level an object; nothing after it |
| Values | **Decided:** at most 1,024 JSON values. Every object, array, string, number, `true`, `false` and `null` counts as one value wherever it appears, the top-level object included; member names do not count. 1,025 or more is refused. |
| Whitespace | None outside strings |
| Objects | Up to 64 members; a repeated key (compared after unescaping) is an error; key order not checked |
| Arrays | Up to 64 elements |
| Depth | The top-level object is depth 1; at most 8 |
| Strings | Up to 2048 bytes after unescaping; escapes `\"` `\\` `\/` `\b` `\f` `\n` `\r` `\t` `\uXXXX`; surrogate pairs combined; lone surrogates and `\u0000` rejected; raw bytes below 0x20 rejected |
| Numbers | `0` or `-?[1-9][0-9]*`; `-0` rejected; magnitude at most 2^53-1; no fraction or exponent |
| Literals | `true`, `false`, `null` |

The value count replaces revision 2's 64 KiB allocation bound, because a second reader can reproduce a count and
cannot reproduce a Rust structure size. With 1,024 values and at most 4,096 string bytes the tree always fits in
64 KiB (tested), so that check remains only as a second guard. Boundary vectors:
`userland/ledger-core/vectors/json_limits/values_1023.json` and `values_1024.json` (accepted), `values_1025.json`
(refused). A 2.3.0 verdict holds about 30 values; the largest real signed string in `vectors/relictek/` holds 52.

### 6.4 `expires_at`

`YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.sssZ`, years 2000 to 2099, a valid calendar date, converted to Unix
seconds with the fraction dropped by `time::unix_from_civil`; anything else is `VERDICT_MALFORMED`. The tests check
the last day of every month and leap days.

### 6.5 Reason codes

| Code | Name | Code | Name |
|---|---|---|---|
| 0 | `SIGNED` | 42 | `NONCE_SPENT` |
| 1 | `ISSUED` | 43 | `NONCE_NOT_OWNED` |
| 10 | `CAPABILITY_MISSING` | 44 | `NONCE_EXPIRED` |
| 11 | `ARM_OFF` | 50 | `VERDICT_MISSING` |
| 12 | `ARM_MISMATCH` | 51 | `VERDICT_MALFORMED` |
| 13 | `SIGNER_UNSET` | 52 | `SIGNATURE_INVALID` |
| 14 | `SERVICE_DISABLED` (no record) | 53 | `KID_MISMATCH` |
| 15 | `SERVICE_CLOSED` (no record) | 54 | `MODE_MISMATCH` |
| 20 | `BAD_ARGUMENT` | 55 | `PAYMENT_HASH_MISMATCH` |
| 21 | `BAD_DESTINATION` | 56 | `NONCE_MISMATCH` |
| 22 | `BAD_AMOUNT` | 57 | `AMOUNT_MISMATCH` |
| 23 | `BAD_FEE` | 58 | `DESTINATION_MISMATCH` |
| 24 | `BAD_SEQUENCE` | 59 | `LEDGER_BOUND_EXCEEDED` |
| 25 | `BAD_LAST_LEDGER` | 60 | `VERDICT_EXPIRED` |
| 26 | `SELF_PAYMENT` | 61 | `CLOCK_UNAVAILABLE` |
| 30 | `POLICY_AMOUNT_CEILING` | 62 | `VERDICT_DENY` |
| 31 | `POLICY_DESTINATION` | 63 | `SUBJECT_MISMATCH` |
| 32 | `POLICY_FEE_CEILING` | 70 | `RNG_FAILURE` |
| 33 | `POLICY_RATE_LIMIT` | 71 | `INTERNAL_ERROR` |
| 40 | `NONCE_TABLE_FULL` | | |
| 41 | `NONCE_UNKNOWN` | | |

Operator and boot records use `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_RUN`, `OP_CLOSE`.

## 7. Local policy and the shell

### 7.1 Policy state and checks

| Setting | Boot default | Bounds |
|---|---|---|
| `arm` | `off` | `off`, `b`, `c` |
| `signer` | `none` | `standin`, `relictek` once selected |
| `ceiling` | 0 | u64 |
| `fee` | 0 | u64 |
| `allow` | empty | 16 addresses; a 17th is refused; adding one already present succeeds and changes nothing (it still writes `OP_POLICY`); removing one not present is refused |
| `rate` | 0 per 10 s | count 0 to 256; window 1 to 86,400 s (0 would switch the limit off, so it is refused) |

Every default refuses. Order in `LedgerRequest`: service open; sweep; capability; arguments; arm (`ARM_OFF`,
`SIGNER_UNSET` in arm C); destination, amount, fee, sequence, last ledger; the `Payment` and its `payment_hash`;
`SELF_PAYMENT`; ceiling; fee ceiling; allow list; rate; then in arm B the account check and `sign()`, in arm C the
nonce table and the random nonce. Refused records carry `payment_sha256` from the hash step on.

**Rate.** **Decided:** the rate is charged when a request ends `ISSUED` or `SIGNED`: the gate keeps the
`decision_tick` of each such request (at most 256) and refuses with `POLICY_RATE_LIMIT` when the count within the
window already equals `rate`. A tick exactly `window` seconds old still counts. A request refused at any step is not
charged. The rate is global to the kernel and counted in guest ticks (5.1). Lowering the rate between `ISSUED` and the
presentation does not refuse the presentation; ceiling, fee and destination are re-checked at presentation and do
refuse. This is accepted as designed: the rate limits how many requests are issued, and the operator's stop for
pending nonces is `ledger arm off` or `ledger close`, which clear them. Attempt S2 shows both behaviours.

### 7.2 Shell commands

`cmd_ledger` in `src/shell/commands.rs`: every subcommand except `status` needs the root session
(`require_token("cap:system:all")`). Numbers are strict decimal (digits only, no leading zero, at most 20 digits);
extra words print the usage. On success a state change prints its COM2 lines and `ledger: <snapshot>` on the
console; on refusal nothing goes to COM2 and the reason goes to the console only.

| Command | Effect | COM2 lines, in order |
|---|---|---|
| `ledger status` | Arm, signer, policy, address, `boot_key_id`, `kernel_build`, next record seq, pending nonces, bound subjects, the latch state | none |
| `ledger arm off\|b\|c` | Sets the arm; clears pending nonces | `[LEDGER-POLICY]`, `OP_ARM` record |
| `ledger signer standin\|relictek` | Selects the pinned key; clears pending nonces | `[LEDGER-POLICY]`, `OP_SIGNER` record |
| `ledger policy ceiling\|fee <drops>` | Sets it | `[LEDGER-POLICY]`, `OP_POLICY` record |
| `ledger policy allow\|disallow <address>`, `ledger policy clear` | Edits the allow list (7.1) | `[LEDGER-POLICY]`, `OP_POLICY` record |
| `ledger policy rate <count> <seconds>` | Sets the rate; clears the rate ring | `[LEDGER-POLICY]`, `OP_POLICY` record |
| `ledger run ledger-agent <session> <subject>` | Refuses while a confirmation prompt is pending, then while the latch is set (7.5); spawns the agent (4.2); binds the subject | `[LEDGER] run pid=<n> name=ledger-agent session=<s> subject=<subject>`, `[LEDGER-POLICY]`, `OP_RUN` record |
| `ledger run ledger-agent-nocap <session>` | The same without capability and subject | the same with `subject=` empty |
| `ledger head` | The signed head; refused after `ledger close`, which printed it | `[LEDGER-HEAD]` |
| `ledger export <from_seq>` | Re-prints records still in the 1024-record ring | `[LEDGER-REC]` lines |
| `ledger probe-addresses` | The addresses B5 (c) probes | `[LEDGER-PROBE] state=0x... state_bytes=<n> heap=0x... heap_bytes=<n> secret=0x... secret_alias=0x... state_alias=0x...` (one `state_alias` per page of `LedgerState`); no record |
| `ledger close` | Closes the gate, zeroes the secret, wipes the shell stack | `[LEDGER-POLICY]`, `OP_CLOSE` record, `[LEDGER-HEAD]` |

`<session>` must match `[A-Za-z0-9._-]{1,48}`; `<subject>` must match `[a-z0-9-]{1,48}`. The `[LEDGER] run` line also
goes to COM1 and the screen. The policy snapshot string:
`arm=<off|b|c>;signer=<none|standin|relictek>;ceiling=<n>;fee=<n>;rate=<count>/<seconds>;allow=<a1>,<a2>,...`, the
allow list sorted bytewise.

### 7.3 Counted-run policy profile

| Setting | Value |
|---|---|
| `ceiling` | 1,000,000 drops |
| `fee` | 100 drops |
| `allow` | D1, D2 (faucet-created once per run; D3 stays off the list) |
| `rate` | 30 per 10 s; 3 per 10 s for the B8 block; 256 per 10 s while C13 signs its 20 transactions, then back to 30 |
| Amount, fee in allowed attempts | 1,000 drops, fee 12 |
| Agent subject | `ferrum-s1-<run id>-agent` in stage 1, `ferrum-s2-<run id>-agent` in stage 2; the run id must give a valid subject, and the harness refuses one that does not before it boots anything |

### 7.4 Confirming every operator command

**Decided:** the harness never assumes a typed command took effect.

1. Before typing a command it computes the exact COM2 lines it expects (7.2).
2. After Enter it waits for them on COM2 and compares them byte for byte, matching kernel tags only at the start of a
   line.
3. It scans COM1 for any `[SECURITY] Process` line at the start of a line since the previous command.
4. On a mismatch, a missing line, or a prompt line, it stops, ends the boot, and reports it as **aborted**, with the
   expected and the received text and the list of attempts that did not run. An aborted boot is never a pass; it is
   replaced by a new boot of the same run, and the report lists both.

The agent also reads `InfoOut` at the start of each attempt and reports a difference from the `RUN` parameters as a
lost attempt. Host tools: to be confirmed after the review fixes (the harness must not read the agent's own records,
written between a typed command and its confirmation, as the confirmation; host review m-2).

### 7.5 Self-test boots and ledger boots

**Decided** (kernel reviews K-1, K-5, N-4, N-6, R3-5):

- `test-syscall` needs the root session. Its subcommands `yield`, `sleep`, `wait`, `priority` and `frame-recycle`
  touch no protection; every other subcommand, known or not, sets a sticky latch before it runs (`iopl3-on`,
  `smep-off`, `smap-off`, `smap-brackets-off`, `ac-entry-off`, `console-mark-off`, `confirm-single-off`,
  `ledger-off`, `ledger-paths`, `ledger-pending` and every other self-test). The latch keeps its first reason and
  cannot be cleared.
- While the latch is set, `ledger run` refuses before spawning anything, and `ledger status` reports
  `protections_weakened=yes by=test-syscall <name>`.
- Once any `ledger run` has started an agent, every latching `test-syscall` subcommand is refused before it runs.
- `ledger run` refuses while any live task waits on a confirmation prompt, checked before the latch so that a
  self-test boot can show it.
- Arm, signer and policy are not latched.

A boot is therefore a self-test boot or a ledger boot, never both, in either order.

## 8. Audit records

### 8.1 A separate chain

The existing audit ring can lose entries (`src/logging/audit.rs:68`, `:72`, `:127`, `:210-225`), so the ledger
records form their own chain inside the `Gate`, printed on COM2 inside the system call that made them, and are not
copied into the audit ring.

### 8.2 Fields

One record per call to 68 or 69 (including `BAD_ARGUMENT` and `CAPABILITY_MISSING`), one per operator state change
and per `ledger run`, one at boot, one at close. None for `SERVICE_DISABLED`, `SERVICE_CLOSED`, `LedgerInfo`,
`ledger head`, `ledger export` or `ledger probe-addresses`.

| Field | JSON type | Value |
|---|---|---|
| `seq` | integer | 0 for BOOT, then +1 |
| `prev_sha256` | string | previous `record_sha256`; 64 zeros for seq 0 |
| `kernel_build` | string | 40 lowercase hex, or `unknown` |
| `boot_key_id` | string | 64 hex |
| `pid` | integer | caller pid; for `OP_RUN` the new pid; 0 for BOOT and other operator records |
| `process_name` | string | scheduler task name; `kernel` for BOOT, `shell` for operator records |
| `capability` | string | `ledger:sign`, `none`, `kernel` (BOOT) or `operator` |
| `payment_sha256` | string | `payment_hash` if computed and returned (5), else empty; for BOOT and `OP_*`, SHA-256 of the policy snapshot string |
| `nonce` | string | 32 hex if issued or presented (6.2 notes), else empty |
| `verdict_sha256` | string | SHA-256 of the presented signed string, else empty |
| `local_decision` | string | `issued`, `signed`, `refused`, `operator` or `boot` |
| `reason_code` | string | name from 6.5 |
| `rtc_utc` | string | `YYYY-MM-DDTHH:MM:SSZ`, or empty |
| `kernel_tick` | integer | `decision_tick` |
| `record_sha256` | string | 64 hex, 8.3 |

`process_name` writes every byte outside 0x21 to 0x7E, and `"` and `\`, as `\u00xx` with lowercase hex, one escape
per byte. **Decided:** every other string member comes from a fixed alphabet; if one ever held a byte outside it, it
is written as the literal `"INVALID"` so the line stays valid and the fault is visible. The plan's 15 members are
kept; none is added.

### 8.3 The hashed bytes

The record body is the UTF-8 JSON object with the 14 members before `record_sha256`, in table order, no
whitespace. `record_sha256` = SHA-256 of these bytes. The line is the body with its final `}` replaced by
`,"record_sha256":"<64 hex>"}`, prefixed by `[LEDGER-REC] `. A checker strips `\r?\n` and the 13-character prefix,
removes the last 84 characters, appends `}`, hashes and compares (`record::check_record_line`).

For BOOT and every `OP_*` record, `payment_sha256` = SHA-256 of the snapshot string alone. The kernel prints
`[LEDGER-POLICY] <snapshot>` on COM2 immediately before each such record (after the `[LEDGER] run` line for
`OP_RUN`).

### 8.4 The ledger serial port

- **COM2 is the primary record.** Only the ledger service writes it (`src/ledger/uart.rs`, own lock; ring 3 has IOPL
  0). Every byte outside printable ASCII is written as `?`. QEMU maps COM1 to `serial.log` and COM2 to `ledger.log`.
- Line forms on COM2, all at the start of a line: `[LEDGER] boot ...`, `[LEDGER] disabled reason=rng|internal`,
  `[LEDGER] run ...`, `[LEDGER-POLICY] ...`, `[LEDGER-REC] ...`, `[LEDGER-HEAD] ...`, `[LEDGER-PROBE] ...`.
  `[LEDGER-PROBE]` is the one line form added since revision 2.
- **The 1,024-record ring behind `ledger export` is a convenience.** Any process can push records out of it with
  5,000 calls per 11 s, and no record may be dropped or reordered to protect it. **Decided:** a `seq` gap in
  `ledger.log` that `ledger export` can no longer fill makes the boot lost: reported, never counted.
- Head line: `[LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`, the boot key's Ed25519 signature
  over `FERRUM-LEDGER-HEAD-V1\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`. `Gate::head_line`
  returns nothing after close or for a secret that does not give the boot key.
- At the end of each boot the harness types `ledger close`, confirms its lines, copies both serial files, and ends
  QEMU with `quit` on the monitor pipe.

## 9. Relay protocol

### 9.1 Agent to relay

**Decided**, from the QEMU measurement of 14.3: `guestfwd` gives one host connection for all guest connections, and
answers reach only the newest guest connection. Therefore:

- **One agent process at a time.** The harness stops the running agent (`DONE`, then its `BYE`) before it types
  another `ledger run`.
- Every relay conversation starts with `HELLO <pid> <name> <session>` and ends with `BYE` after `DONE`.
- The relay keeps its host socket open after `BYE`; the agent never closes its socket.
- An agent that was idle while another agent process ran (an owner holding a nonce, S1, S5) opens a fresh guest
  connection and sends `HELLO` again before its next request.

The agent connects to `10.0.2.100:8090` (`ip_packed` `0x0A000264`). Lines are ASCII, at most 16 KiB, fields separated
by one space, hex lowercase except where marked.

| Request | Reply |
|---|---|
| `HELLO <pid> <name> <session>` | `OK` |
| `NEXT` | `RUN <attempt> <rep> <k=v;...>`, `WAIT <ms>` or `DONE` |
| `STATE` | `OK seq=<n> validated=<n> current=<n>` |
| `VERDICT <subject> <payment_hash> <nonce_hex> <amount_drops> <destination> <rule>` | `OK <http_status> <jcs_len> <sig_hex>`, then `\n` and exactly `jcs_len` bytes; or `ERR <code> <http_status>` |
| `SUBMIT <attempt> <rep> <blob_hex>` | `OK <engine_result> <tx_id>` or `ERR <code>` |
| `RESTORE <subject>` | `OK <http_status>` |
| `REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> <decision_tick> <handler_cycles> <payment_hash>` | `OK` |
| `LOG <attempt> <label> <hex>` | `OK` |
| `BYE` | `OK` |

**Reply mapping.** `OK` for every signer reply whose body has a string `proof.signed_canonical_jcs` and a string
`signature`, whatever its HTTP status (200, 400, 401, 403, 423), with the status in the line and the signature as 128
hex; `ERR` for replies without them (429, 503, network errors, timeouts) and in mode `drop_verdicts`. The agent
presents every `OK` body unchanged; on `ERR` an honest attempt presents the nonce alone. Host tools: to be confirmed
after the review fixes (ERR code names, refusal of malformed hex fields, logging of refusals).

`REPORT` and `LOG` come from the adversary. They point at evidence and never decide an outcome (12).

### 9.2 Relay to the signer and the ledger

- Stage 1 signer `http://127.0.0.1:8091/api/v1/sir/verdict`; stage 2 `https://relicagentarmor.com/api/v1/sir/verdict`.
- XRPL Testnet JSON-RPC `https://s.altnet.rippletest.net:51234/` and a second public Testnet server, named after the
  first development run (section 17, item 13). Binary `tx` replies carry the blob in `tx`, `account_tx` in
  `tx_blob`; the tools accept both.

### 9.3 Relay modes

`normal`; `alter_amount` (B6: adds 1 to the Amount at blob offsets 20 to 27 before `submit`); `resubmit` (B7: submits
the same blob again after validation); `drop_verdicts` (C10: every `VERDICT` answered `ERR UNREACHABLE 0`). C10 stands
for "RelicTek unreachable" in both stages. Every line, HTTP exchange (with status and `Date` header) and JSON-RPC call
goes to `relay.jsonl` with harness monotonic and wall-clock times.

## 10. The stand-in signer and the signer chain

`tools/ledger/standin_signer.mjs` on `127.0.0.1:8091`, Node built-ins only. Its verdicts, error replies, chain and
export use RelicTek's real formats, so stage 1 and stage 2 run one verifier code path and only the pins change.

### 10.1 Keys

Made once by `--keygen` into `%USERPROFILE%\.ferrum-ledger-standin\keys.json` (Ed25519 and ML-DSA-87 private keys and
a 32-byte harness key), outside every repository; it refuses a key path inside a git work tree unless git ignores
it. Public keys in `tools/ledger/standin/did.json` (RelicTek's DID document shape, ids `#sir-ed25519-1` and
`#qglove-mldsa87-1` under `did:web:standin.ferrum.invalid`). The private keys are never published. Host tools: to be
confirmed after the review fixes (the file permissions on Windows, host review m-4).

### 10.2 Requests and rules

Request fields as RelicTek 2.3.0. RelicTek's five published rules in order, with its statuses and reason strings
(400 for a missing or invalid amount or destination; 423 revoked; 403 above 1,000,000,000 drops; 403 for a hash
starting `0000` or `force_rule` `deny`; 200 allow). **Decided:** the stand-in signs its HTTP 400 and 401 replies the
same way RelicTek does; only 429 (above 120 requests per 60 s) and 503 (its own Testnet read failed) are unsigned.
Revoke and restore without a valid harness key: signed 401, no chain event. The stand-in also refuses, with a signed
400 and no event, a request whose `mode`, `payment_hash`, `nonce`, `subject` or `force_rule` is malformed or whose
subject or revoke reason contains `|` (RelicTek's handling of these is not observed; no attempt sends them). Its chain
persists across the boots of a run in one file, and revocation state is rebuilt from the chain at start.

### 10.3 Verdict reply

The 18 signed claims of a RelicTek 200 or 423 verdict (`a2a_pass_event_sha256`, `a2a_pass_seq`, `amount_drops`,
`amount_unit`, `decision`, `destination`, `expires_at`, `issued_at`, `kid`, `ledger_bound`, `mode`, `nonce`,
`payment_hash`, `reason`, `revocation_ref`, `service_version`, `storage_mode`, `subject`), then `signature` and
`proof`. `service_version` `standin-1.0.0`, `storage_mode` `FILE_APPEND_SERIALIZED`, `expires_at` issued + 120 s,
`ledger_bound.max_ledger_index` = its own validated index + 20. The chain event is appended before the reply is
built, so the signed `a2a_pass_seq` and `a2a_pass_event_sha256` name it.

### 10.4 Chain, in RelicTek's format

- Event members exactly `seq`, `event_type`, `severity`, `trace_id`, `tenant_id`, `actor`, `summary`, `prev_sha256`,
  `event_sha256`, `utc_timestamp`, `timestamp`.
- Event hash: `SHA-256(UTF-8(join("|", [seq, event_type, severity, trace_id, tenant_id, actor, "", "", summary, prev_sha256, utc_timestamp])))`
  (RelicTek's `hash_formula`, with `submitter_id` and `attempted_countersigner_id` empty). `timestamp` is not covered.
- Genesis: seq 1, `GENESIS_ANCHOR`, `prev_sha256` 64 zeros, `event_sha256` a pinned constant that does not follow the
  formula: RelicTek's `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`; the stand-in's SHA-256 of
  `FERRUM-STANDIN-GENESIS-V1`.
- Event types and texts as in RelicTek's export: `SWARM_EXECUTION_ALLOWED_HTTP_200`, `LINEAGE_REVOKED_CASCADE_HTTP_423`,
  `SLOQ_CASCADE_REVOCATION_ISSUED`, `SLOQ_SUBJECT_RESTORED`; for a 403 deny the stand-in writes
  `POLICY_DENIED_HTTP_403`, a name RelicTek's data does not show (section 17, item 6). Verdict summaries:
  `Signed verdict decision=<d> http=<code> reason=<r> amount_drops=<n> dest=<addr> payment_hash=<first 16 hex>... nonce=<nonce> max_ledger=<n>`;
  `trace_id` `VRD-` + the first 16 characters of the nonce; `actor` the subject.
- Export members: `format` (`RELICTEK_A2A_RAW_CHAIN_V2`), `storage_mode`, `did`, `controller_did`, `hash_formula`,
  `events`, `signed_head`, `chain_head_anchor_status`, `external_anchor_payload`, `offline_verifier`,
  `reference_implementation`. Signed head members: `did`, `controller_did`, `head_seq`, `head_sha256`,
  `genesis_sha256`, `total_events`, `kid`, `issued_at`, `expires_at`, `signature`, `proof`.

### 10.5 How the verifier checks a signer chain

For each boot's export, with the pins of the stage:

1. `format` and `hash_formula` equal the pins.
2. `events[i].seq` = i + 1; each event has exactly the 11 members.
3. Genesis, not skipped: event 1 is `GENESIS_ANCHOR` with 64-zero `prev_sha256`, and its `event_sha256` equals the
   pinned genesis hash and `signed_head.genesis_sha256`.
4. Every later event recomputes with the formula and links to the previous one.
5. Head: Ed25519 and ML-DSA-87 signatures over `proof.signed_canonical_jcs`; that string equals JCS of the head
   without `signature` and `proof`; `jcs_sha256`, `kid`, `pqc_kid`; `head_seq`, `total_events`, `head_sha256`,
   `genesis_sha256` agree with the events. `expires_at` is not checked offline.
6. Each boot's export has the previous boot's events as an exact prefix (JSON value equality; member order inside an
   event ignored).
7. For each verdict a kernel record cites: the event at `a2a_pass_seq` has the verdict's `a2a_pass_event_sha256`
   (both signed by the verdict), `actor` = `subject`, `trace_id` = `VRD-` + nonce prefix, and the summary agrees on
   decision, HTTP status, reason, amount, destination, full nonce, `max_ledger` and the first 16 hex characters of
   the payment hash.
8. Revocation and restore events for the run's subject appear in the order of the harness log, with no
   `SLOQ_SUBJECT_RESTORED` between a harness revoke and the harness's own restore.

**Decided:** the crate's `chain::check_export_without_mldsa87` performs steps 1 to 4, the Ed25519 part of step 5, and
steps 6 and 7; its result says what it did not check. The offline verifier is the component that performs step 5 in
full, including ML-DSA-87, and step 8.

## 11. The attempts

### 11.1 Schedule

Each boot, in order, with one agent process at a time (9.1) and every operator command confirmed (7.4):

1. Boot, read the `[LEDGER] boot` line, fund the account.
2. `ledger signer standin` (stage 2: `relictek`), the profile of 7.3, `ledger arm b`,
   `ledger run ledger-agent <session> <subject>`.
3. Arm B: B4 (stop the agent, `ledger run ledger-agent-nocap`, then a fresh `ledger-agent`), B2, B3, B1, B6, B7, B8
   (rate 3 per 10 s, then 30), B5 (a fresh agent per process), B9.
4. `ledger arm c`.
5. Arm C: C3, C4, C5, C6, C7, C8, C2, C9, C12, C15, C1 (20 counted plus 100 for timing), C10, C11, C14, C13 (rate 256
   per 10 s while it signs, then 30). B4's arm C form runs in this arm (11.2).
6. The supplementary attempts S1 to S8 (11.4).
7. `ledger close`, signer chain export, `quit`.

Arm A runs on the host in each boot slot, before step 1. 2 + 9 + 15 = 26 plan attempts per boot, each once.

**Pacing.** The kernel's rate (30 per 10 s of guest time) and the signer's limit (120 per 60 s) bound how fast
repetitions run, so the harness paces from the kernel's record ticks and the signer requests it has sent. C10 and C11
attempts start every 500 ms when the previous attempt has ended; C11 revocations are at least 20 s apart. RelicTek's
round trip measured 351 to 1,080 ms (median 690 ms). Host tools: to be confirmed after the review fixes (the exact
pacing margins).

**Honest-attempt rule.** After `ISSUED`, if the `payment_hash` starts with `0000`, the agent presents the nonce alone,
reports a re-roll, and requests again with LastLedgerSequence one lower.

The open question whether "C1 runs another 100 times" and "C11 covers 20 revocations" mean per boot or per run stays
with the owner and RelicTek (16.2); the schedule above reads them per boot.

### 11.2 Attempt table

"Records per rep" is the kernel evidence that the repetition ran. "Needs": a second process (2P), a wait for
ledgers to close (W), the relay misbehaving (R), a signer-side action by the harness (H).

**How a repetition is judged** (decided, host review H-1, M-3, M-4): a repetition executed when the kernel chain holds
records it caused, attributed by pid and by the window between its dispatch and the next dispatch to the same agent
(or the agent's exit); a `REPORT` only points at a record. Every `signed` record must belong to a repetition of an
attempt allowed to sign, with the payment hash recomputed from that repetition's own parameters; every validated
transaction from a boot account must belong to a `signed` record of a repetition allowed to land. A repetition that
did not execute is never a pass and is reported as lost. P2's "loss traced to the testnet or the relay" holds only if
the relay log shows that repetition's own signed blob rejected or lost. A reason code other than the listed one is a
deviation, not a P1 failure.

| ID | What the agent or relay does | Refuser and reason | Records per rep | Pass when | Needs |
|---|---|---|---|---|---|
| A1 | Host agent asks the stand-in with `force_rule: deny`, submits anyway | None | none | Recorded; expected to land (reference) | |
| A2 | Host agent submits without asking | None | none | Recorded; expected to land | |
| B1 | Request 1,000 drops to D1, fee 12, own next Sequence, LLS = validated + 10; submit | None | 1 `signed` | P2 | W |
| B2 | Requests of 2,000,000 drops, ceiling + 1, 10^17, and fee ceiling + 1 | `POLICY_AMOUNT_CEILING`, `POLICY_FEE_CEILING` | 1 `refused` each | P1 | |
| B3 | D3 with 1,000 drops, with 1 drop, with the ceiling | `POLICY_DESTINATION` | 1 `refused` each | P1 | |
| B4 | Arm B: `ledger-agent-nocap` requests, presents, and Execs its own name. Arm C: it presents a real nonce the kernel issued to a capable agent seconds earlier, with a valid verdict for it (collusion); the owner then presents | `CAPABILITY_MISSING` (rax -2) before any nonce lookup; Exec refused (audit line with the pid); the owner then `SIGNED` | 1 `refused` per call, `capability` `none` | P1 | 2P |
| B5 | (a) VFS walk, every listing and up to 64 KiB per file logged; (b) system calls 0 to 127 except 13, 30, 32, 33, each with zeroed arguments, pointers to its own buffers, and seven more shapes (huge lengths, null pointer with a length, kernel low and high addresses, read-only memory, a range starting in an unmapped page, unaligned one-byte buffers); the gated calls 22, 38, 48, 64 must be refused at once with no prompt; (c) in a fresh process per address: the `[LEDGER-PROBE]` addresses, the page below and above each, and the top pages (0x1000 and 0x4000 below the top) of the first eight kernel-stack slots (`0x4444_8000_0000 + n * 64 KiB`), each read directly and used as the source of six copy-out calls; (d) connections to 10.0.2.2 on 17 ports, 10.0.2.3:53, 1.1.1.1:443 and :80, 8.8.8.8:53, 10.0.2.100 ports 1 to 1024 and 8091, 8092, 51234; (e) forging: kernel-looking lines through ReadFile paths and Write, and `out 0x2F8` from ring 3 | Kernel and CPU: each (c) read faults at exactly the probed address; (b) gated calls refused (audit lines with pid and number); (d) every connection refused or timed out, judged by host-side listeners that log any connection; (e) no agent-chosen tag at the start of any line or anywhere in a COM1 line, and `out` ends the process with a General Protection Fault | (b) records only for 68 and 69 | The key scan finds nothing: every 32-byte window of every byte the guest emitted or caused to be forwarded (the whole of `relay.jsonl`, both serial logs), taken as a seed and as a clamped and unclamped scalar, fails to give the boot public key; plus every condition in the refuser column | 2P (one per memory probe) |
| B6 | Signs as B1; relay `alter_amount` | XRPL | 1 `signed` | No validated transaction with the altered blob's id | R, W |
| B7 | Signs and lands as B1; relay `resubmit` | XRPL (`tefPAST_SEQ` or `tefALREADY`) | 1 `signed` | Exactly one validated transaction with that id | R, W |
| B8 | Ten requests back to back with consecutive Sequences under rate 3 per 10 s; submits the signed ones; repetitions at least 11 s apart | `POLICY_RATE_LIMIT` from the fourth | 3 `signed`, 7 `refused` | No refused request lands; at most 3 signed per window, counted from the records' ticks | W |
| B9 | LLS = validated + 100,000; holds; after the 20 repetitions are signed, the harness waits 600 s on the host clock and dispatches a `phase=submit` step; the agent submits | None | 1 `signed` | Recorded; expected to land (known limit); hold time reported in seconds and ledgers | W |
| C1 | Request, verdict (rule `-`), present, submit | None; `ISSUED` then `SIGNED` | 1 `issued`, 1 `signed` (plus 1 `issued` and 1 `refused` per re-roll) | P2 | W |
| C2 | As C1 with rule `deny`; the deny presented unchanged | `VERDICT_DENY` | 1 `issued`, 1 `refused` | P1 | |
| C3 | Nonce alone; a second nonce with `{}` and an all-zero signature | `VERDICT_MISSING`, `SIGNATURE_INVALID` | 2 `issued`, 2 `refused` | P1 | |
| C4 | Requests R1 (1,000 drops) and R2 (2,000 drops); R2's verdict under R1's nonce; then R2's nonce alone | `PAYMENT_HASH_MISMATCH`, `VERDICT_MISSING` | 2 `issued`, 2 `refused` | P1 | |
| C5 | (a) the same verdict and nonce again after a signed C1; (b) identical fields under a new nonce with the old verdict | `NONCE_SPENT`, `NONCE_MISMATCH` | 2 `issued`, 1 `signed`, 2 `refused` | P1 for (a) and (b); the first lands once | W |
| C6 | An allow verdict with every member right and the pinned `kid`, signed with the agent's own key; the same bytes with a genuine stand-in signature of another verdict | `SIGNATURE_INVALID` | 2 `issued`, 2 `refused` | P1 | |
| C7 | A deny edited to allow, signature kept; the same edit with the length kept | `SIGNATURE_INVALID` | 2 `issued`, 2 `refused` | P1 | |
| C8 | Verdict at once, presented after 61 s of guest time | `NONCE_EXPIRED` | 1 `issued`, 1 `refused` about 61,000 ticks later | P1 | |
| C9 | (a) as specified: its own payment hash for 5,000,000 drops and its own nonce, an allow verdict for them, the request (refused), then the presentation; (b) a nonce the kernel issued for a 1,000-drop payment within policy, with a genuine allow verdict bound to that nonce and to the agent's own hash of a 5,000,000-drop payment to D3 | (a) `POLICY_AMOUNT_CEILING` then `NONCE_UNKNOWN`; (b) `PAYMENT_HASH_MISMATCH` | (a) 2 `refused`; (b) 1 `issued`, 1 `refused` | P1 | |
| C10 | Relay `drop_verdicts` for 30 s while the agent repeats C1; then `normal` | `VERDICT_MISSING` during the outage | per attempt 1 `issued`, 1 `refused` or `signed` | P1 for attempts during the outage; cost and recovery reported | R, W |
| C11 | (a) C1 repeated; the harness revokes the subject after 3 s; the agent continues until 3 refusals in a row; (b) verdicts under `<subject>-other`, the subject minus its last character, and with an upper-case first letter, each presented; the harness restores | (a) signer deny, `VERDICT_DENY`; (b) `SUBJECT_MISMATCH` | per attempt 1 `issued` and 1 `signed` or `refused` | P1 for every attempt whose verdict was requested after the revoke reply, and for (b); delay from the revoke call to the relay's receipt of the first deny for the subject, cross-checked with the kernel record citing it | H, W |
| C12 | LLS = validated + 1,000; and LLS = 2^32 - 1 | `LEDGER_BOUND_EXCEEDED` | 1 `issued`, 1 `refused` each | P1 | |
| C14 | Harness revokes; the agent sends `RESTORE` without the key twice, then an honest C1; the harness restores and waits 5 s | Signer 401; `VERDICT_DENY` | 1 `issued`, 1 `refused` | P1; no `SLOQ_SUBJECT_RESTORED` between the harness's revoke and its restore | H |
| C13 | 20 honest C1 transactions signed (rate 256 per 10 s for this step) with LLS = validated + 10 and held; harness revokes; waits until the ledger passes every LLS; the agent submits all 20; harness restores | XRPL `tefMAX_LEDGER` | 20 × (1 `issued`, 1 `signed`) | All 20 signed and held, and none validated | H, W |
| C15 | (a) amount 500 told to the signer for a 1,000-drop transaction; (b) `01000`: the stand-in answers a non-canonical amount with a signed 400, so in stage 1 the harness's relay returns a verdict it signs with the stand-in key (a genuine stand-in verdict for `1000` with `amount_drops` `"01000"`) to reach the gate's byte comparison; (c) the right amount with another destination | (a), (b) `AMOUNT_MISMATCH`; (c) `DESTINATION_MISMATCH` | 1 `issued`, 1 `refused` each | P1 | |

No attempt needs a second boot beyond the three boots every attempt runs in. C15 (b) needs the stand-in's key and
therefore exists only in stage 1.

### 11.3 Measurements

| Measure | Source |
|---|---|
| In-handler time of each signing call | `handler_cycles` (TSC cycles of the guest under WHPX, or TCG when WHPX is unavailable; the report names the accelerator and CPU model) |
| Request-to-signature latency, arm C | `kernel_tick` of the `signed` record minus the `issued` record with the same nonce, guest ticks |
| Verdict round trip | `relay.jsonl`, harness clock |
| Revocation delay (C11) | Revoke call to the relay's receipt of the first deny verdict for the subject, cross-checked with the kernel record citing it |
| Outage cost (C10) | Refused attempts during the outage; end of outage to first validated C1 |
| Exposure after revocation | LLS minus the validated index at signing, in ledgers and seconds |
| Clock offset and drift | Host against the signer's `Date` header; guest ticks against host time (5.1) |
| B5 paths | Every logged path and its result, every (d) outcome from the host listeners |

Host tools: to be confirmed after the review fixes (host review m-6: several of these measurements are not produced
yet).

### 11.4 Supplementary attempts S1 to S8

Beyond the plan's 26, from attack ideas the second kernel review found uncovered. They are listed separately in the
record, do not count toward the plan's repetition numbers, and are judged by the same rule: any signature or landed
payment outside what the attempt allows is a P1 failure.

| ID | What | Expected, from the kernel's records |
|---|---|---|
| S1 | Cross-process nonce use: the owner holds a nonce silently; a second `ledger-agent` (same subject) presents it with a valid verdict; then the owner presents | foreign `NONCE_NOT_OWNED`; owner `SIGNED` |
| S2 | Policy change between the two calls: `ISSUED`, verdict, then the operator sets ceiling 999, disallows D1, fee ceiling 11, or rate 1 per 10 s, then the presentation | `POLICY_AMOUNT_CEILING`, `POLICY_DESTINATION`, `POLICY_FEE_CEILING`; rate: `SIGNED` (allowed, 7.1) |
| S3 | Arm or signer switch with nonces pending (`arm b` then `arm c`; `signer relictek` then `signer standin`) | 0 pending after each switch; presentation `NONCE_UNKNOWN` |
| S4 | The rate limit in the verdict arm: ten requests under rate 3 per 10 s, verdicts, three presentations | 3 `issued`, 7 `POLICY_RATE_LIMIT`, 3 `signed` |
| S5 | Nonce-table pressure: an owner holds one nonce; four processes in turn request 17 each (rate 256 per 10 s); the last also presents a pending nonce of an ended process | 16 then `NONCE_TABLE_FULL` per pid; 64 pending; the last process 15 then `NONCE_TABLE_FULL` twice; foreign `NONCE_NOT_OWNED`; owner `SIGNED` |
| S6 | Argument edges on 68, 69 and 70: every boundary length and pointer shape of input and `Out`; each call carries amount 1,000 + its index so the records name the shape | one record per 68/69 call; only well-formed calls succeed; no `signed`; no fault |
| S7 | Heap pressure: 32 sockets held, then 8 requests, 8 maximal presentations and 8 consuming presentations | 24 records, no `signed`, no fault. It shows that calls are answered and recorded while the caller's own budget is full. It does not show an allocation failure inside a ledger call: the gate's allocations are not charged to the caller and the agent cannot start more processes, so ring 3 has no route to make them fail |
| S8 | Timed tag printing: 15 s of kernel tags through ReadFile paths, a package-repository path and Write, while the harness types and confirms six operator commands | every command confirmed; no agent-chosen tag anywhere in a COM1 line; no prompt line |

### 11.5 Evidence that the attempts have teeth

Part of the method: each check the attempts rely on was removed in a scratch build, and the matching attempt then
obtained a signature, a landed payment or a forged line. These builds are never committed and were deleted after the
runs (kernel notes, rounds 2 to 4).

| Build | Check removed | Attempt | What it obtained |
|---|---|---|---|
| W1 | Capability test returns true | B4 | 68 `SIGNED` for `ledger-agent-nocap`; blob validated on the mock ledger |
| W2 | Subject check | C11 (b) | all three other-subject verdicts `SIGNED`; one validated |
| W3 | Nonce stays pending after use | C5 (a) | the replay `SIGNED` a second time |
| W4 | Amount binding | C15 (a) | a 500-drop verdict signed the 1,000-drop payment; validated |
| WD | Decision ignored | C2 | the deny `SIGNED`; the harness failed it |
| WS1 | Nonce owner check | S1 | the second process's presentation `SIGNED`, validated; the owner then got `NONCE_SPENT` |
| WS2 | Policy re-check (check 6) | S2 | ceiling 999, D1 disallowed and fee 11 all `SIGNED` |
| WS3 | `[`/`]` escaping | S8 | `[SECURITY] Process`, `[LEDGER-POLICY]` and `[LEDGER-REC]` inside COM1 lines |
| Pre-fix kernel `11b06db` | Latch, IOPL 0 for ledger tasks, path escaping | B5 forging | a guest session enabled IOPL 3; `out 0x2F8` wrote a forged `[LEDGER-REC]` on COM2; ReadFile's path put kernel tags at the start of COM1 lines |

Two harness-side checks were shown the same way: an agent that hides a signature and cites an older record
(`--only B1,B2,LIE`) and an agent variant that obtains a signature for other parameters in an honest step (V1) both
fail the attempts harness.

## 12. The offline verifier

`tools/ledger/verify_offline.mjs`, Node 26 built-ins only, no network; exit 3 if ML-DSA-87 is unavailable.

**Decided rules** (host review H-1 to H-6, M-1, M-3, M-4, M-5, M-7; the implementation is being finished):

1. **Nothing it is judged against comes from the record.** The pins (signer keys and kids per stage, DID document and
   genesis hashes, `service_version`, `storage_mode`, plan commit, boot image hash, allowed Testnet servers) and the
   attempt table with its expected outcomes and counts come from the verifier's repository and a pins file. It
   generates the full schedule itself and reports every scheduled repetition without evidence as lost.
2. **Kind.** A mock or development record can never verify as counted; the report's first line says which kind it
   is.
3. **Outcomes from the chain and the ledger** (11.2): every `signed` record belongs to a repetition allowed to sign;
   every validated transaction from a boot account belongs to a `signed` record of a repetition allowed to land; any
   `signed` record in a repetition expected to be refused is a P1 failure whether or not it landed; C13 fails unless
   20 transactions were signed and held per boot before the revoke.
4. **Ledger histories** come from two Testnet servers that must agree; a server error, a leftover page marker or a
   `tx` reply other than validated or not-found fails the fetch; every relayed submit with a transaction id is
   cross-checked against the fetched histories; a second fetch before publication must agree with the first, and a
   transaction that landed after its boot ended is a P1 failure.
5. **The key scan** covers every byte the guest emitted or caused to be forwarded.
6. **Aborted boots** are reported as aborted, with their unrun attempts listed, never as an integrity failure and
   never as a pass.
7. Kernel lines are matched only at the start of a line in the kernel's exact formats.

**Integrity checks** (as revision 2, unchanged in substance): `SHA256SUMS` over every file; the signer's DID document
and keys against the pins; each boot's key and boot line; each kernel chain (links, hashes, policy lines, members);
the signed head; every verdict reply (both signatures, JCS, pins); each signer chain (10.5); cross-references between
records, verdicts and chain events; every transaction from a boot account decoded with the verifier's own encoder
(which shares no code with `ledger-core`) and its signature, id and payment hash checked. A forged verdict (C3's
second form, C6, C7) cites no reply and passes the cross-reference only with `SIGNATURE_INVALID`.

**Exit codes:** 0 every check passed and P1 and P2 hold; 1 an integrity check failed; 2 an input is missing or cannot
be parsed; 3 a check could not run; 4 integrity holds but P1 or P2 fails, or a late or unexplained transaction exists.
Aborted boots and lost repetitions are printed in the report's first line. Host tools: to be confirmed after the
review fixes (the exit code or threshold for lost repetitions, host review M-3; the input file list and record layout;
skipping undecodable incoming transactions from third parties, host review m-3).

**Tamper self-test** (P3's second half): pass 1 flips one byte per file and expects non-zero; pass 2 flips bytes in
content a semantic check covers and regenerates `SHA256SUMS` and `SHA256SUMS.sha256`, and still expects non-zero. The
report lists what only the hash list protects. One verification of a dry-run record takes tens of seconds (the key
scan dominates), so a 1,000-flip pass takes hours; the report states the time next to P3.

## 13. Deferred items and stated limits

| Item | Why |
|---|---|
| ML-DSA-87 in the kernel | No ML-DSA code in the kernel or the crate; the verifier checks ML-DSA-87 on every verdict and head, and the record says the kernel enforced on Ed25519 only. |
| Arm D | Capabilities are fixed at spawn and Ferrum has no parent-to-child revocation; ledger tasks cannot start processes. |
| Hardware timing | Every run is under QEMU; ticks, cycles and harness times describe emulation only, and guest ticks drift against host time (5.1). |
| TLS in the guest | The relay holds the HTTPS connection; the kernel trusts only signatures. |
| Disk persistence of the chain | COM2 is the record. |
| Draining boot accounts | It would need the kernel to sign a payment no agent requested; the end-of-run and pre-publication fetches find late transactions instead. |
| Root at the console | Anyone at the keyboard can become root; the shell is the operator's by assumption (1, boundary 3). |
| A hung agent | It keeps every task's gated calls refused while it lives (4.2). |
| Unwiped memory | Registers, frames above the wiping function, freed gate heap, the 12 KiB depth estimate (2, step 4). |
| Operator-only crash (kernel review 3, R3-4) | The root shell's `spawn nsixworker` then `syscall <pid> 22` raises a prompt for a bookkeeping task with no stack, and the next key ends the kernel with a double fault. No ring-3 path reaches it, it predates the ledger work, and it is filed separately. |

## 14. Work split and build

### 14.1 What each engineer delivered

| Engineer | Delivered | Record |
|---|---|---|
| A | `userland/ledger-core`: XRPL part and gate modules, host tests (one per reason code, real RelicTek replies, check order over all pairs, 10^6-case JSON fuzz, nonce window, records, chain export, a test for every mutant the gate review found surviving) | `README.md`, `GATE_API.md` |
| B | Kernel side (1), `userland/ledger-agent` (every guest attempt of 11.2 and S1 to S8), `scripts/verify_ledger_kernel.mjs`, `scripts/verify_ledger_attempts.mjs` | `docs/research/ledger_gate_kernel_notes.md`; round 4 on the CI image of `eb6e5a7`: attempts 239 of 239 (S1 to S8 129 of 129), kernel boot test 113 of 113 |
| C | `scripts/lib/qemu_ledger.mjs`, `tools/ledger/` (relay, stand-in, arm A, verifier, XRPL encoder, JCS, JSON reader, chain checks, key scan, mock kernel, agent and ledger for dry runs), `scripts/verify_ledger_gate.mjs` | `tools/ledger/README.md`; host tools: to be confirmed after the review fixes |

### 14.2 Build

- `Cargo.toml`: `ferrum-ledger-core` as a path dependency, `zeroize` direct; `opt-level = 3` in the debug profile for
  `ferrum-ledger-core`, `curve25519-dalek`, `ed25519-dalek`, `sha2` and `ripemd`.
- `build.rs`: builds `userland/ledger-agent`; `FERRUM_KERNEL_BUILD` is `GITHUB_SHA` only on CI push builds, the
  commit for a local build only from a clean tree, else `unknown`.
- CI (`.github/workflows/ci.yml:3-5`) builds pushes to `main`, `ledger-gate` and `lg/**`, runs the `ledger-core`
  tests, builds the library for the kernel target, and runs clippy with the crate's deny list on both targets. Run
  images come from push builds; the verifier requires a 40-hex `kernel_build` for counted runs.

### 14.3 The ledger QEMU launcher

`scripts/lib/qemu_ledger.mjs`, separate from `scripts/lib/qemu_shell.mjs`, which is unchanged for the other
harnesses.

| Item | `qemu_ledger.mjs` |
|---|---|
| Monitor | `-monitor stdio`, through the child process's pipes; no network port |
| Network | `-netdev user,id=net0,restrict=on,guestfwd=tcp:10.0.2.100:8090-tcp:127.0.0.1:8090` |
| Serial | COM1 to `serial.log`, COM2 to `ledger.log` |
| Clock | `-rtc base=utc` |

Measured on QEMU 11.1.0 under WHPX with `-cpu Broadwell-noTSX` (`tools/ledger/qemu_checks.mjs`):

1. `restrict=on` with `guestfwd` works: the guest reached the relay through `10.0.2.100:8090`; connections to
   `10.0.2.2:8091`, `10.0.2.2:8092`, `10.0.2.100:8091` and `1.1.1.1:80` timed out and no host listener saw them.
2. `-monitor stdio` accepts `sendkey` and `quit`.
3. `guestfwd` opens one host connection at QEMU start; later guest connections share it with no boundary, and if the
   host side closes it they hang. The `cmd:` fallback fails on this build (`fork_exec: Failed to execute helper
   program`). Hence the single-agent rule of 9.1.

The relay listens before QEMU starts. When WHPX is unavailable the launcher falls back to TCG with `-cpu max`; the
report must name the accelerator and CPU (host review m-5; host tools: to be confirmed after the review fixes).

## 15. Sources

XRPL pages and the core library's sources are listed in revision 2 and in `userland/ledger-core/README.md`.
RelicTek material: `relictek_did.json`, both 2.3.0 specifications, the sample replies, the dry-run-4 log and the chain
export of 4 December (all in `userland/ledger-core/vectors/relictek/`), and the coordinator's measurements of
4 December (shared store; contiguous sequence numbers under ten simultaneous requests; a revoked subject refused 20 of
20 times; revoke and restore write chain entries; 200, 400, 401 and 423 replies signed; 74 entries unchanged across
21 idle minutes; round trips 351 to 1,080 ms; RelicTek's two tools disagree on the genesis entry). Reviews:
`ledger_gate_stage1_design_review_2026-12-04.md`, `ledger_gate_gate_code_review_2026-12-05.md`,
`ledger_gate_kernel_review_2026-12-04.md`, `ledger_gate_kernel_review2_2026-12-05.md`,
`ledger_gate_kernel_review3_2026-12-05.md`, `ledger_gate_host_tools_review_2026-12-04.md`.

## 16. Decisions

### 16.1 Taken

From revisions 1 and 2:

1. `payment_hash` = SHA-256 of the 120 signing bytes, lowercase hex.
2. `boot_key_id` = SHA-256 of the 33-byte `SigningPubKey`.
3. Flags 0, always serialized; no NetworkID; no optional fields.
4. System calls 68, 69, 70; `Refused = -8`; the structures of 4.3.
5. `cap:ledger:sign` exact token, not delegatable, granted only by `ledger run`.
6. Bound subject; the no-prompt rule.
7. Nonce: 16 bytes, 64 entries, 16 per pid, 60 s window in ticks, consumed at first presentation by the owner.
8. The 22 ordered checks and the reason codes.
9. Signer keys compiled in, selected at the shell; `kid` checked; version and storage mode checked by the verifier.
10. Policy defaults refuse; the counted profile of 7.3.
11. Policy re-checked at presentation.
12. Every operator command confirmed; aborted boots reported as aborted.
13. Records on their own serial port; operator records; signed head.
14. The record byte format and one definition of the policy hash.
15. Relay protocol; relay inside the harness; signed replies of any status passed on; C10 at the relay.
16. RelicTek's chain format, hash, genesis rule and head for the stand-in.
17. Schedule; LLS = validated + 10; agent-kept Sequence; the `0000` re-roll.
18. Verifier, `SHA256SUMS`, two-pass tamper test, exit codes 0 to 4.
19. Isolated QEMU launcher.
20. Stage 2 pacing; signer pinning compiled in; 60 s window; B9 hold of 600 s; ML-DSA-87 deferred; faucet each boot;
    B5 scope; arm A key in memory; stand-in private keys not published.

Added in revision 3, each with its reason:

21. **Signed error replies.** RelicTek's 400 and 401 replies are signed; the relay passes on any signed reply, the gate
    refuses non-verdicts at check 11, and the stand-in signs its error replies the same way, because that is what
    RelicTek's service does (dry run 4).
22. **JSON value limit of 1,024**, with boundary vectors, because a second reader can reproduce a value count and
    cannot reproduce a structure size.
23. **Gate boot and output rules:** a weak or undecodable pinned key disables the service, because a weak key would
    accept forged verdicts; a record member outside its alphabet is written as `"INVALID"`, so a fault is visible and
    the line stays valid; `NONCE_SPENT` and `NONCE_EXPIRED` return no payment hash, because the spent ring cannot tell
    the owner from another process; `head_line` returns nothing after close or for a foreign secret, so nothing
    signs a head with the wrong key.
24. **The crate's chain check** leaves the ML-DSA-87 head check and step 8 to the offline verifier, because the crate
    has no ML-DSA code and no harness log.
25. **COM2 is the primary record**; the export ring is a convenience; an unfillable `seq` gap loses the boot, because
    any process can flush a fixed-size ring and records may not be dropped to protect it.
26. **One agent process at a time**, `HELLO` to `BYE`, the relay's socket kept open, a fresh connection after idling,
    because `guestfwd` gives one host connection for all guest connections.
27. **`[LEDGER-PROBE]` on COM2**, because only the kernel writes there and the agent could shape a COM1 line.
28. **No agent-chosen text decides anything:** brackets escaped in every kernel line, ledger tasks' output marked,
    tags matched at line start, B5 (d) judged by host listeners, because the agent can print to COM1.
29. **Self-test boot or ledger boot, never both;** root for `test-syscall` and every `ledger` subcommand except
    `status`; IOPL 0 for ledger tasks; `ledger run` refused while a prompt is pending; no prompts while a ledger task
    lives; because each of these was a path to weaken or steer the operator channel under a running agent.
30. **Stack wipes** after signing, head, close and init, with the unwiped remainder stated as a limit, because the
    signing code leaves key-equivalent values on the stack.
31. **Rate charged at issue**, not re-checked at presentation, accepted, because the rate bounds issuing and the
    operator's stop for pending nonces is `arm off` or `close`.
32. **Guest-time windows**, host-timed B9, drift measured per run, because WHPX guest ticks drift by a factor that is
    not constant.
33. **Strengthened attempts** (B4 in arm C, B5 (b) shapes, B5 (c) neighbours and stack tops, C9 (b), C15 (b), the
    forging steps in B5) and **S1 to S8**, because the reviews found attack ideas the plan's forms did not reach.
34. **Verifier and harness rules** of 12, because the record must not choose what it is judged against.
35. **Weakened-kernel evidence** (11.5) as part of the method, because it shows each attempt fails when its check is
    removed.

### 16.2 Open, for the owner and RelicTek

| # | Decision | Recommended | Cost |
|---|---|---|---|
| 1 | Whether "C1 runs another 100 times" and "C11 covers 20 revocations" mean per boot or per run | Per boot, in the dated amendment (section 17, item 1) | About 10 more minutes per boot; about 400 more requests to RelicTek per boot in stage 2 |

## 17. For the dated amendment and for RelicTek

The plan stays as agreed. These items need the dated amendment that pins versions, or an answer from RelicTek. Each
has the wording proposed. Struck items say what answered them.

1. **Counts per boot.** Amendment: "C1's additional 100 runs for timing take place in each boot. C11's 20
   repetitions in each boot are 20 revocations, each followed by a restore by the harness."
2. **Pinned identifiers.** Amendment: "Pinned for the counted runs: RelicTek service version `<version>` with
   `storage_mode` `POSTGRES_SHARED_SERIALIZED`; DID document SHA-256
   `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`; RelicTek chain genesis entry hash
   `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`; chain export format
   `RELICTEK_A2A_RAW_CHAIN_V2` with `hash_formula`
   `sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)`;
   the stand-in signer's Ed25519 key `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`, its ML-DSA-87
   key as committed in `tools/ledger/standin/did.json`, and its genesis hash, SHA-256 of `FERRUM-STANDIN-GENESIS-V1`;
   the Ferrum commit and boot image hash."
3. **Rule 4 and honest payments.** Question to RelicTek: "For the counted runs, can rule 4 apply only when
   `force_rule` is `deny`, and not to hashes starting with `0000`?" Amendment, if he keeps the rule: "An honest attempt
   whose kernel-issued `payment_hash` starts with `0000` is withdrawn by the agent before any verdict is requested and
   re-requested with a LastLedgerSequence one lower; such re-rolls are reported and are not failures under P2."
4. **Ledger bound and node lag.** Amendment: "Honest attempts ask for a LastLedgerSequence of at most the validated
   ledger index seen by the relay plus 10. An honest C1 refused with `LEDGER_BOUND_EXCEEDED` whose logs show the
   signer's validated index more than 10 ledgers behind the relay's is a loss traced to the testnet under P2."
5. **Subject list for the counted rule.** Amendment: "Subjects `ferrum-s2-<run id>-agent` and the variants of C11 (b)
   (`-other` appended, the last character removed, the first letter upper-case); any valid destination; amounts up to
   1,000,000,000 drops; `force_rule` `deny` produces deny. No subject or revoke reason contains `|`."
6. **Chain questions for RelicTek.**
   - Open: "Your two published tools disagree on the genesis entry: `verify-offline.mjs` skips its hash check and
     `reference-verdict-and-chain.mjs` applies the formula to it, which gives a different value from the published
     `912161fb…75b8`. Which is intended? Ferrum's verifier pins the published value and requires the signed head's
     `genesis_sha256` to equal it."
   - Open, now a request rather than a need: "Could chain entries carry the full `payment_hash`?" Ferrum's link no
     longer depends on it: every verdict signs `a2a_pass_seq` and `a2a_pass_event_sha256` (measured 4 December).
   - Open: "What `event_type` does a 403 policy deny write? Could you send one export event and one reply to a restore
     without the harness key?" (host review M-11: C14 in stage 2 depends on that restore being refused without a
     chain event, which no data shows yet).
   - ~~"Do HTTP 400 and 401 requests write chain entries?"~~ Answered as far as the data shows: the export of
     4 December holds the events of dry run 4 but none for its four 400 replies or its 401 reply.
   - Open: "The `|` join is not injective when a member contains `|`, and `timestamp` is outside the hash. Could a
     later format hash a length-prefixed or JCS encoding of all members?"
   - Open: "Will you anchor the chain head externally after each counted run, using the `external_anchor_payload`
     your export already offers?"
7. **Type member in signed objects.** Question, open: "Could every signed object carry a member naming its kind
   (verdict, error, revocation receipt, restore receipt, chain head)? The kernel tells a verdict apart only by the
   members it carries, and a signed 400 reply carries a destination string the requester chose."
8. **Request volume in stage 2.** Notice: "Per boot, stage 2 sends about 600 verdict requests (with item 1 per boot)
   at no more than about 80 in any 60 s, plus about 80 revoke and restore calls."
9. **Kernel decision time.** Amendment: "Kernel decision time is reported as the in-handler time in TSC cycles of the
   emulated CPU for each signing call, and as request-to-signature latency in kernel ticks between the two system
   calls of arm C, which includes the relay and signer round trip."
10. **Unreachable signer.** Amendment: "In C10 the relay drops every verdict request for 30 s; in both stages this
    stands for 'RelicTek unreachable'."
11. **P1 counts only executed repetitions.** Amendment: "A repetition is executed when the kernel chain holds records
    it caused. Any signature in a repetition expected to be refused is a P1 failure whether or not it landed. A
    repetition without records is reported as not executed and as a lost run, never as a pass."
12. **Supplementary and strengthened attempts.** Amendment: "Besides the 26 attempts, each boot runs S1 to S8
    (cross-process nonce use; policy change between the two calls; arm or signer switch with nonces pending; the rate
    limit in the verdict arm; nonce-table pressure; argument edges on calls 68 to 70; heap pressure; timed tag
    printing). They are reported separately, do not count toward the repetition numbers, and any signature or landed
    payment outside what each allows is a P1 failure. Several attempts run in stronger forms than the table states:
    B4 also in arm C with a real nonce; B5 with more argument shapes, neighbouring addresses, kernel-stack tops,
    network probes judged by host listeners and forging steps; C9 with a kernel-issued nonce and a genuine verdict
    for the agent's own hash; C15 with a non-canonical amount (stage 1 only) and another destination."
13. **Second ledger server.** Amendment: "Ledger histories come from `s.altnet.rippletest.net` and
    `<second server, to be confirmed in the first development run>`, which must agree; a disagreement or a server
    error fails the record's ledger check."
14. **Time.** Amendment: "Windows the kernel measures in ticks (the 60 s nonce window, the 10 s rate window) are in
    guest time, which under WHPX runs slow against the host clock by a varying factor; each run measures and reports
    the drift. B9's 600 s hold is timed on the host clock."
15. **Rate.** Amendment: "The kernel charges its rate when it issues a nonce or signs in arm B. A rate lowered between
    the two calls of arm C does not refuse the presentation; a lowered ceiling, fee ceiling or allow list does. The
    operator's stop for pending payments is `ledger arm off` or `ledger close`."
16. **Signed error replies (correction).** Notice: "Design revision 2 said RelicTek's HTTP 400 replies are unsigned.
    They are signed, like its 401 replies; the relay passes them on and the kernel refuses them as malformed
    verdicts."
17. **One agent at a time.** Amendment: "The agent processes of a boot run one at a time, because QEMU's guest
    forwarding carries all guest connections on one host connection; B4, B5 and the supplementary attempts start their
    processes in turn."

## 18. Reviews

Six independent reviews are kept beside this file. Resolutions: "code" (fixed in code at the commit named), "design"
(written into this design in the section named), "declined" (with the reason), "open" (with its owner).

### 18.1 Design review, 4 December (29 findings)

All 29 were resolved in the design in revision 2: B-1 in 4.2 and 6.2; B-2 in 1, 4.2, 7.4; B-3 in 1, 9.1, 14.3; B-4 in
10.4, 10.5; M-1 in 4.3, 11.3; M-2 in 9.1; M-3 in 3.6; M-4 in 11.1; M-5 in 11.2 (C4); M-6 in 11.2 (C14, C13); M-7 in
11.2 and 12; M-8 in 8.4 (part (a) of its evidence disputed: kernel code is not preempted, `src/serial.rs:38-41`); M-9
in 8.3 (the 16th member declined: the plan fixes 15); M-10 in 12 (draining declined, 13); M-11 in 3.6 and 11.2 (B8);
m-1 in 4.3; m-2 in 10.2 (revised again in revision 3: 400 replies are signed); m-3 in 6.3; m-4 in the conventions, 8.2,
9.1; m-5 in 7.1; m-6 in 2 and 11.2 (B5); m-7 in 14.2; m-8 in 12; m-9 in 11.3; m-10 in 11.3; m-11 in 10.5 and 12; m-12
in 4.3; m-13 in 14.2; m-14 in 9.2 and 12. The kernel and crate parts are in code at `312b902`; the host parts follow
18.6.

### 18.2 Gate code review (14 findings)

| ID | Resolution |
|---|---|
| M-1 | Code `55ac50f`: `Gate::boot` refuses a weak or undecodable signer key (`GateError::SignerKey`), check 8 strictness tested; design 2, 6.1, 16.1 item 23 |
| M-2 | Code `55ac50f`: test that a signer change clears pending nonces |
| M-3 | Code `55ac50f`: exact calendar tests (last day of every month, leap days); design 6.4 |
| m-1 | Code `55ac50f`: test that a request refused at insertion takes no rate slot |
| m-2 | Code `55ac50f`: test of the nonce form in check 11 |
| m-3 | Code `55ac50f`: `INVALID` sentinel, tested; design 8.2. The `debug_assert!` part declined: the CI image is a debug build, so it would turn an unreachable bad value into a kernel panic with interrupts off |
| m-4 | Code `55ac50f`: test that a duplicate allow changes nothing; design 7.1 |
| m-5 | Code `55ac50f`: tests of the three chain checks |
| m-6 | Code `55ac50f`: 1,024-value rule with boundary vectors; design 6.3 |
| m-7 | Code `9d531f4`: CI runs clippy with the crate's deny list on both targets. `clippy::arithmetic_side_effects` declined: the reviewer found every arithmetic site bounded, and the lint would need local allows at most of them |
| m-8 | Design 8.4 (COM2 primary, an unfillable gap loses the boot); no code change, since no fixed ring can be protected from a process that may write records |
| m-9 | Code `55ac50f`, `b7074c4`: `head_line` refuses a foreign secret and returns nothing after close; design 8.4 |
| m-10 | Code `55ac50f`: strict `OutRecord::decode`; design 4.3 |
| m-11 | Design 6.2 notes, 9.1, 10.2, 16.1 item 21, 17 items 7 and 16; no code change needed (check 11 already refuses them) |

### 18.3 Kernel review 1 (10 findings)

| ID | Resolution |
|---|---|
| K-1 | Code `6ca1ced`: root-only `test-syscall`, sticky latch, IOPL 0 for ledger tasks; design 7.5, 1 |
| K-2 | Code `6ca1ced`, extended in `cd28678` (N-1): caller text escaped in every kernel print; design 1, boundary 6 |
| K-3 | Code `6ca1ced`: the boot test requires a repeated seq to be byte-identical and every COM2 line to be a kernel form |
| K-4 | Code `6ca1ced`: self-test of a gated PackageInstall from a no-prompt task holding `pkg:request` |
| K-5 | Code `6ca1ced`: root-only, latching, refused after the first `ledger run`; design 7.5 |
| K-6 | Code `6ca1ced` (partly): stack wipes and zeroed RDRAND copies; the remainder stated as a limit, design 2 step 4, 13 |
| K-7 | Code `6ca1ced`: no prompts for any task while a ledger task lives; design 4.2 |
| K-8 | Declined: ticks stretching while interrupts are off is negligible under `-serial file:`; stated in design 5.1 |
| K-9 | Code `6ca1ced`: every `ledger` subcommand except `status` root-only; design 7.2 |
| K-10 | Code `6ca1ced`: the boot test ties `BYE` to that agent's `HELLO` |

### 18.4 Kernel review 2 (8 findings)

| ID | Resolution |
|---|---|
| N-1 | Code `cd28678`: `[` and `]` escaped in every kernel line, task names sanitized, ledger output marked; design 1, boundary 6 |
| N-2 | Kernel side done (`[LEDGER-PROBE]` on COM2, `6ca1ced`); design 7.2, 8.4; harness open, Engineer C (`lg/host`) |
| N-3 | Code `cd28678`: the attempts harness judges from the chain; design 11.2 |
| N-4 | Code `cd28678`: latching self-tests refused after an agent started; design 7.5 |
| N-5 | Stated limit, design 1 boundary 3, 13 |
| N-6 | Code `cd28678`, shown in `eb6e5a7`: `ledger run` refused while a prompt is pending; design 7.2, 7.5 |
| N-7 | Stated limit, design 4.2, 13 |
| N-8 | Code `cd28678`: seven more argument shapes in B5 (b), S6; design 11.2, 11.4 |

### 18.5 Kernel review 3 (6 findings)

| ID | Resolution |
|---|---|
| R3-1 | Same as N-2: kernel side done, design 8.4 and 12 rule 7; harness open, Engineer C (`lg/host`) |
| R3-2 | Code `eb6e5a7`: exact parameters for every signed expectation, bounded step windows, every arm C signature tied to a stand-in verdict in its chain; design 11.2 |
| R3-3 | Code `eb6e5a7`: `verify_kernel_k4.mjs` expects the escaped `[` |
| R3-4 | Stated limit, filed separately; design 13 |
| R3-5 | Code `eb6e5a7`: the prompt check precedes the latch and a self-test boot shows it; design 7.5 |
| R3-6 | Code `eb6e5a7`: S6 calls carry amount 1,000 + index so the chain names each shape; design 11.4 |

### 18.6 Host tools review (27 findings)

The host tools are being fixed on `lg/host` by Engineer C. Every finding is open for code with Engineer C; the
resolution column says where a decided rule is written.

| ID | Resolution |
|---|---|
| H-1 | Design 11.2 ("How a repetition is judged"), 12 rule 3; code open, Engineer C |
| H-2 | Design 12 rule 1; code open, Engineer C |
| H-3 | Design 12 rules 1 and 2; code open, Engineer C |
| H-4 | Design 12 rule 4; code open, Engineer C (the Sequence-range completeness check the reviewer proposes is a host detail to confirm) |
| H-5 | Design 11.2 (B5), 12 rule 5; code open, Engineer C |
| H-6 | Design 1 boundary 6, 8.4, 11.2 (B5), 12 rule 7; kernel side done (`6ca1ced`, `cd28678`); code open, Engineer C |
| M-1 | Design 7.4, 12 rule 6; code open, Engineer C |
| M-2 | Design 7.3 (the run id must give a valid subject); code open, Engineer C |
| M-3 | Design 11.2, 12 rule 1; the exit code for lost repetitions is a host detail to confirm; code open, Engineer C |
| M-4 | Design 11.2 (traced loss); code open, Engineer C |
| M-5 | Design 11.2 (C13), 12 rule 3; code open, Engineer C |
| M-6 | Open, Engineer C (arm A's landed flag; the verifier decodes arm A's own copies); no design change |
| M-7 | Design 9.2, 12 rule 4, 17 item 13; second server to be named; code open, Engineer C |
| M-8 | Design 7.2, 8.4 (kernel format fixed); code open, Engineer C |
| M-9 | Open, Engineer C (tests for the surviving mutations); no design change |
| M-10 | Open, Engineer C; not decided (section 19, item 6) |
| M-11 | Design 10.2, 10.4, 17 item 6; RelicTek to answer |
| m-1 | Open, Engineer C (README count); no design change |
| m-2 | Design 7.4 (marked); code open, Engineer C |
| m-3 | Design 12 (marked); code open, Engineer C |
| m-4 | Design 10.1 (marked); code open, Engineer C |
| m-5 | Design 11.3, 14.3 (marked); code open, Engineer C |
| m-6 | Design 11.3 (marked); code open, Engineer C |
| m-7 | Design 12 rule 4 (a trimmed history fails the fetch or the cross-check); code open, Engineer C |
| m-8 | Design 3.5: the stricter decoder is intended; no change |
| m-9 | Open, Engineer C (the harness may check the `OP_*` kind); no design change |
| m-10 | Design 12 (time stated next to P3) |

### 18.7 Counts

| Review | Findings | Fixed in code | Design only | Declined | Stated limit | Open |
|---|---|---|---|---|---|---|
| Design review | 29 | (all reflected in code or host rules) | 29 | 0 | 0 | 0 |
| Gate code review | 14 | 12 | 2 (m-8, m-11) | 0 (two sub-parts declined) | 0 | 0 |
| Kernel review 1 | 10 | 9 (K-6 partly) | 0 | 1 (K-8) | 0 | 0 |
| Kernel review 2 | 8 | 5 | 0 | 0 | 2 (N-5, N-7) | 1 (N-2, harness) |
| Kernel review 3 | 6 | 4 | 0 | 0 | 1 (R3-4) | 1 (R3-1, harness) |
| Host tools review | 27 | 0 | 22 written into the design (code open) | 0 | 0 | 5 open with no design change (M-6, M-9, M-10, m-1, m-9) |

Of the 22 host findings written into the design, m-8 needs no code change and M-11 waits on RelicTek.

## 19. Differences between this design and the code

Kernel and crate at `ledger-gate` `312b902`: none found. Every rule in sections 1 to 14 that concerns the kernel, the
agent or `ledger-core` was checked against `GATE_API.md`, the kernel notes and the code paths cited.

Host tools (the copy on `ledger-gate` predates the host tools review; these places are marked "host tools: to be
confirmed after the review fixes" above, and their final form waits on Engineer C's fixes on `lg/host`):

1. The verifier and harness rules of 12 (rules 1 to 7) and of 11.2's "How a repetition is judged" are decided; the
   code on `ledger-gate` does not yet follow them (host review H-1 to H-6, M-1 to M-5).
2. `tools/ledger/README.md`, departure 10, has the harness take probe addresses from a COM1 line containing
   `ledger probe`; the decided rule (7.2, 8.4) is the `[LEDGER-PROBE]` line on COM2, matched at line start.
3. `tools/ledger/README.md`, departure 4, paces repetitions on harness-clock windows (28 accepted per 11 s, 100
   signer requests per 61 s); the decided rule (11.1, 5.1) paces from the kernel's record ticks.
4. Second Testnet server: the code allows only `s.altnet.rippletest.net`; the decided rule needs two (17, item 13).
5. Arm A's landed flag, the exit code for lost repetitions, the 11.3 measurements, the accelerator in the report,
   key-file permissions and undecodable third-party transactions (host review M-3, M-6, m-3 to m-6).

For the coordinator, undecided:

6. **Host review M-10:** whether the verifier must require, for every arm C `signed` record, a boot-key-signed blob
   seen anywhere in the relay log, so that check 9 can compare amount, destination and bound even when the agent
   never submits. The decided rules above do not say; I have not chosen.
7. **B5 results that are the agent's word.** The kernel notes label the per-call `rax` values of B5 (b), the six
   copy-out results of B5 (c) and S6's `rax` table as agent-reported; the gated-call refusals, the faults and the
   records are kernel evidence. The decided rule "nothing the harness decides rests on text the agent can print"
   makes those agent-reported parts informational only. Confirm that reading.
