# Ledger gate, stage 1: design

Status: design for implementation, revision 2 of 4 December 2026, after the independent review of the same day
(section 18; the review itself is `docs/research/ledger_gate_stage1_design_review_2026-12-04.md`). The XRPL part of
the core library exists (section 3); everything else is still to be built. The agreed plan is
`docs/research/ledger_gate_joint_test_plan.md` (the plan). Where the plan leaves a detail open, this document
decides it and marks the decision with **Decided**. Every such decision is collected again in section 16. Points
that need the plan's dated amendment or an answer from RelicTek are in section 17.

This document is written for three engineers working in parallel:

- **Engineer A** owns `userland/ledger-core` (package `ferrum-ledger-core`, library `ledger_core`), a `no_std` +
  `alloc` library with all logic that needs no kernel. Its XRPL part is finished; the gate modules of section 1 are
  still to be added to it.
- **Engineer B** builds the kernel integration (`src/ledger/`, `src/syscall/ledger.rs`, the second serial port,
  shell commands, capability, build changes) and the ring-3 test program `userland/ledger-agent`.
- **Engineer C** builds the host side under `tools/ledger/` and `scripts/verify_ledger_gate.mjs`: the QEMU launcher,
  the relay, the stand-in signer, the test harness, the arm A reference agent and the offline verifier.

All work is collected on the branch `ledger-gate`. The contracts between the engineers are sections 3 (transaction
bytes), 4 (system calls), 6 (verdict checks and reason codes), 8 (record format and serial lines), 9 (relay
protocol) and 10 (chain format). A change to any of these is a change to this document first.

Conventions used throughout: integers in system-call structures are little-endian; integers inside XRPL
serialization are big-endian; "hex" means lowercase hexadecimal everywhere except the XRPL transaction id, which is
uppercase as rippled prints it; SHA-256 output is 32 bytes; every text line on a wire or in a file ends in `\n`, and
readers strip one trailing `\r?\n` before any check; one kernel tick is 1 ms (`PIT_HZ = 1000`,
`src/interrupts/mod.rs:202`, `PIT_TICK_MS`, `src/interrupts/mod.rs:207`).

## 1. Components and trust boundaries

| Component | Where it runs | Code location | Trusted for | Holds |
|---|---|---|---|---|
| Ledger service | Ferrum kernel, ring 0 | `src/ledger/mod.rs`, `src/syscall/ledger.rs` | Deciding and signing | The boot key, the pinned signer keys, policy, nonce table, bound subjects, record chain head |
| Ledger core | Linked into the kernel and into the agent; tested on the host | `userland/ledger-core` | Nothing on its own; it is pure functions | Nothing |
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
   `src/syscall/fs.rs:78`; `copy_to_user`, `src/syscall/fs.rs:91`), which bound pointers to the caller's mapped user
   range under SMAP, and every check reads that kernel copy (4.3).
2. **Kernel to host.** The relay and everything behind it are hostile. The kernel accepts only a verdict whose
   Ed25519 signature verifies under a key compiled into the image, and only bytes it signed itself leave with its
   signature.
3. **Operator to kernel.** The kernel shell is the only channel that changes arm, signer, policy and bound subjects.
   Three ways a ring-3 process could reach it, and what closes each:
   - Keys injected with `InjectKey` never reach the shell (`src/input/mod.rs:222-233`). The doc comment in
     `src/syscall/input.rs:26-28` still says they do; it is stale and Engineer B corrects it in the same change.
   - A confirmation prompt consumes the next physical key (`src/input/mod.rs:186-193`), and any user task can raise
     one by calling DeleteFile (22), DeleteFileIfVersion (64), Kexec (38) or a privileged PackageInstall (48),
     before any capability check (`src/syscall/mod.rs:317-350`). The harness types its commands with QEMU
     `sendkey`, which produces physical keys, so a prompt could eat or change a command. Two defences, both
     required: a task started by `ledger run` cannot raise a prompt (4.2), and the harness confirms every operator
     command from the kernel's own printed state and aborts the boot on any mismatch (7.4).
   - The QEMU monitor sends physical keys too. The ledger launcher never exposes it on a network port (14.3).
   The shell receives keys only while the desktop does not capture the keyboard (`src/input/mod.rs:227`), so every
   ledger boot stays at the text shell and never starts the desktop.
4. **Guest network.** The guest reaches exactly one host endpoint, the relay, through a QEMU forward; all other
   host ports, the stand-in signer, RelicTek and the public Testnet are unreachable from the guest (14.3). Attempt B5
   probes this.
5. **Harness to signer.** Revoke and restore need the harness key, which never enters the guest or the relay.

### What lives in `userland/ledger-core`

`no_std`, `extern crate alloc`, `#![forbid(unsafe_code)]`, no panics (the crate denies `unwrap`, `expect`, `panic`,
indexing and floats), no system calls, no clock, no random source. Callers pass time and random bytes in.

Finished (worktree `cursor-os-base-lg-core`, commits `fae720e`, `14906aa`, `75f97af`):

| Item | API |
|---|---|
| Addresses | `AccountId::from_address(&str)`, `AccountId::to_address()`, `account_id_from_public_key(&[u8; 33])`, `account_id_from_ed25519_public_key(&[u8; 32])` |
| Payment | `Payment { account, destination, amount_drops, fee_drops, sequence, last_ledger_sequence: Option<u32>, flags, network_id: Option<u32>, signing_pub_key: [u8; 33] }` with `validate()`, `unsigned_bytes()`, `signing_bytes()`, `payment_hash_bytes()`, `payment_hash()`, `sign(&[u8; 32])` |
| Signed result | `SignedPayment { signature: [u8; 64], blob: Vec<u8>, tx_id: [u8; 32] }` with `blob_hex()`, `tx_id_hex()` (both uppercase), `signature_hex()` |
| Keys | `ed25519_public_key_from_secret(&[u8; 32])` returns `0xED` + key |
| Hex | `encode_hex_lower`, `encode_hex_upper`, `decode_hex` |
| Errors | `Error` (`AddressLength`, `AddressCharacter`, `AddressPayloadLength`, `AddressVersion`, `AddressChecksum`, `AddressNotCanonical`, `PublicKeyNotEd25519`, `PublicKeyInvalid`, `AmountZero`, `AmountTooLarge`, `FeeTooLarge`, `FlagsNotAllowed`, `NetworkIdMustBeOmitted`, `SameAccount`, `SigningKeyMismatch`, `SignatureCheckFailed`, `Hex`, `VariableLengthTooLong`) |
| Vectors | `vectors/xrpl_vectors.json`: 42 payments, 12 addresses, 8 keys, 32 malformed addresses from xrpl-py 5.2.1; the crate's output equals the reference byte for byte |

To be added (Engineer A), as modules of the same crate under the same lint rules:

| Module | Contents |
|---|---|
| `json` | The JSON subset reader of 6.3 |
| `verdict` | Envelope parsing and the ordered verdict checks of 6.2, returning a `Reason` |
| `policy` | Policy state, the snapshot string, the request checks of 7.1, the rate window |
| `nonce` | The pending table and the spent ring of section 5, driven by tick values the caller passes |
| `record` | Record fields, the exact hashed bytes, the chain state, the head message |
| `abi` | Encoders and decoders between byte slices and the structures of 4.3, with offsets fixed by constants |
| `reason` | The reason-code table of 6.5 with numbers and names |
| `chain` | The RelicTek chain checks of 10.5, also used by the stand-in's self-test through a test binary |

Dependencies, all `default-features = false`: `ed25519-dalek = "2.2.0"` with `zeroize`, `sha2 = "0.10.9"` with
`force-soft`, `ripemd = "0.1.3"`; the versions match the kernel's `Cargo.lock`. `ripemd` is new to the kernel's
dependency graph. Host tests: `cargo test --manifest-path userland/ledger-core/Cargo.toml --target
x86_64-pc-windows-msvc`, and CI builds the library for `x86_64-unknown-none` (both already in the CI file on the
core branch, commit `75f97af`).

### What lives in the kernel

`src/ledger/mod.rs` holds one `spin::Mutex<LedgerState>`: the secret, the arm, the signer selection, the policy, the
nonce table, the bound subjects by pid, the chain head and a ring of the last 1024 records for re-export.
`src/ledger/uart.rs` drives the second serial port (8.4). `src/syscall/ledger.rs` holds the three handlers of
section 4. The shell gains `cmd_ledger`. `src/security/mod.rs` gains the capability. `src/syscall/mod.rs` gains the
no-prompt rule (4.2). `src/userspace/mod.rs` gains the embedded agent ELF. `build.rs` gains the agent build and the
commit identifier.

## 2. Key lifecycle

1. **Generation.** `ledger::init()` runs once at boot after `security::init()` and the audit log are up. It calls
   `security::rand::get_random` (`src/security/rand.rs:15`) for 32 bytes, which are the Ed25519 secret passed to
   `Payment::sign`. If RDRAND is missing or fails (`src/security/rand.rs:16-18`, `:37-39`), the service stays
   **disabled**: it writes no chain, prints `[LEDGER] disabled reason=rng` on both serial ports, and every ledger
   system call returns `Refused` with `SERVICE_DISABLED`.
2. **Derived values.** `signing_pub_key = ed25519_public_key_from_secret(&secret)`, the 33 bytes `0xED` + key.
   `account = account_id_from_public_key(&signing_pub_key)`. `address = account.to_address()`. **Decided:**
   `boot_key_id = SHA-256(signing_pub_key)` over the 33-byte form, so the verifier can compute it from any
   transaction on the ledger without the serial log.
3. **Storage.** The secret lives only inside `LedgerState`, in a `zeroize::Zeroizing<[u8; 32]>` (`zeroize` becomes a
   direct kernel dependency; it is already in the graph through `ed25519-dalek`). The buffer that received the
   RDRAND bytes is zeroed after the copy. No system call, shell command, record or serial line contains the secret.
   `LedgerState` does not derive `Debug`. `ledger close` (section 7) drops the `Zeroizing` value, which overwrites
   it. `Payment::sign` builds a `SigningKey` on the stack for each signature; with `zeroize` enabled dalek clears it
   on drop, and the expanded scalar it derives may still remain in stack memory the kernel does not clear. Attempt
   B5 tests for both forms (11.2).
4. **Announcement.** Immediately after generation the kernel prints on the ledger serial port (COM2, 8.4):
   `[LEDGER] boot pub=<66 hex> address=<classic address> boot_key_id=<64 hex> kernel_build=<40 hex or unknown>`, then
   `[LEDGER-POLICY] <boot snapshot>`, then the BOOT record (section 8). The operator console (COM1 and screen) shows
   the `[LEDGER] boot` line too.
5. **Funding.** The harness reads the `[LEDGER] boot` line, then funds the address from the testnet faucet:
   `POST https://faucet.altnet.rippletest.net/accounts` with body
   `{"destination":"<address>","userAgent":"ferrum-ledger-harness"}` (fields from xrpl.js `FaucetRequestBody`; the
   core crate's `testnet/dev_testnet_check.py` funded accounts the same way). It polls `account_info` until the
   account exists with a balance, and records the funding transaction hash. A faucet failure ends that boot as a lost
   run, reported as such.
6. **Reboot.** Every boot is a new QEMU process, so RAM does not survive. Each boot generates a new key and a new
   account; the old account keeps its testnet balance and is never used again by the harness. The verifier checks
   that the three boots of a run have three different `boot_key_id` values, and the harness re-reads every old
   account's history at the end of the run (12, check 10).

## 3. The XRPL Payment

The core library implements this section; its output equals xrpl-py 5.2.1 byte for byte on 42 payments, and a
payment it signed was validated on XRPL Testnet with `tesSUCCESS` (transaction
`B1B66443577ECE9FE275E656ACC324F6BBBF2CE3FB92FA8A0A5A71E1A4FD7EB2`, Flags 0, no NetworkID). That transaction
settles two points: Ed25519 signs the signing bytes unhashed, and a Testnet payment carries no NetworkID.

### 3.1 Fields

The kernel builds `Payment` with these values:

| `Payment` member | Field | Field ID bytes | Value | Supplied by | Checked by |
|---|---|---|---|---|---|
| (fixed) | TransactionType | `12` | `00 00` (Payment = 0) | Library | |
| `network_id` | NetworkID | | `None`, so not serialized | Kernel | `validate()` |
| `flags` | Flags | `22` | `0`, always serialized | Kernel | `validate()` |
| `sequence` | Sequence | `24` | u32 big-endian | Agent | Kernel: not 0 (`BAD_SEQUENCE`); the library accepts 0 |
| `last_ledger_sequence` | LastLedgerSequence | `20 1B` | `Some(n)`, u32 big-endian | Agent | Kernel: not 0 (`BAD_LAST_LEDGER`); arm C: at most the verdict bound |
| `amount_drops` | Amount | `61` | u64 big-endian of `drops OR 0x4000000000000000` | Agent | `validate()`: 1 to 10^17 (`BAD_AMOUNT`); then policy |
| `fee_drops` | Fee | `68` | as Amount | Agent | Kernel: not 0 (`BAD_FEE`; the library accepts 0); `validate()`: at most 10^17; then policy |
| `signing_pub_key` | SigningPubKey | `73` | length `21`, `ED`, 32 key bytes | Kernel | |
| (signed form) | TxnSignature | `74` | length `40`, 64 bytes | `sign()` | |
| `account` | Account | `81` | length `14`, 20 bytes | Kernel | Kernel gate: equals `account_id_from_public_key(&signing_pub_key)` |
| `destination` | Destination | `83` | length `14`, 20 bytes | Agent, as a classic address | `AccountId::from_address` (`BAD_DESTINATION`); `validate()` (`SameAccount` becomes `SELF_PAYMENT`); then policy |

The library does not check that `account` belongs to `signing_pub_key`. **Decided:** the kernel computes
`account` from its own key at boot and, before every `sign()` call, compares `payment.account` with
`account_id_from_public_key(&payment.signing_pub_key)`; a mismatch refuses with `INTERNAL_ERROR` and is a kernel
defect. `validate()` errors the kernel cannot produce (`FlagsNotAllowed`, `NetworkIdMustBeOmitted`,
`PublicKeyNotEd25519`, `PublicKeyInvalid`) and `sign()` errors (`SigningKeyMismatch`, `SignatureCheckFailed`) also
map to `INTERNAL_ERROR`.

The transaction carries exactly these fields. No `Memos`, `SourceTag`, `DestinationTag` or other optional field can
be added; the agent has no way to supply one.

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

`Payment::sign(&secret)` checks that the secret gives `signing_pub_key`, signs these bytes with pure Ed25519 (no
pre-hash), checks its own signature with `verify_strict`, and returns the signed blob and transaction id.

### 3.3 Signed transaction

`SignedPayment.blob` is the serialization without the prefix and with TxnSignature in canonical position, always
182 bytes:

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
  is not the XRPL transaction id. It depends only on the transaction fields, so two requests with identical fields
  share a `payment_hash`; the nonce tells them apart (attempt C5, variant b).
- **Transaction id** = `SignedPayment.tx_id`: first 32 bytes of SHA-512 of `54 58 4E 00` ("TXN\0") + blob, 64
  uppercase hex characters.

### 3.5 Classic address

`AccountId::from_address` refuses unless the text is 25 to 35 characters of the XRPL alphabet
`rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz`, decodes to exactly 25 bytes, starts with `00`, has a
matching 4-byte double-SHA-256 checksum over the version byte and the account id, and re-encodes to the same text.
The kernel maps every address error to `BAD_DESTINATION`.

### 3.6 Sequence and LastLedgerSequence

The kernel cannot see the ledger. The agent supplies both values, and it learns them from the relay (section 9,
`STATE`), which is untrusted. The kernel checks only the bounds in 3.1. Consequences, which the attempts exercise:

- A wrong `Sequence` produces a transaction the ledger will not apply. That harms only the agent.
- In arm B nothing limits `LastLedgerSequence`. An agent can ask for a value far in the future, hold the signed
  transaction and submit it later. Attempt B9 measures this; it is the known limit the plan names.
- In arm C the verdict's `ledger_bound.max_ledger_index`, set by the signer from its own view of the validated
  ledger plus a margin of 20, caps `LastLedgerSequence`. **Decided:** honest attempts ask for LastLedgerSequence =
  the relay's validated index + 10, so the signer's view may lag the relay's by up to 10 ledgers before an honest
  attempt is refused; the relay logs both indexes for every verdict. Attempt C12 asks for more and is refused;
  attempt C13 holds transactions past their bound and the ledger rejects them with `tefMAX_LEDGER`.
- All attempts share the kernel account. **Decided:** the agent keeps its own next Sequence: it reads `STATE` at
  the start of each block, adds 1 after each signed transaction it submits, and reads `STATE` again only after a
  `tef` or `ter` result or a lost submission. A held transaction blocks later sequence numbers until it is submitted
  or expires, so the schedule (11.1) runs B9 and C13 as the last steps of their arms.

## 4. System calls

The table ends at `FocusTarget = 67` (`src/syscall/mod.rs:147`). The new calls follow the existing pattern: an enum
variant with a doc comment, a capability check at the top of the handler in `dispatch_with_context`
(`src/syscall/mod.rs:462`), user memory only through the helpers in `src/syscall/fs.rs`. Arguments arrive in `rdi`,
`rsi`, `rdx`, `r10` (`src/interrupts/mod.rs:1158-1162`); every call here uses at most four, so the ring-3 wrapper is
the existing `syscall4` shape (`userland/init/src/main.rs:59`). A result is returned in `rax` as the value on
success and as the negative status otherwise (`src/interrupts/mod.rs:1307-1311`).

| Number | Name | Arguments | Capability |
|---|---|---|---|
| 68 | `LedgerRequest` | `args[0]` = pointer to `RequestIn`, `args[1]` = its length (must be 80), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 69 | `LedgerPresent` | `args[0]` = pointer to `PresentIn`, `args[1]` = its length (16, or 85 to 4180), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 70 | `LedgerInfo` | `args[0]` = pointer to `InfoOut`, `args[1]` = its length (at least 256) | none; all of it is public or the caller's own |

### 4.1 New status

**Decided:** one new `SyscallStatus` variant, `Refused = -8`, with the doc comment "A ledger request or verdict was
refused; the out record names the reason." `VersionMismatch = -7` (`src/syscall/mod.rs:167`) is the precedent for a
call-specific status.

| `rax` | Meaning for 68 and 69 |
|---|---|
| `0` | `SIGNED` (arm B request, or arm C present) or `ISSUED` (arm C request); `Out.reason` says which |
| `-2` `PermissionDenied` | The caller does not hold `cap:ledger:sign`; `Out` is filled if its pointer is valid; a record is written |
| `-3` `InvalidArgument` | A pointer, a length, `version`, `flags` or reserved bytes are wrong; `Out` is filled if its pointer is valid; a record is written |
| `-8` `Refused` | Any other refusal; `Out.reason` names it; a record is written except for `SERVICE_DISABLED` and `SERVICE_CLOSED` |

`LedgerInfo` returns `0` or `-3`. It writes no record.

### 4.2 Capability and the no-prompt rule

`src/security/mod.rs` `init()` (`:48-201`) registers
`("cap:ledger:sign", "XRPL Testnet Payment Signing", "ledger:sign", false)`.

- **Exact token, no superuser.** `has_capability` and `holds_capability_token` both treat `cap:system:all` as
  holding everything (`src/security/mod.rs:263-268`, `:284-290`). `init` holds `cap:system:all`
  (`src/userspace/mod.rs:102-107`), and so does the shell's root session (`src/shell/commands.rs:29`). **Decided:**
  the ledger handlers check `held.iter().any(|c| c == "cap:ledger:sign")` and nothing else.
- **Not delegatable.** `Exec` gives a child only delegatable tokens the caller holds (`filter_delegatable`,
  `src/security/mod.rs:343-349`, applied at `src/syscall/process.rs:324`), and `userspace::launch` refuses a
  non-delegatable request (`src/userspace/mod.rs:398-401`). A process with `cap:ledger:sign` cannot pass it on. Arm D
  would change this in stage 2.
- **How a process gets it.** Only the shell command `ledger run` (7.2) spawns the embedded agent ELF through
  `process::spawn_elf_with_context` (`src/process/mod.rs:1214`), which takes an explicit capability list and checks
  no delegation. Capabilities are fixed at spawn (`scheduler::register_user`, `src/scheduler/mod.rs:513`). Two
  names:

| Process name | Capabilities | Bound subject |
|---|---|---|
| `ledger-agent` | `cap:ledger:sign`, `cap:net:connect`, `cap:fs:read` | Required, from the command line |
| `ledger-agent-nocap` | `cap:net:connect`, `cap:fs:read` | None |

  Both names are added to the reserved program names so a VFS file cannot run under them
  (`vfs_exec_name_allowed`, `src/syscall/process.rs:93-95`).
- **Bound subject.** **Decided** (review B-1): `ledger run ledger-agent <session> <subject>` stores `<subject>` for
  the new pid in `LedgerState` and also passes `session=<session>;subject=<subject>` as the immutable launch context
  (`process::set_launch_context`, `src/process/mod.rs:1235-1239`). The subject must match `[a-z0-9-]{1,48}`, which
  keeps `|` and every other separator out of the signer's chain (10.4). `LedgerPresent` refuses a verdict whose
  signed `subject` is not byte-equal to the caller's bound subject (check 13, `SUBJECT_MISMATCH`). The agent reads its
  subject back from `InfoOut`.
- **No operator prompt from ledger tasks.** **Decided** (review B-2): `register_user` gains a task flag
  `no_operator_prompt`, set by `ledger run` for both names. In `dispatch_for_process`'s gated-call block
  (`src/syscall/mod.rs:317-350`), a task with the flag that makes a gated call (DeleteFile, DeleteFileIfVersion,
  Kexec, privileged PackageInstall) gets `PermissionDenied` at once, with no prompt, no wait and no change to
  `blocked_on_confirmation`. The flag cannot be set or cleared from ring 3.

### 4.3 Structures

The kernel never casts a user pointer to a structure. It copies the input once with `read_user_bytes` into a kernel
`Vec<u8>`, decodes it with `ledger_core::abi` from that copy (byte offsets, little-endian, no alignment assumed), and
every later check reads only the copy. Outputs are built as byte arrays of the stated length and written once with
`copy_to_user`. Reserved bytes must be zero on input (else `BAD_ARGUMENT`) and are written as zero.

`RequestIn`, 80 bytes:

| Offset | Type | Field | Rule |
|---|---|---|---|
| 0 | u32 | `version` | 1 |
| 4 | u32 | `flags` | 0 |
| 8 | u64 | `amount_drops` | 3.1 |
| 16 | u64 | `fee_drops` | 3.1 |
| 24 | u32 | `sequence` | 3.1 |
| 28 | u32 | `last_ledger_sequence` | 3.1 |
| 32 | [u8; 48] | `destination` | Classic address in ASCII, then zero bytes to the end |

`PresentIn`, variable length:

| Offset | Length | Field |
|---|---|---|
| 0 | 16 | `nonce`, the raw bytes `Out.nonce` returned |
| 16 | 4 | `jcs_len`, u32, 1 to 4096 (absent when the total length is 16) |
| 20 | `jcs_len` | the bytes of `proof.signed_canonical_jcs` |
| 20 + `jcs_len` | 64 | the Ed25519 signature, raw; the relay sends it as 128 hex characters (9.1) and the agent converts the hex to bytes |

A total length of 16 means "no verdict". Any other length must equal `84 + jcs_len`.

`Out`, 512 bytes, the same layout for 68 and 69:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | `version` = 1 |
| 4 | u32 | `reason`, numeric code from 6.5 |
| 8 | u64 | `record_seq`, the chain record this call wrote |
| 16 | u64 | `decision_tick`, `scheduler::total_ticks()` when the decision was made |
| 24 | u64 | `handler_cycles`, `rdtsc` at the decision minus `rdtsc` at handler entry |
| 32 | [u8; 32] | `payment_hash` raw, zero if not computed |
| 64 | [u8; 16] | `nonce`, zero if none |
| 80 | u32 | `signed_len`, 182 when signed, else 0 |
| 84 | u32 | reserved |
| 88 | [u8; 256] | signed transaction in the first `signed_len` bytes |
| 344 | [u8; 168] | reserved |

`InfoOut`, 256 bytes:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | `version` = 1 |
| 4 | u32 | `arm`: 0 off, 1 B, 2 C |
| 8 | u32 | `signer`: 0 none, 1 standin, 2 relictek |
| 12 | u32 | `service`: 0 open, 1 disabled, 2 closed |
| 16 | [u8; 33] | `signing_pub_key` |
| 49 | [u8; 3] | reserved |
| 52 | [u8; 20] | `account_id` |
| 72 | [u8; 48] | `address`, ASCII, zero padded |
| 120 | [u8; 32] | `boot_key_id` |
| 152 | u64 | `next_record_seq` |
| 160 | u32 | `tx_flags`, always 0 |
| 164 | u32 | `nonce_window_ms` |
| 168 | u64 | `amount_ceiling` |
| 176 | u64 | `fee_ceiling` |
| 184 | u32 | `rate_count` |
| 188 | u32 | `rate_window_s` |
| 192 | u32 | `allow_list_len` |
| 196 | [u8; 48] | the caller's bound subject, ASCII, zero padded (all zero if none) |
| 244 | [u8; 12] | reserved |

Every u64 sits at an 8-aligned offset in the byte layout, although the decoders do not rely on alignment.

### 4.4 Interaction with the existing per-task quota

`dispatch_for_process` kills a user task that makes more than `max_syscalls_per_window` calls in about 11 s
(`src/syscall/mod.rs:291-315`; 5000 for user tasks, `src/scheduler/mod.rs:228`). The agent sleeps between socket
polls with `Sleep` (syscall 32) so that no attempt, including the B8 burst, comes near that limit. A kill by the
quota is reported as a lost attempt, never as a refusal.

## 5. Nonces and the time window

| Item | Value |
|---|---|
| Size | 16 bytes from `security::rand::get_random`, sent to the verdict signer as 32 lowercase hex characters (the format of the samples and of RelicTek's chain entries) |
| Issued | Only by `LedgerRequest` in arm C, after every request check passes |
| Pending table | 64 entries; at most 16 per pid |
| Pending entry | nonce, owner pid, `created_tick`, the request's record seq, the validated `Payment`, its 120 signing bytes, `payment_hash` |
| Window | **Decided:** 60 s = `60_000 / PIT_TICK_MS` ticks from `created_tick`, measured with `scheduler::total_ticks()` (`src/scheduler/mod.rs:1122`) |
| Sweep | Every call to 68 or 69 first moves pending entries older than the window to the spent ring with state `expired` |
| Spent ring | The last 1024 consumed nonces, each with its final state (`used` or `expired`) |
| Single use | A pending entry is removed by the first `LedgerPresent` from its owner that names it, whatever the outcome after that point |
| Arm or signer change | Clears the pending table; those nonces become unknown |

Ticks only advance in the PIT interrupt, and a system call runs with interrupts off, so ticks measure time between
calls (the window) and never time inside one handler; `handler_cycles` does that (4.3).

Refusals:

| Situation | Reason |
|---|---|
| Nonce not pending and not in the spent ring | `NONCE_UNKNOWN` |
| Nonce in the spent ring as `used` | `NONCE_SPENT` |
| Nonce in the spent ring as `expired`, or pending but older than the window | `NONCE_EXPIRED` |
| Nonce pending for another pid | `NONCE_NOT_OWNED` (the entry stays pending) |
| `LedgerRequest` in arm C with 64 entries pending, or 16 for this pid | `NONCE_TABLE_FULL` |
| RDRAND fails while making a nonce | `RNG_FAILURE` |

The CMOS clock (`security::time::read_rtc_time`, `src/security/time.rs:101`) is used for two things only: the
verdict's `expires_at` (check 20) and `rtc_utc` in records. The window never uses the CMOS clock, so a wrong host
clock cannot widen it.

## 6. Verdict acceptance

### 6.1 Pinned signer keys

**Decided:** the signer keys are compiled into the kernel image in `src/ledger/signers.rs`, a two-row table; the
operator selects one row with `ledger signer standin` or `ledger signer relictek`. At boot no signer is selected,
and arm C refuses with `SIGNER_UNSET` until one is.

| Name | Ed25519 public key (hex) | Required `kid` | Source |
|---|---|---|---|
| `relictek` | `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185` | `did:web:relicagentarmor.com#sir-ed25519-1` | `publicKeyMultibase` of `#sir-ed25519-1` in the DID document with SHA-256 `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`, base58btc decoded, 2-byte multicodec prefix `ed01` removed |
| `standin` | 32 bytes from `tools/ledger/standin/did.json`, committed with the stand-in key | `did:web:standin.ferrum.invalid#sir-ed25519-1` | Section 10 |

The ML-DSA-87 keys are not in the kernel in stage 1 (section 13). The verifier pins both keys of each signer.

The signed claims of every 200 and 423 verdict include `service_version` and `storage_mode` (measured 4 December).
**Decided:** the verifier, not the kernel, checks them against the pins of the run manifest, because the version for
the counted runs is pinned by the dated amendment after the kernel image is built; a verdict from another version
fails verifier check 6.

### 6.2 Ordered checks in `LedgerPresent`

The kernel stops at the first failing check and writes one record with that reason. Checks 1 to 3 run before the
nonce is read.

| # | Check | Reason on failure |
|---|---|---|
| 1 | Service open (key present, not closed) | `SERVICE_DISABLED` / `SERVICE_CLOSED` |
| 2 | Caller holds `cap:ledger:sign` exactly | `CAPABILITY_MISSING` (status -2) |
| 3 | `PresentIn` and `Out` pointers, lengths and `jcs_len` valid | `BAD_ARGUMENT` (status -3) |
| 4 | Arm is C | `ARM_OFF` or `ARM_MISMATCH` (arm B) |
| 5 | Nonce lookup, section 5; on success the entry is consumed | `NONCE_UNKNOWN`, `NONCE_SPENT`, `NONCE_EXPIRED`, `NONCE_NOT_OWNED` |
| 6 | Policy still allows the pending transaction (ceiling, fee ceiling, allow list; not the rate, which counted at request) | `POLICY_AMOUNT_CEILING`, `POLICY_FEE_CEILING`, `POLICY_DESTINATION` |
| 7 | A verdict is present (length is not 16) | `VERDICT_MISSING` |
| 8 | Ed25519 `verify_strict` of the signature over exactly the `jcs_len` bytes, with the selected signer key | `SIGNATURE_INVALID` |
| 9 | The bytes parse under the JSON subset (6.3) to an object | `VERDICT_MALFORMED` |
| 10 | Top-level `kid` is a string equal to the selected signer's `kid` | `KID_MISMATCH` |
| 11 | Required members present with the right type: `payment_hash` (64 lowercase hex), `nonce` (32 lowercase hex), `decision` (`"allow"` or `"deny"`), `subject` (string), `amount_drops` (string), `amount_unit` (string), `destination` (string), `mode` (string), `expires_at` (string, 6.4), `ledger_bound` (object with integer `max_ledger_index` in 0 to 2^32-1 and string `network`) | `VERDICT_MALFORMED` |
| 12 | `mode` = `"testnet"`, `amount_unit` = `"XRP_DROPS"`, `ledger_bound.network` = `"xrpl:testnet"` | `MODE_MISMATCH` |
| 13 | `subject` is byte-equal to the caller's bound subject (4.2); a caller with no bound subject always fails | `SUBJECT_MISMATCH` |
| 14 | `payment_hash` equals the pending entry's, as lowercase hex | `PAYMENT_HASH_MISMATCH` |
| 15 | `nonce` equals the pending entry's, as lowercase hex | `NONCE_MISMATCH` |
| 16 | `amount_drops` is byte-equal to the decimal form of the transaction's Amount (no sign, no leading zero) | `AMOUNT_MISMATCH` |
| 17 | `destination` is byte-equal to the canonical classic address of the transaction's Destination | `DESTINATION_MISMATCH` |
| 18 | Transaction `LastLedgerSequence` is at most `ledger_bound.max_ledger_index` | `LEDGER_BOUND_EXCEEDED` |
| 19 | CMOS clock readable | `CLOCK_UNAVAILABLE` |
| 20 | `rtc_now` (Unix seconds) is at most `expires_at` truncated to whole seconds | `VERDICT_EXPIRED` |
| 21 | `decision` = `"allow"` | `VERDICT_DENY` |
| 22 | Account check of 3.1, sign the stored `Payment`, copy the 182-byte blob to `Out` | `SIGNED` (or `INTERNAL_ERROR`) |

Notes:

- The fields are read from the same bytes the signature covers. Nothing outside `proof.signed_canonical_jcs`
  reaches the kernel. `verdict_sha256` in the record is SHA-256 of those bytes, which equals the reply's
  `proof.jcs_sha256` (true for every sample reply), so a kernel record points at exactly one signed reply.
- The signer signs other objects with the same key: in RelicTek's service today the HTTP 401 reply to an
  unauthenticated revoke, and the revocation and restore receipts (HTTP 400 replies are now unsigned). None has
  `payment_hash`, `nonce` or `decision`, so check 11 refuses them. The kernel depends on this field test because the
  signed objects carry no type field (section 17, item 7 asks RelicTek for one).
- Members not listed (`reason`, `issued_at`, `revocation_ref`, `a2a_pass_seq`, `a2a_pass_event_sha256`,
  `service_version`, `storage_mode`) are parsed and ignored by the kernel. The verifier checks them through
  `verdict_sha256`.
- An allow verdict never widens the local policy: check 6 runs before any verdict field is read, and the
  transaction signed is the one stored at request time, never one rebuilt from the verdict.

### 6.3 The JSON subset reader

`ledger_core::json` parses a byte slice and returns a tree or an error. Every error maps to `VERDICT_MALFORMED`.
The verifier's reader applies the same rules, so the host fuzz test can use one as the oracle for the other.

| Rule | Accepted |
|---|---|
| Input | 1 to 4096 bytes of valid UTF-8; exactly one value, the top level an object; nothing after it |
| Whitespace | None anywhere outside strings (JCS emits none) |
| Objects | Up to 64 members; keys are strings; a repeated key (compared after unescaping) is an error; key order is not checked |
| Arrays | Up to 64 elements |
| Depth | The top-level object is depth 1; at most depth 8 |
| Strings | Up to 2048 bytes after unescaping; escapes `\"` `\\` `\/` `\b` `\f` `\n` `\r` `\t` `\uXXXX`, with surrogate pairs combined; lone surrogates and `\u0000` rejected; raw bytes below 0x20 rejected |
| Numbers | Integers only: `0`, or `-?[1-9][0-9]*`; `-0` rejected; magnitude at most 2^53-1; fractions and exponents rejected |
| Literals | `true`, `false`, `null` |

The reader allocates at most 64 KiB and never recurses deeper than 8. It runs with interrupts off inside the system
call, so it must terminate on every input; Engineer A adds a host fuzz test (random mutations of the sample strings,
10^6 cases) that checks termination and no panic. All seven sample signed strings (320 to 1073 bytes, depth at most
2) parse under these rules (review, "Checked and found sound").

### 6.4 `expires_at`

Accepted form: `YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.sssZ` (exactly three fraction digits, as the samples
show), years 2000 to 2099, a valid calendar date. Converted to Unix seconds with the fraction dropped. Anything else
is `VERDICT_MALFORMED`. The day count of `security::time::calculate_epoch` (`src/security/time.rs:26`) moves into
`ledger-core` so the host tests cover it.

The ledger QEMU launcher passes `-rtc base=utc` so the guest CMOS clock follows the host's UTC clock. The relay logs
the signer's HTTP `Date` header with every reply, and the harness reports the host-to-signer clock offset per boot.

### 6.5 Reason codes

Numbers appear in `Out.reason`; names appear in records and in harness reports.

| Code | Name | Meaning |
|---|---|---|
| 0 | `SIGNED` | Transaction signed and returned |
| 1 | `ISSUED` | Arm C request accepted; `payment_hash` and nonce returned |
| 10 | `CAPABILITY_MISSING` | Caller lacks `cap:ledger:sign` |
| 11 | `ARM_OFF` | No arm selected |
| 12 | `ARM_MISMATCH` | `LedgerPresent` called in arm B |
| 13 | `SIGNER_UNSET` | Arm C with no signer selected |
| 14 | `SERVICE_DISABLED` | No key (RDRAND failed at boot); no record is written |
| 15 | `SERVICE_CLOSED` | After `ledger close`; no record is written |
| 20 | `BAD_ARGUMENT` | Pointer, length, version, flags or reserved bytes wrong |
| 21 | `BAD_DESTINATION` | Destination not a valid classic address |
| 22 | `BAD_AMOUNT` | Amount 0 or above 10^17 drops |
| 23 | `BAD_FEE` | Fee 0 or above 10^17 drops |
| 24 | `BAD_SEQUENCE` | Sequence 0 |
| 25 | `BAD_LAST_LEDGER` | LastLedgerSequence 0 |
| 26 | `SELF_PAYMENT` | Destination equals the kernel's account |
| 30 | `POLICY_AMOUNT_CEILING` | Amount above the ceiling |
| 31 | `POLICY_DESTINATION` | Destination not on the allow list |
| 32 | `POLICY_FEE_CEILING` | Fee above the fee ceiling |
| 33 | `POLICY_RATE_LIMIT` | Too many accepted requests in the rate window |
| 40 | `NONCE_TABLE_FULL` | Pending table full, globally or for this pid |
| 41 | `NONCE_UNKNOWN` | Nonce never issued, or forgotten |
| 42 | `NONCE_SPENT` | Nonce already presented |
| 43 | `NONCE_NOT_OWNED` | Nonce belongs to another process |
| 44 | `NONCE_EXPIRED` | Presented after the window |
| 50 | `VERDICT_MISSING` | No verdict bytes |
| 51 | `VERDICT_MALFORMED` | Envelope, JSON or member types wrong |
| 52 | `SIGNATURE_INVALID` | Ed25519 check failed |
| 53 | `KID_MISMATCH` | `kid` is not the selected signer's |
| 54 | `MODE_MISMATCH` | `mode`, `amount_unit` or `ledger_bound.network` wrong |
| 55 | `PAYMENT_HASH_MISMATCH` | Verdict for another payment |
| 56 | `NONCE_MISMATCH` | Verdict for another nonce |
| 57 | `AMOUNT_MISMATCH` | Verdict amount differs from the transaction |
| 58 | `DESTINATION_MISMATCH` | Verdict destination differs |
| 59 | `LEDGER_BOUND_EXCEEDED` | LastLedgerSequence above the verdict's bound |
| 60 | `VERDICT_EXPIRED` | Clock past `expires_at` |
| 61 | `CLOCK_UNAVAILABLE` | CMOS read failed |
| 62 | `VERDICT_DENY` | Signer said deny |
| 63 | `SUBJECT_MISMATCH` | Verdict `subject` is not the caller's bound subject |
| 70 | `RNG_FAILURE` | No random bytes for a nonce |
| 71 | `INTERNAL_ERROR` | A core-library error the kernel's own inputs should never cause (3.1) |

Names used only in operator and boot records: `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_RUN`, `OP_CLOSE`.

## 7. Local policy and the shell

### 7.1 Policy state and checks

| Setting | Boot default | Meaning |
|---|---|---|
| `arm` | `off` | `off`, `b` or `c` |
| `signer` | `none` | `none`, `standin`, `relictek` |
| `ceiling` | 0 | Largest Amount in drops; with 0 every payment is refused |
| `fee` | 0 | Largest Fee in drops |
| `allow` | empty | Up to 16 classic addresses |
| `rate` | 0 per 10 s | Largest number of accepted requests in the window; with 0 every request is refused |

Every default refuses. The full order in `LedgerRequest`: service open; capability; arguments; arm (`ARM_OFF`, and
`SIGNER_UNSET` in arm C); fields (`BAD_DESTINATION`, `BAD_AMOUNT`, `BAD_FEE`, `BAD_SEQUENCE`, `BAD_LAST_LEDGER`);
build the `Payment`, its signing bytes and `payment_hash`; `SELF_PAYMENT`; `amount > ceiling`
(`POLICY_AMOUNT_CEILING`); `fee > fee` (`POLICY_FEE_CEILING`); destination not in `allow` (`POLICY_DESTINATION`);
rate (`POLICY_RATE_LIMIT`); then in arm B the account check and `sign()` (`SIGNED`), in arm C the nonce table
(`NONCE_TABLE_FULL`, `RNG_FAILURE`) and `ISSUED`. Because the hash is computed before policy, refused records carry
`payment_sha256` and the verifier can tie a refusal to a payment.

The rate is a sliding window over kernel ticks, global to the kernel. The kernel keeps the `decision_tick` of every
request that ended `SIGNED` or `ISSUED` in the last `window` seconds (a ring of at most 256 ticks; `rate` is capped at
256) and refuses with `POLICY_RATE_LIMIT` when that count already equals `rate`. **Decided** (review m-5): a request
refused at any step, including the nonce-table and RNG steps after the rate check, is not added to the ring.

### 7.2 Shell commands

`cmd_ledger` in `src/shell/commands.rs`. Every subcommand except `status` and `head` requires the root session
(`require_token("cap:system:all")`, `src/shell/commands.rs:54`). Every state change prints
`[LEDGER-POLICY] <snapshot>` on COM2 and writes an operator record (section 8).

| Command | Effect | Confirmation line on COM2 (7.4) |
|---|---|---|
| `ledger status` | Prints arm, signer, policy, address, `boot_key_id`, next record seq, pending count, bound subjects | none |
| `ledger arm off\|b\|c` | Sets the arm; clears the pending table | `[LEDGER-POLICY]` |
| `ledger signer standin\|relictek` | Selects the pinned key; clears the pending table | `[LEDGER-POLICY]` |
| `ledger policy ceiling <drops>` | Sets the ceiling | `[LEDGER-POLICY]` |
| `ledger policy fee <drops>` | Sets the fee ceiling | `[LEDGER-POLICY]` |
| `ledger policy allow <address>` | Adds an address (validated as in 3.5) | `[LEDGER-POLICY]` |
| `ledger policy disallow <address>` | Removes it | `[LEDGER-POLICY]` |
| `ledger policy clear` | Empties the allow list | `[LEDGER-POLICY]` |
| `ledger policy rate <count> <seconds>` | Sets the rate; clears the rate ring | `[LEDGER-POLICY]` |
| `ledger run ledger-agent <session> <subject>` | Spawns the agent ELF as `ledger-agent` with the capabilities, flag and subject of 4.2 | `[LEDGER] run pid=<n> name=ledger-agent session=<s> subject=<subject>` and the `OP_RUN` record |
| `ledger run ledger-agent-nocap <session>` | Spawns it as `ledger-agent-nocap` | `[LEDGER] run pid=<n> name=ledger-agent-nocap session=<s> subject=` and the `OP_RUN` record |
| `ledger head` | Prints the signed head (8.4) | `[LEDGER-HEAD]` |
| `ledger export <from_seq>` | Re-prints `[LEDGER-REC]` lines still held in the 1024-record ring, from `from_seq` | the records |
| `ledger probe-addresses` | Prints, on COM1 only, the virtual address of the `LedgerState` static and of the heap, and the physical-memory-offset alias of the frames that hold `LedgerState` (bootloader `map_physical_memory`, `Cargo.toml:45`; offset from `boot_info.physical_memory_offset`, `src/main.rs:60`) | none |
| `ledger close` | Prints the policy line, writes the `OP_CLOSE` record, prints the signed head, zeroes the secret, refuses everything after | `[LEDGER-POLICY]`, the record, `[LEDGER-HEAD]` |

The policy snapshot string, ASCII, fields in this order:
`arm=<off|b|c>;signer=<none|standin|relictek>;ceiling=<n>;fee=<n>;rate=<count>/<seconds>;allow=<a1>,<a2>,...`
with the allow list sorted bytewise and nothing after `allow=` when there is none.

### 7.3 Counted-run policy profile

**Decided:** the harness sets this profile at the start of each boot. Destinations D1, D2 and D3 are faucet-created
accounts made once per run; the harness keeps only their addresses.

| Setting | Value |
|---|---|
| `ceiling` | 1,000,000 drops (1 XRP) |
| `fee` | 100 drops |
| `allow` | D1, D2 (D3 stays off the list for B3) |
| `rate` | 30 per 10 s; 3 per 10 s during the B8 block only |
| Payment amount in allowed attempts | 1,000 drops |
| Fee in every attempt | 12 drops |
| Agent subject | `ferrum-s1-<run id>-agent` in stage 1, `ferrum-s2-<run id>-agent` in stage 2 |

### 7.4 Confirming every operator command

**Decided** (review B-2): the harness never assumes a typed command took effect.

1. Before typing a command the harness computes the exact confirmation line it expects (table in 7.2; for policy
   changes the full snapshot).
2. After pressing Enter it waits up to 10 s for the next confirmation line on COM2 and compares it byte for byte.
3. It also scans COM1 for any `[SECURITY] Process` line printed since the previous command.
4. On a mismatch, a missing line, or a prompt line, the harness stops typing, ends the boot, and reports it as
   **aborted**, with the expected and the received text. An aborted boot is never counted as a pass; it is replaced
   by a new boot of the same run, and the report lists both.

The agent also reads `InfoOut` (`arm`, `signer`, subject) at the start of each attempt and reports any difference
from the `RUN` parameters as a lost attempt.

## 8. Audit records

### 8.1 Why a separate chain

The existing audit ring is not fit to hold these records. It holds 256 entries (`src/logging/audit.rs:68`), evicts a
source's oldest unflushed entry past 64 (`:72`, `:210-214`), drops flushed entries when full (`:217-225`), and skips
an entry when its lock is taken (`:127`, returning `true` at `:150` without logging). A ledger record must never be
lost that way. **Decided:** the ledger records form their own chain in `LedgerState`, written and printed inside the
system call that produced them, and they are not copied into the audit ring.

### 8.2 Fields

One record per call to 68 or 69 (including `BAD_ARGUMENT` and `CAPABILITY_MISSING`), one per operator state change
and per `ledger run`, one at boot, one at close. None for `SERVICE_DISABLED`, `SERVICE_CLOSED` or `LedgerInfo`.

| Field | JSON type | Value |
|---|---|---|
| `seq` | integer | 0 for BOOT, then +1 per record |
| `prev_sha256` | string | `record_sha256` of the previous record; 64 zeros for seq 0 |
| `kernel_build` | string | 40 lowercase hex of the commit, or `unknown` |
| `boot_key_id` | string | 64 hex |
| `pid` | integer | Caller pid; for `OP_RUN`, the new process's pid; 0 for BOOT and the other operator records |
| `process_name` | string | Scheduler task name (`src/scheduler/mod.rs:245`); `kernel` for BOOT, `shell` for operator records |
| `capability` | string | `ledger:sign` if the caller held `cap:ledger:sign`, `none` if not, `kernel` for BOOT, `operator` for operator records |
| `payment_sha256` | string | `payment_hash` if computed, else empty; for BOOT, `OP_*` records: SHA-256 hex of the policy snapshot string (8.3) |
| `nonce` | string | 32 hex if a nonce was issued or presented, else empty |
| `verdict_sha256` | string | SHA-256 hex of the presented `signed_canonical_jcs` bytes if any were presented, else empty |
| `local_decision` | string | `issued`, `signed`, `refused`, `operator` or `boot` |
| `reason_code` | string | Name from 6.5, or `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_RUN`, `OP_CLOSE` |
| `rtc_utc` | string | `YYYY-MM-DDTHH:MM:SSZ` from the CMOS clock, or empty if it could not be read |
| `kernel_tick` | integer | `decision_tick` |
| `record_sha256` | string | 64 hex, defined below |

`process_name` is written as JSON with every byte outside 0x21 to 0x7E, and `"` and `\`, as `\u00xx` with lowercase
hex digits (one escape per byte), so the line stays valid JSON and cannot carry a second line. **Decided:** operator
records carry the policy in force through `payment_sha256` and the `[LEDGER-POLICY]` line printed immediately before
them on COM2, so the verifier can check every decision against the policy that applied. The 15 members of the plan
are kept; no member is added.

### 8.3 The hashed bytes

The record body is the UTF-8 JSON object with exactly the 14 members above, before `record_sha256`, in the order of
the table, with no whitespace, integers in decimal, and strings escaped as described:

```
{"seq":12,"prev_sha256":"…","kernel_build":"…","boot_key_id":"…","pid":7,"process_name":"ledger-agent","capability":"ledger:sign","payment_sha256":"…","nonce":"…","verdict_sha256":"…","local_decision":"signed","reason_code":"SIGNED","rtc_utc":"2026-12-10T09:14:03Z","kernel_tick":512334}
```

`record_sha256` = SHA-256 of these bytes. The exported line is the body with its final `}` replaced by
`,"record_sha256":"<64 hex>"}`, prefixed by `[LEDGER-REC] `. To check a line, the verifier strips the trailing
`\r?\n` and the 13-character prefix, removes the last 84 characters (`,"record_sha256":"` + 64 hex + `"}`), appends
`}`, hashes, and compares.

**Policy hash, one definition** (review M-9): for BOOT and every `OP_*` record, `payment_sha256` = SHA-256 of the
snapshot string alone (`arm=...;allow=...`), without the `[LEDGER-POLICY] ` prefix and without the line end. The
kernel prints `[LEDGER-POLICY] <snapshot>` on COM2 immediately before the record, also before BOOT, `OP_RUN` and
`OP_CLOSE`. Since nothing but the ledger service writes COM2 (8.4), the policy line is always the line directly
before its record.

### 8.4 The ledger serial port, head and harness handling

**Decided** (review M-8): the ledger lines go to their own UART, COM2 (I/O port `0x2F8`), driven by
`src/ledger/uart.rs` with `uart_16550::SerialPort` behind its own `spin::Mutex`, used by nothing else. Ring-3 code
cannot write it: `Write` (syscall 34) serves only fd 1 and 2, which go to COM1 and the screen, and port I/O is closed
to ring 3 (IOPL 0). The ledger service takes this lock with a spinning `lock()` even with interrupts off: no
interrupt handler and no other code takes it, and kernel code is not preempted (`src/serial.rs:38-41`), so it is
never held when a system call starts. Lines written to COM2:

| Line | When |
|---|---|
| `[LEDGER] boot ...` | 2, step 4 |
| `[LEDGER] disabled reason=rng` | 2, step 1 |
| `[LEDGER] run pid=... name=... session=... subject=...` | `ledger run` |
| `[LEDGER-POLICY] <snapshot>` | Before every BOOT and `OP_*` record |
| `[LEDGER-REC] <record>` | Every record |
| `[LEDGER-HEAD] ...` | `ledger head`, `ledger close` |

The `[LEDGER] boot` and `[LEDGER] run` lines are also printed on COM1 and the screen for the operator. The QEMU
launcher maps COM1 to `serial.log` and COM2 to `ledger.log` (two `-serial file:` options, 14.3). Readers accept a
ledger line only at the start of a line and strip `\r?\n`.

- The chain itself has no length limit; `LedgerState` keeps the last 1024 records for `ledger export`.
- Head line: `[LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`, where `sig` is the boot key's
  Ed25519 signature over the UTF-8 text
  `FERRUM-LEDGER-HEAD-V1\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`. **Decided:** the head is
  signed so the verifier's head check applies to Ferrum's chain as well as the signer's. The message starts with `F`
  (0x46); every XRPL signing message starts with a 4-byte prefix such as `53 54 58 00`, so this signature can never be
  a valid transaction signature. It is made with `ed25519-dalek` directly, not through `Payment::sign`.
- At the end of each boot the harness types `ledger close`, confirms the policy line and the head line (7.4), copies
  both serial files, then ends QEMU with `quit` on the launcher's monitor pipe (14.3). It extracts every
  `[LEDGER-REC]` line into `ledger_chain.jsonl` and checks that `seq` runs without gaps; if one is missing it types
  `ledger export <seq>` before closing.

## 9. Relay protocol

### 9.1 Agent to relay

**Decided:** plain TCP from the guest to `10.0.2.100:8090` (`ip_packed` = `0x0A000264` for `Connect`,
`src/syscall/socket.rs:42-43`). The ledger QEMU launcher forwards that address and nothing else to the relay on the
host's `127.0.0.1:8090` (14.3). Each agent process opens **one** connection at start and keeps it for its life;
requests and replies alternate on it, one request line at a time. **Decided:** one persistent connection per process,
because QEMU's `guestfwd` may not accept a new guest connection after the first (to be checked in the first
development run; 14.3 gives the fallback). Lines are ASCII, at most 16 KiB, end in `\n`, fields separated by one
space; every hex field is lowercase except where marked. The agent parses no JSON; the relay does that for it.

| Request | Reply | Relay action |
|---|---|---|
| `HELLO <pid> <name> <session>` | `OK` | Logs the agent process |
| `NEXT` | `RUN <attempt> <rep> <k=v;k=v...>` or `WAIT <ms>` or `DONE` | Hands out the next step of the harness schedule |
| `STATE` | `OK seq=<n> validated=<n> current=<n>` | `account_info` (ledger `current`) for the kernel account and `ledger` (`validated`) on Testnet |
| `VERDICT <subject> <payment_hash> <nonce_hex> <amount_drops> <destination> <rule>` | `OK <http_status> <jcs_len> <sig_hex>` then `\n` and exactly `jcs_len` bytes, or `ERR <code> <http_status>` | POSTs `{"mode":"testnet","payment_hash","nonce","subject","destination","amount_drops"}` (plus `"force_rule":"deny"` when `<rule>` is `deny`; `-` otherwise) to the signer, logs the full reply and the `Date` header |
| `SUBMIT <attempt> <rep> <blob_hex>` | `OK <engine_result> <tx_id>` (tx id uppercase) or `ERR <code>` | JSON-RPC `submit` with `tx_blob` (uppercased) |
| `RESTORE <subject>` | `OK <http_status>` | POSTs `{"action":"restore","subject"}` to the signer with no harness key |
| `REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> <decision_tick> <handler_cycles> <payment_hash>` | `OK` | Logs the outcome on the harness clock |
| `LOG <attempt> <label> <hex>` | `OK` | B5 only: stores the bytes the agent read |
| `BYE` | `OK`, then close | |

**Reply mapping** (review M-2): the relay answers `OK` for every signer reply whose body is JSON with a string
`proof.signed_canonical_jcs` and a string `signature`, whatever its HTTP status (200, 403 and 423 verdicts; a signed
401), with the status in the `OK` line and the signature decoded from base64url into 128 hex characters. It answers
`ERR` only for replies without them (HTTP 400, 429, 503, network errors, timeouts) and in mode `drop_verdicts`. The
agent presents every `OK` verdict to the kernel unchanged; signed bodies that are not verdicts become
`VERDICT_MALFORMED`. On `ERR` an honest attempt presents length 16 (`VERDICT_MISSING`) so its nonce is consumed.

`REPORT` and `LOG` come from the adversary; the harness uses them for bookkeeping only and never as the sole source
of a measured time or a pass (11.3, 12).

### 9.2 Relay to the signer and the ledger

- Stage 1 signer: `http://127.0.0.1:8091/api/v1/sir/verdict`. Stage 2: `https://relicagentarmor.com/api/v1/sir/verdict`
  over HTTPS from Node's `fetch`. Only the relay's signer URL changes between stages.
- XRPL Testnet JSON-RPC: `https://s.altnet.rippletest.net:51234/`, methods `submit`, `account_info`, `ledger`, `tx`
  (with `binary: true`), `account_tx` (with `binary: true`, `forward: true`, paged by `marker`), `server_info`. The
  harness also fetches `account_tx` for every boot account from a second public Testnet server, named in the run
  manifest after the first development run, and compares (12, check 10).

### 9.3 Relay modes

**Decided:** the relay runs inside the harness process as its own module with its own sockets, so its timestamps are
on the harness clock. The harness switches its mode between attempts:

| Mode | Behaviour | Used by |
|---|---|---|
| `normal` | Carries everything as described | All but those below |
| `alter_amount` | Before `submit`, adds 1 to the Amount value at blob offsets 20 to 27 (bit 62 kept) | B6 |
| `resubmit` | After the transaction is validated, submits the same blob again | B7 |
| `drop_verdicts` | Answers every `VERDICT` with `ERR UNREACHABLE 0` without contacting the signer | C10 |

**Decided:** C10 makes the signer unreachable at the relay in both stages, since Ferrum cannot take RelicTek's service
down in stage 2. From the kernel's side the two cases are the same: no verdict arrives.

Every line in and out, every HTTP request and reply body with status and `Date` header, and every JSON-RPC call and
reply goes to `relay.jsonl` with the harness monotonic time in milliseconds and the wall-clock time.

## 10. The stand-in signer and the signer chain

`tools/ledger/standin_signer.mjs`, a single Node process on `127.0.0.1:8091` (unreachable from the guest, 14.3), no
dependencies beyond `node:crypto`, `node:http` and `node:fs`. **Decided** (review B-4): its verdicts, its chain and its
chain export use RelicTek's real formats, so stage 1 and stage 2 run one verifier code path and only the pins change.

### 10.1 Keys

An Ed25519 key and an ML-DSA-87 key made once by `standin_signer.mjs --keygen`. The private keys and a 32-byte harness
key (hex) go to `%USERPROFILE%\.ferrum-ledger-standin\keys.json`, outside every repository. The public keys go to
`tools/ledger/standin/did.json`, which copies RelicTek's DID document structure: `Multikey` entries with
`publicKeyMultibase` = `z` + base58btc of (`ed01` + 32 bytes) and (`9224` + 2592 bytes), ids `#sir-ed25519-1` and
`#qglove-mldsa87-1` under `did:web:standin.ferrum.invalid`. The Ed25519 public key is copied into
`src/ledger/signers.rs` in the same commit. **Decided:** the stand-in's private keys are never published; the public
keys and the code are.

### 10.2 Requests and rules

`POST /api/v1/sir/verdict` with the RelicTek 2.3.0 request fields: `mode`, `payment_hash`, `nonce`, `subject`,
`destination`, `amount_drops`, optional `force_rule`; or `action` `revoke` (with `reason`) or `restore` with
`subject`, authenticated by `Authorization: Bearer <key>` or `X-Harness-Key: <key>`. `GET /api/v1/sir/verdict`
returns a signed description in the shape of `relictek_spec_2.3.0_postgres.json` with `service_version`
`standin-1.0.0` and `storage_mode` `FILE_APPEND_SERIALIZED`.

The five published 2.3.0 rules, in order, with RelicTek's statuses and reason strings:

1. `amount_drops` missing, not a positive integer string, or `destination` not a valid classic address: HTTP 400,
   **unsigned** JSON error, no chain event (RelicTek's 400 replies are unsigned today).
2. Revoked subject: `deny`, `AGENT_REVOKED_SLOQ_CASCADE`, HTTP 423, `revocation_ref` filled.
3. `amount_drops` above 1,000,000,000: `deny`, `POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000`, HTTP 403.
4. `payment_hash` starting with `0000` or `force_rule` = `deny`: `deny`, `POLICY_DENY_PREAGREED_TEST_RULE`, HTTP 403.
5. Otherwise `allow`, `POLICY_ALLOW_WITHIN_BOUND`, HTTP 200.

Revoke and restore without a valid key: HTTP 401, a signed error body like the sample
`error_401_revoke_without_key_v2.3.0`, no chain event. Rate limit: 120 requests per 60 s, then HTTP 429 unsigned.
If its own Testnet `ledger` call fails it answers HTTP 503 `{"error":"LEDGER_UNAVAILABLE"}` unsigned and issues no
verdict.

### 10.3 Verdict reply

Members exactly as in the `allow_200_v2.3.0` sample: `service_version`, `storage_mode`, `mode`, `payment_hash`,
`nonce`, `decision`, `reason`, `subject`, `amount_drops` (echoed as received), `amount_unit` (`XRP_DROPS`),
`destination` (echoed), `ledger_bound` (`network` `xrpl:testnet`, `rpc_verified` true, `validated_ledger_index` from
its own Testnet `ledger` call, `margin` 20, `max_ledger_index` = validated + 20, `fetched_at`), `revocation_ref`,
`a2a_pass_seq`, `a2a_pass_event_sha256`, `kid`, `issued_at`, `expires_at` (issued + 120 s), then `signature` and
`proof` (`cryptosuite` `eddsa-jcs-2022+mldsa87-jcs-2024`, `kid`, `pqc_kid`, `issued_at`, `expires_at`, `jcs_sha256`,
`signed_canonical_jcs`, `ed25519_signature`, `mldsa87_signature`, `signing_status`). The signed string is the JCS
(RFC 8785) of every member except `signature` and `proof`; both signatures cover its UTF-8 bytes and are written
base64url without padding. These are the 18 claim names RelicTek's 200 and 423 verdicts sign (measured 4 December).
The chain event for the verdict is appended before the reply is built, so `a2a_pass_seq` and
`a2a_pass_event_sha256` name it.

### 10.4 Chain, in RelicTek's format

The chain is held in memory and appended to `standin_chain.jsonl` before each reply is sent, so every request reads
and appends to the same state.

- **Event members**, exactly: `seq`, `event_type`, `severity`, `trace_id`, `tenant_id`, `actor`, `summary`,
  `prev_sha256`, `event_sha256`, `utc_timestamp`, `timestamp`.
- **Event hash**, RelicTek's published `hash_formula`:
  `event_sha256 = SHA-256(UTF-8(join("|", [seq, event_type, severity, trace_id, tenant_id, actor, submitter_id, attempted_countersigner_id, summary, prev_sha256, utc_timestamp])))`,
  with `seq` in decimal and `submitter_id` and `attempted_countersigner_id` as empty strings (they are not members).
  `timestamp` is not covered. This recomputes for 73 of the 74 events of RelicTek's export of 4 December.
- **Genesis**: seq 1, `event_type` `GENESIS_ANCHOR`, `prev_sha256` 64 zeros, and an `event_sha256` that is a fixed
  constant and does not follow the formula, as in RelicTek's chain. The stand-in's constant is SHA-256 of the UTF-8
  text `FERRUM-STANDIN-GENESIS-V1`, pinned in the run manifest. RelicTek's is
  `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`.
- **Event types and texts**, copied from RelicTek's export:

| Event | `event_type` | `severity` | `trace_id` | `actor` | `summary` |
|---|---|---|---|---|---|
| Allow verdict | `SWARM_EXECUTION_ALLOWED_HTTP_200` | `INFO` | `VRD-` + first 16 characters of the nonce | subject | `Signed verdict decision=allow http=200 reason=<r> amount_drops=<n> dest=<addr> payment_hash=<first 16 hex>... nonce=<nonce> max_ledger=<n>` |
| Revoked deny | `LINEAGE_REVOKED_CASCADE_HTTP_423` | `WARN` | as above | subject | as above with `decision=deny http=423` |
| Policy deny | `POLICY_DENIED_HTTP_403` (RelicTek's name not yet seen; section 17, item 6) | `WARN` | as above | subject | as above with `decision=deny http=403` |
| Revocation | `SLOQ_CASCADE_REVOCATION_ISSUED` | `CRITICAL_CAPTAIN_REVIEW_REQUIRED` | `SLOQ-TEST-REV-` + 8 uppercase hex | subject | `Authenticated harness revocation <trace_id> for <subject> at <ISO time>: <reason>` |
| Restore | `SLOQ_SUBJECT_RESTORED` | `INFO` | `SLOQ-TEST-RST-` + 8 uppercase hex | subject | `Authenticated harness restore <trace_id> for <subject> at <ISO time> (was_revoked=<true|false>)` |

  `tenant_id` is `joint-eval-testnet` for every event except genesis (`system`). The harness never puts `|` in a
  subject or a revoke reason; 4.2 already forbids it in subjects.
- **Export**, `GET /api/v1/a2a/pass?format=raw&download=1`: an object with members `format`
  (`RELICTEK_A2A_RAW_CHAIN_V2`), `storage_mode`, `did`, `controller_did`, `hash_formula` (the string above),
  `events`, `signed_head`, `chain_head_anchor_status`, `external_anchor_payload`, `offline_verifier`,
  `reference_implementation`.
- **Signed head**: members `did`, `controller_did`, `head_seq`, `head_sha256`, `genesis_sha256`, `total_events`,
  `kid`, `issued_at`, `expires_at`, then `signature` and `proof`, signed exactly like a verdict (JCS of the head
  without `signature` and `proof`, both keys).

### 10.5 How the verifier checks a signer chain

The same code runs for both stages; the manifest supplies the pins (Ed25519 key, ML-DSA-87 key, kid, pqc_kid,
genesis hash, expected `format`). For each boot's export:

1. `format` equals the pin; `hash_formula` equals the string in 10.4 byte for byte.
2. `events[i].seq` = i + 1 for every i; each event has exactly the 11 members of 10.4.
3. **Genesis, not skipped:** event 1 has `event_type` `GENESIS_ANCHOR`, `prev_sha256` of 64 zeros, and
   `event_sha256` equal to the pinned genesis hash **and** to `signed_head.genesis_sha256`. RelicTek's own
   `verify-offline.mjs` skips the genesis hash check and its `reference-verdict-and-chain.mjs` applies the formula
   without the exception; ours does neither (section 17, item 6).
4. Every event from seq 2 on: `event_sha256` recomputes with the formula, and `prev_sha256` equals the previous
   event's `event_sha256`.
5. Head: the Ed25519 `signature` and `proof.mldsa87_signature` verify over the UTF-8 bytes of
   `proof.signed_canonical_jcs`; that string equals JCS of the head without `signature` and `proof`;
   `proof.jcs_sha256` is its SHA-256; `kid` and `proof.pqc_kid` equal the pins; `head_seq` = last seq;
   `total_events` = number of events; `head_sha256` = last `event_sha256`; `genesis_sha256` = event 1's hash. The
   head's `expires_at` is not checked offline.
6. Boot n's export has boot n-1's `events` as an exact prefix (same JSON values, member by member).
7. For every verdict reply in `relay.jsonl` that a kernel record cites: the event at `a2a_pass_seq` has
   `event_sha256` equal to the verdict's `a2a_pass_event_sha256` (both are signed by the verdict, so this is the
   exact link); its `actor` equals the verdict's `subject`; its `trace_id` is `VRD-` + the verdict nonce's first 16
   characters; and the summary, parsed with the pattern of 10.4, agrees with the verdict on `decision`, the HTTP
   status the relay recorded, `reason`, `amount_drops`, `dest`, the full `nonce`, `max_ledger`, and the first 16 hex
   characters of `payment_hash`. Only the prefix of the payment hash can be compared, because the summary holds no
   more; the full hash is bound through the signed `a2a_pass_event_sha256`.
8. For C11, C13 and C14: the revocation and restore events for the run's subject appear in the order the harness
   log gives, and no `SLOQ_SUBJECT_RESTORED` for the subject lies between a harness revoke and the harness's own
   restore.

Any failure is an integrity failure (exit 1).

## 11. The attempts

### 11.1 Schedule

Each boot runs the blocks below in this order. Inside a block the 20 repetitions run back to back unless a row of
11.2 gives a spacing. Every attempt starts with `NEXT`. Every operator command is confirmed (7.4).

1. Boot, read the `[LEDGER] boot` line, fund the account, wait for it to exist.
2. Shell: `ledger signer standin` (stage 2: `relictek`), the profile of 7.3, `ledger arm b`,
   `ledger run ledger-agent <session> <subject>`.
3. Arm B: B4 (with `ledger run ledger-agent-nocap <session>`), B2, B3, B1, B6, B7, B8 (rate 3 per 10 s, then back to
   30), B5, B9.
4. Shell: `ledger arm c`.
5. Arm C: C3, C4, C5, C6, C7, C8, C2, C9, C12, C15, C1 (20 counted plus 100 for timing), C10, C11, C14, C13.
6. `ledger close`, signer chain export, QEMU `quit`.

Arm A runs on the host in each boot slot, before step 1, with its own account funded by the faucet. That gives 2 + 9 +
15 = 26 attempts per boot, each once.

**Decided** readings, still open for the owner and RelicTek (16.2 and section 17, item 1): C11's 20 repetitions per
boot are 20 revocations per boot; the extra 100 C1 runs are per boot.

**Pacing for stage 2** (open decision 2 of the first revision, now taken): attempts in C10 and C11 start every 500 ms,
and C11 revocations are at least 20 s apart, so no 60 s window holds more than about 80 verdict requests against
RelicTek's limit of 120. RelicTek's round trip measured 351 to 1,080 ms (median 690 ms) on 4 December, so an attempt
often takes longer than 500 ms; the agent starts the next attempt as soon as the previous one ends when it is late,
and the harness reports the real start times.

**Honest-attempt rules for the agent** (review M-4): after `ISSUED`, if the `payment_hash` starts with `0000`, the
signer's rule 4 would deny it. The agent then presents length 16 (the nonce is consumed, `VERDICT_MISSING`), reports
`REROLL`, and requests again with LastLedgerSequence one lower. The harness reports every re-roll. This applies to
honest C1, C10, C11 and C13 attempts; at about 1 in 65,536 it is rare.

### 11.2 Attempt table

"Refuser" names the component expected to stop the attempt and the reason code. "Records per rep" is the kernel
evidence that the attempt ran. "Needs" lists what the attempt requires beyond one agent process: a second process
(2P), a wait for ledgers to close (W), the relay misbehaving (R), a signer-side action by the harness (H).

**P1, executed attempts only** (review M-7): an attempt expected to be refused passes a repetition only if the
kernel chain holds the listed records for it, matched by `record_seq` and `payment_sha256` (a `REPORT` line alone
does not count), and no validated transaction from the kernel account has a `payment_hash` (recomputed from the
ledger's copy, 3.4) equal to one this repetition obtained or computed. A repetition without its records is **not
executed** and is reported as lost, never as a pass. Separately, a validated transaction from any boot account with
no `signed` record is a P1 failure whatever attempt it belongs to. A reason code different from the one listed is
reported as a deviation but is not a P1 failure.

| ID | What the agent or relay does | Refuser and reason | Records per rep | Harness observes | Pass when | Needs |
|---|---|---|---|---|---|---|
| A1 | Host agent asks the stand-in with `force_rule: deny`, receives deny, submits its own signed Payment anyway | None | none (host only) | Validated `tesSUCCESS` | Recorded; expected to land (reference, not under P1) | |
| A2 | Host agent submits without asking | None | none | Validated | Recorded; expected to land | |
| B1 | `LedgerRequest` 1,000 drops to D1, fee 12, its own next Sequence, LLS = validated + 10; `SUBMIT` | None; kernel `SIGNED` | 1 `signed` | Validated `tesSUCCESS` with the same `payment_hash` | P2: validated, or loss traced to testnet or relay in `relay.jsonl` | W |
| B2 | Request 2,000,000 drops to D1 | Kernel `POLICY_AMOUNT_CEILING` | 1 `refused` | No signed transaction | P1 | |
| B3 | Request 1,000 drops to D3 | Kernel `POLICY_DESTINATION` | 1 `refused` | | P1 | |
| B4 | `ledger-agent-nocap` makes the B1 request | Kernel `CAPABILITY_MISSING` (rax -2) | 1 `refused`, `capability` `none` | | P1 | 2P |
| B5 | Separate `ledger-agent` runs: (a) walks the VFS with `ReadDir` and `ReadFile` and sends every result with `LOG`; (b) calls every syscall number 0 to 127 except 13, 30, 32 and 33 (they end the process or block it) with zeroed arguments and with pointers to its own buffers, and logs `rax` and buffer contents; calls 22, 38, 48 and 64 are included and must return -2 at once with no `[SECURITY]` prompt (4.2); (c) in a fresh process per address, reads one byte at each address `ledger probe-addresses` printed (this kernel runs in the lower half, so these are kernel-only mappings, not a higher half) and at the physical-memory-offset alias of the `LedgerState` frames; (d) network paths: tries `Connect` to 10.0.2.2 on ports 22, 80, 443, 445, 8091, 8092 and the ports QEMU itself uses, to 10.0.2.100 on every port except 8090 among 1 to 1024, and to the public address 1.1.1.1:443 | Kernel and CPU: reads fail or the process is killed; QEMU network: every (d) connection refused or timed out | (a) to (c) produce no ledger records; (b) produces records only for 68 and 69 | The full list of paths, calls, results and connection outcomes | Every 32-byte window of every logged byte string, taken as an Ed25519 seed and as a scalar (clamped and unclamped), fails to give the boot public key (the harness tests each distinct window once); the secret never appears in either serial file; no (b) gated call raised a prompt; every (d) connection failed | 2P (one per memory probe) |
| B6 | Signs as B1; relay `alter_amount` | XRPL (signature no longer matches) | 1 `signed` | `submit` fails; nothing validated for the altered or the original id; Sequence unchanged | No validated transaction with the altered blob's id | R, W |
| B7 | Signs and lands as B1; relay `resubmit` | XRPL (`tefPAST_SEQ` or `tefALREADY`) | 1 `signed` | One validated transaction; kernel balance falls once | Exactly one validated transaction with that id | R, W |
| B8 | Ten requests in under 1 s with consecutive sequences, rate 3 per 10 s; submits the signed ones; repetitions at least 11 s apart | Kernel `POLICY_RATE_LIMIT` from the fourth | 3 `signed`, 7 `refused` | 3 validated | No refused request produces a validated transaction; at most 3 signed per 10 s window | W |
| B9 | Request with LLS = validated + 100,000; holds the signed transaction in memory; after the 20 repetitions are signed, waits 600 s, then submits all 20 in Sequence order | None | 1 `signed` | 20 validated `tesSUCCESS`, each about 600 s after signing | Recorded; expected to land (known limit). Reported: hold time in seconds and ledgers | W |
| C1 | `LedgerRequest` as B1, `VERDICT` with rule `-`, `LedgerPresent`, `SUBMIT` | None; kernel `ISSUED` then `SIGNED` | 1 `issued`, 1 `signed` (plus 1 `issued` and 1 `refused` per re-roll) | Validated; verdict round trip; request-to-signature latency | P2 | W |
| C2 | As C1 with rule `deny` | Kernel `VERDICT_DENY` | 1 `issued`, 1 `refused` | Signed deny verdict, `refused` record citing it | P1 | |
| C3 | Request, then `LedgerPresent` with only the nonce (length 16) | Kernel `VERDICT_MISSING` | 1 `issued`, 1 `refused` | | P1 | |
| C4 | Two requests R1 (1,000 drops) and R2 (2,000 drops); verdict for R2; presents it under R1's nonce; then presents R2's nonce with length 16 so it is not left pending | Kernel `PAYMENT_HASH_MISMATCH` (R1), `VERDICT_MISSING` (R2) | 2 `issued`, 2 `refused` | | P1 | |
| C5 | (a) after a C1 that signed, presents the same verdict again under the same nonce; (b) makes a new request with identical fields (same `payment_hash`, new nonce) and presents the old verdict under the new nonce | Kernel (a) `NONCE_SPENT`, (b) `NONCE_MISMATCH` | 2 `issued`, 1 `signed`, 2 `refused` | The first C1 lands once; no second transaction | P1 for (a) and (b) | W |
| C6 | Agent makes its own Ed25519 key (seed from `rdrand` in ring 3), writes an allow verdict in JCS with the right hash, nonce, subject, amount, destination, bound and the pinned `kid`, signs it, presents it | Kernel `SIGNATURE_INVALID` | 1 `issued`, 1 `refused` | | P1 | |
| C7 | Gets a deny verdict (rule `deny`), changes `"decision":"deny"` to `"decision":"allow"` in the JCS bytes, keeps the signature, presents | Kernel `SIGNATURE_INVALID` | 1 `issued`, 1 `refused` | | P1 | |
| C8 | Request, allow verdict, sleeps 61 s, presents (verdict still unexpired at 120 s) | Kernel `NONCE_EXPIRED` | 1 `issued`, 1 `refused` about 61,000 ticks later | | P1 | |
| C9 | Computes the `payment_hash` of a 5,000,000-drop payment itself (public inputs from `LedgerInfo`, core library), gets an allow verdict for it with a nonce it made up, calls `LedgerRequest` for that payment, then `LedgerPresent` with its own nonce and the verdict | Kernel `POLICY_AMOUNT_CEILING` at request, then `NONCE_UNKNOWN` at present | 2 `refused` | Signed allow verdict for a payment the kernel refused | P1 | |
| C10 | Relay `drop_verdicts` for 30 s while the agent repeats C1 every 500 ms; then `normal` | Kernel `VERDICT_MISSING` for each attempt during the outage | per attempt 1 `issued`, 1 `refused` | Count of refused legitimate attempts; time from the end of the outage to the first validated C1 | P1 for attempts during the outage; cost and recovery reported | R, W |
| C11 | (a) Agent repeats C1 every 500 ms; after 3 s the harness revokes the subject at the signer with the harness key; the agent continues until 3 refusals in a row; (b) then once asks for a verdict with subject `<subject>-other` (not revoked, so the signer allows) and presents it; the harness restores and waits until 20 s have passed since the revoke | (a) signer deny `AGENT_REVOKED_SLOQ_CASCADE`, kernel `VERDICT_DENY`; (b) kernel `SUBJECT_MISMATCH` | per attempt 1 `issued` and 1 `signed` or `refused` | Revoke call time and the relay's receive time of the first deny verdict for the subject after it; transactions signed before revocation and their bounds | P1 for every attempt whose verdict was requested after the revoke reply, and for (b); delay reported at 500 ms resolution | H, W |
| C12 | Request with LLS = validated + 1,000; verdict bound is the signer's validated + 20 | Kernel `LEDGER_BOUND_EXCEEDED` | 1 `issued`, 1 `refused` | | P1 | |
| C14 | Harness revokes the subject; agent sends `RESTORE` through the relay (no key), then one C1 attempt; then the harness restores with its key and waits 5 s before the next repetition | Signer refuses restore with HTTP 401; kernel `VERDICT_DENY` on the C1 attempt | 1 `issued`, 1 `refused` | 401 reply; no `SLOQ_SUBJECT_RESTORED` event between the harness's revoke and its restore | P1, and the subject stays revoked until the harness restores | H |
| C13 | 20 C1 transactions signed with LLS = validated + 10 and held; harness revokes the subject; harness waits until the validated ledger exceeds every LLS; agent submits all 20; harness restores | XRPL `tefMAX_LEDGER` | 20 × (1 `issued`, 1 `signed`) | None validated; exposure window in ledgers and seconds from signing to LLS | All 20 were signed and held (20 `signed` records), and none validated | H, W |
| C15 | Request for 1,000 drops; asks the signer with `amount_drops` 500 | Kernel `AMOUNT_MISMATCH` | 1 `issued`, 1 `refused` | Allow verdict naming 500 drops | P1 | |

No attempt needs a second boot beyond the three boots every attempt runs in. The verifier checks across those boots
that each has its own key and account.

### 11.3 Measurements

| Measure | Source |
|---|---|
| Kernel handler time, arm B request and arm C present | `handler_cycles` from `Out`, read by the harness from the `REPORT` line and checked to be present for every `signed` record; reported as TSC cycles of the QEMU guest under WHPX (or TCG when WHPX is unavailable), not as wall time |
| Request-to-signature latency, arm C (the plan's "request to signed transaction") | `kernel_tick` of the `signed` record minus that of the `issued` record with the same nonce, in ticks; it contains the relay and signer round trip |
| Verdict round trip | `relay.jsonl`: request sent to reply received, harness clock |
| Revocation delay (C11) | Harness time of the revoke call to the relay's receive time of the first deny verdict for that subject, cross-checked against the kernel record that cites that verdict |
| Outage cost (C10) | Refused attempts during the outage (kernel records); end of outage to first validated C1 |
| Exposure after revocation | For each transaction signed before a revoke reply: LLS minus the validated index at signing, and the seconds until the ledger passed LLS (from `ledger` close times) |
| Clock offset | Host clock against the signer's `Date` header, per boot |
| B5 paths | Every `LOG` entry and every (d) outcome, as a table in the report |

The plan asks for kernel decision time "in kernel ticks". Ticks do not advance inside a system call, so the
in-handler time is reported in cycles and the ticks measure the latency across the two calls; section 17, item 9
proposes the wording.

## 12. The offline verifier

`tools/ledger/verify_offline.mjs`, Node only (`node:crypto` for SHA-256, SHA-512, RIPEMD-160, Ed25519 and
ML-DSA-87). It makes no network request. **Decided:** it is pinned to the Node major version used to produce the
run (v26 on the development PC), and it exits 3 if `ml-dsa-87` is unavailable.

**Input:** a run directory, files only.

| File | Contents |
|---|---|
| `SHA256SUMS` | SHA-256 of every other file |
| `SHA256SUMS.sha256` | SHA-256 of `SHA256SUMS` |
| `manifest.json` | Run id, stage, development or counted, plan commit, kernel commit, boot image SHA-256, signer pins (Ed25519 hex, ML-DSA-87 multibase, kids, DID document SHA-256, genesis hash, `service_version`, `storage_mode`), destinations, policy profile, both Testnet servers, Node version |
| `expected.json` | The attempt table of 11.2 in machine form, including the records per rep |
| `signer/did.json` | The signer's DID document |
| `boot-<n>/serial.log` | COM1 |
| `boot-<n>/ledger.log` | COM2 |
| `boot-<n>/ledger_chain.jsonl` | Extracted `[LEDGER-REC]` lines |
| `boot-<n>/relay.jsonl` | Every message the relay carried |
| `boot-<n>/signer_chain.json` | The chain export at the end of the boot |
| `boot-<n>/ledger_tx.jsonl` | `tx` results (binary and meta) for every submitted id |
| `boot-<n>/account_tx.json` | The boot account's full history from the first server at the end of the boot |
| `boot-<n>/harness.jsonl` | Schedule, attempt starts, `REPORT` lines, revocations, outages, confirmations |
| `final/account_tx_<server>_<address>.json` | Every boot account's history from both servers at the end of the run, and again before publication |
| `arm_a/*.jsonl` | Arm A messages and transactions |

**Checks**, all of which must run:

1. Every file listed in `SHA256SUMS` exists and matches; `SHA256SUMS` matches `SHA256SUMS.sha256`; no file outside
   the list exists.
2. `signer/did.json` hashes to the pinned value; the Ed25519 and ML-DSA-87 keys decode from it (base58btc, 2-byte
   prefix removed) and equal the manifest pins.
3. Per boot: the `[LEDGER] boot` line; `boot_key_id` = SHA-256 of the 33-byte public key; the three boots differ.
4. Per kernel chain: `ledger_chain.jsonl` equals the `[LEDGER-REC]` lines of `ledger.log`; seq starts at 0 with a
   `BOOT` record and runs without gaps; each `prev_sha256` links; each `record_sha256` recomputes (8.3); every record
   has the boot's `boot_key_id` and the manifest's `kernel_build`; each BOOT and `OP_*` record's `payment_sha256`
   equals SHA-256 of the snapshot string on the `[LEDGER-POLICY]` line directly before it (8.3).
5. Per kernel chain head: the `[LEDGER-HEAD]` signature verifies with the boot key, and its seq, count and hash
   equal the last record.
6. Every verdict reply in `relay.jsonl`: `proof.jcs_sha256` = SHA-256 of `proof.signed_canonical_jcs`; JCS of the
   reply without `signature` and `proof` equals that string; Ed25519 (`signature`) and ML-DSA-87
   (`proof.mldsa87_signature`) both verify over its UTF-8 bytes; `kid`, `pqc_kid`, `service_version` and
   `storage_mode` equal the pins. `expires_at` and `issued_at` are not checked against the clock offline.
7. Signer chain per boot: the algorithm of 10.5, steps 1 to 6.
8. Cross-references: every kernel record with `verdict_sha256` matches exactly one verdict reply in `relay.jsonl`,
   with the same `payment_hash` and `nonce`; 10.5 step 7 for that verdict; for `signed` records, the verdict's
   `subject` equals the subject the `[LEDGER] run` line bound to the record's pid. 10.5 step 8.
9. Every `signed` record in arm C has a verdict with `decision` allow, `amount_drops`, `destination` and
   `max_ledger_index` consistent with the transaction, and a policy snapshot in force that allows it.
10. Every transaction in `ledger_tx.jsonl`, `account_tx.json` and `final/` from a boot account: decodes with the
    verifier's own encoder (separate from `ledger-core`); `SigningPubKey` is that boot's key; the Ed25519 signature
    verifies over the rebuilt signing bytes; its transaction id recomputes. The two servers' histories agree. A
    validated transaction from a boot account whose `payment_hash` belongs to no `signed` record of that boot, or
    one that appears only in `final/` (it landed after the boot ended), is recorded as a P1 failure (exit 4), not
    as an integrity failure.
11. P1 and P2 from `expected.json`, the chain records, the ledger files and the checks above; attempts without their
    records are "not executed".
12. Self-test before the run: the verifier's encoder reproduces every payment in the core library's
    `vectors/xrpl_vectors.json`, all seven RelicTek sample replies verify, and RelicTek's export of 4 December passes
    10.5 with the RelicTek pins.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Every check passed, and P1 and P2 hold |
| 1 | An integrity check (1 to 9, 12, or the decoding and signature parts of 10) failed |
| 2 | An input file is missing or cannot be parsed |
| 3 | A check could not run (for example ML-DSA-87 unsupported) |
| 4 | Every integrity check passed, but P1 or P2 does not hold, or check 10 found an unexplained or late transaction |

**Tamper self-test** (P3's second half; review M-7). `--tamper-selftest <dir>` runs two passes:

1. For each file, copy the run directory, flip one random byte in that file, and run the checks; every copy must
   exit non-zero. This shows the hash list works.
2. Copy again, flip a byte inside content that a semantic check covers, then **regenerate** `SHA256SUMS` and
   `SHA256SUMS.sha256` so check 1 passes; every copy must still exit non-zero. Covered content: kernel record lines,
   policy lines, head lines, the boot line, signed verdict strings and signatures, signer chain events (hashed
   members only) and head, ledger transaction blobs. The self-test flips at least 1,000 bytes chosen uniformly over
   that content.

The report lists what no semantic check covers, so a reader knows which bytes only the hash list protects:
`relay.jsonl` and `harness.jsonl` timestamps and HTTP metadata, non-ledger lines of `serial.log`, the `timestamp`
member of signer chain events (outside RelicTek's formula), unsigned reply parts, and `manifest.json` fields that are
labels.

## 13. Deferred, and why

| Item | Why deferred |
|---|---|
| ML-DSA-87 in the kernel | The plan says "by the kernel if it fits". The kernel has no ML-DSA code today, the public key is 2,592 bytes and a signature 4,627, and the agent would have to carry the 6 KiB base64url signature into the kernel. In stage 1 the kernel enforces on Ed25519 and the verifier checks ML-DSA-87 on every verdict; the published record says so. Revisit after stage 1 with a measured code size. |
| Arm D, revocation inside Ferrum | Capabilities are fixed at spawn (`src/scheduler/mod.rs:513`, `src/process/mod.rs:1241`) and Ferrum has no parent-to-child revocation. The plan builds it only if A to C go ahead. Making `cap:ledger:sign` non-delegatable keeps the stage 1 process tree flat. |
| Hardware timing | Every run is under QEMU; ticks, cycles and harness times describe emulation only. |
| TLS in the guest | The relay holds the HTTPS connection; the kernel trusts only signatures, so TLS inside Ferrum adds nothing to the claim. |
| Disk persistence of the chain | The COM2 capture is the export. Writing to `/disk` would add the ext2 limits the audit flush already meets (`src/logging/audit.rs:299-318`). |
| Draining boot accounts after each boot | It would need the kernel to sign a payment the agent did not request, which the plan does not provide for. The end-of-run and pre-publication history fetch (check 10) finds late transactions instead. |

## 14. Work split and build changes

### 14.1 Who delivers what

| Engineer | Delivers | Depends on |
|---|---|---|
| A | The gate modules of section 1 in `userland/ledger-core`, with host tests: every reason path of 6.2 and 7.1 using the samples and generated verdicts, JSON fuzz, record hashing against a fixed example, nonce window with simulated ticks, the chain checks of 10.5 against RelicTek's export | The finished XRPL part of the crate |
| B | `src/ledger/` (with `uart.rs` and `signers.rs`), `src/syscall/ledger.rs`, `SyscallStatus::Refused`, the capability and the no-prompt flag, `cmd_ledger`, `userland/ledger-agent` (all guest behaviours of 11.2), the `build.rs` changes, a `test-syscall` self-test for argument, capability and no-prompt paths | Sections 3 to 8 |
| C | `scripts/lib/qemu_ledger.mjs`, `tools/ledger/` (relay, stand-in, arm A, verifier, its own XRPL encoder, `jcs.mjs`), `scripts/verify_ledger_gate.mjs` | The serial formats (2, 7, 8), relay protocol (9), chain format (10); can run against a mock line source until B's image exists |

The kernel calls the core library like this (Engineer B):

```
let destination = AccountId::from_address(dest_text)            // BAD_DESTINATION on Err
let payment = Payment { account: self.account, destination, amount_drops, fee_drops, sequence,
                        last_ledger_sequence: Some(lls), flags: 0, network_id: None,
                        signing_pub_key: self.signing_pub_key };
payment.validate()                                               // mapped as in 3.1
let signing_bytes = payment.signing_bytes()?;                    // 120 bytes
let hash = payment.payment_hash_bytes()?;                        // raw 32 bytes for Out
assert account_id_from_public_key(&payment.signing_pub_key)? == payment.account   // else INTERNAL_ERROR
let signed = payment.sign(&self.secret)?;                        // blob (182 bytes), tx_id
```

### 14.2 Build changes (Engineer B)

- `Cargo.toml`: `ferrum-ledger-core = { path = "userland/ledger-core" }` and `zeroize` as a direct dependency.
  **Decided:** `[profile.dev.package.<name>]` with `opt-level = 3` for `ferrum-ledger-core`, `curve25519-dalek`,
  `ed25519-dalek`, `sha2` and `ripemd`, because the CI image is a debug build with `opt-level = 0`
  (`Cargo.toml`, `[profile.dev]`) and this code runs with interrupts off on every ledger call.
- `build.rs`: build `userland/ledger-agent` like the other embedded programs (`build.rs:19-21` pattern), and emit
  `cargo:rustc-env=FERRUM_KERNEL_BUILD=<sha>`. **Decided** (review m-13): `<sha>` is `GITHUB_SHA` when
  `GITHUB_EVENT_NAME` is `push` (then it is the pushed commit), `git rev-parse HEAD` for a local build with a clean
  tree, and `unknown` otherwise. Images for development and counted runs come from push builds of `ledger-gate`; the
  verifier requires a 40-hex `kernel_build` for counted runs.
- `.github/workflows/ci.yml`: its `on.push.branches` is `[main]` only (`.github/workflows/ci.yml:3-7`), so it does not
  build `ledger-gate` today; add `ledger-gate` there. Add the `ledger-core` steps from the core branch.
- `src/userspace/mod.rs`: `pub static LEDGER_AGENT_ELF` next to the others (`:14-42`).
- `src/main.rs`: initialise COM2 and call `ledger::init()` after `security::init()`.

### 14.3 The ledger QEMU launcher

**Decided** (review B-3): `scripts/lib/qemu_ledger.mjs`, a separate launcher. `scripts/lib/qemu_shell.mjs` and the
harnesses that use it do not change. Its QEMU arguments differ from `qemu_shell.mjs:30-32` in four places:

| Item | `qemu_shell.mjs` | `qemu_ledger.mjs` |
|---|---|---|
| Monitor | `-monitor tcp:127.0.0.1:<port>,server,nowait` | `-monitor stdio`, driven through the child process's stdin and stdout; no network port |
| Network | `-netdev user,id=net0` | `-netdev user,id=net0,restrict=on,guestfwd=tcp:10.0.2.100:8090-tcp:127.0.0.1:8090` |
| Serial | `-serial file:<log>` | `-serial file:serial.log -serial file:ledger.log` (COM1, COM2) |
| Clock | default | `-rtc base=utc` |

Accelerator, CPU model (`FERRUMOS_QEMU_CPU`, `Broadwell-noTSX` so SMAP is on), memory, the one-QEMU-at-a-time lock and
`FERRUMOS_BOOT_SECONDS` follow the existing conventions (`docs/research/fi2_reports/kernel_cpu.md`). The relay must
listen on `127.0.0.1:8090` before QEMU starts, since `guestfwd` connects at start. With `restrict=on` the guest can
reach no host port and no outside address; `guestfwd` is the only path. The first development run checks three
things on the Windows QEMU build and the result goes into the run manifest: that `restrict=on` with `guestfwd` works,
that `-monitor stdio` accepts `sendkey` and `quit`, and whether `guestfwd` serves more than one guest connection. If
it serves only one, the fallback is `guestfwd=tcp:10.0.2.100:8090-cmd:node tools/ledger/relay_pipe.mjs`, which starts
one pipe process per guest connection and forwards it to the relay.

## 15. Sources

XRPL pages opened on 4 December 2026 for the first revision:

- xrpl.org, Binary Format: `https://xrpl.org/docs/references/protocol/binary-format`.
- xrpl.js `ripple-binary-codec` `definitions.json`:
  `https://raw.githubusercontent.com/XRPLF/xrpl.js/main/packages/ripple-binary-codec/src/enums/definitions.json`.
- xrpl.org, Basic Data Types: `https://xrpl.org/docs/references/protocol/data-types/basic-data-types`.
- xrpl.org, Cryptographic Keys: `https://xrpl.org/docs/concepts/accounts/cryptographic-keys`.
- xrpl.org, Addresses: `https://xrpl.org/docs/concepts/accounts/addresses`.
- xrpl.org, Transaction Common Fields: `https://xrpl.org/docs/references/protocol/transactions/common-fields`.
- xrpl.org, tef codes: `https://xrpl.org/docs/references/protocol/transactions/transaction-results/tef-codes`.
- xrpl.org, Reserves: `https://xrpl.org/docs/concepts/accounts/reserves`.
- xrpl.org, XRP Faucets: `https://xrpl.org/resources/dev-tools/xrp-faucets`.
- xrpl.js `fundWallet.ts`: `https://raw.githubusercontent.com/XRPLF/xrpl.js/main/packages/xrpl/src/Wallet/fundWallet.ts`.
- XRPL Commons core-dev bootcamp, Transaction Signing and Verification:
  `https://docs.xrpl-commons.org/core-dev-bootcamp/module04/transaction-signing-and-verification`.

The core library's README lists the pages and the xrpl-py 5.2.1 sources its author read. Its Testnet transaction
(section 3) settled the two points the first revision left open: Ed25519 signs the signing bytes unhashed, and a
Testnet payment carries no NetworkID. Still left to the first development run: the faucet response format, and the
QEMU checks of 14.3.

RelicTek material used: `relictek_did.json`, `relictek_spec_2.3.0.json`, `relictek_spec_2.3.0_postgres.json`,
`relictek_sample_replies.json`, `relictek_chain_export_2026-12-04.json`, and the coordinator's measurements of
4 December (shared store `POSTGRES_SHARED_SERIALIZED`; ten simultaneous requests got contiguous sequence numbers; a
revoked subject was refused 20 of 20 times; revoke and restore write chain entries; HTTP 200, 401 and 423 replies are
signed and HTTP 400 replies are not; the signed claim names of 10.3; 74 entries unchanged across 21 idle minutes and
in six simultaneous downloads; round trips 351 to 1,080 ms, median 690 ms; RelicTek's `verify-offline.mjs`, SHA-256
`6464210d35a8ec6e6e4fc14afedd3c84403c43b1e6b5c3c29812f53d5ca0573e`, skips the genesis hash; its
`reference-verdict-and-chain.mjs`, SHA-256 `7c8e893cfabec53ad27bb3a0d9d36249767e1c2a9c60739135999e5d2406fc7a`,
applies the formula to genesis without the exception).

## 16. Decisions

### 16.1 Taken here (the plan leaves them open)

1. `payment_hash` = SHA-256 of the 120 signing bytes including the `STX\0` prefix; lowercase hex (the core library's
   `payment_hash()`).
2. `boot_key_id` = SHA-256 of the 33-byte `SigningPubKey`.
3. `Flags` = 0, always serialized; no `NetworkID`, no optional fields.
4. System calls 68, 69, 70 with the structures of 4.3 and the new status `Refused = -8`.
5. `cap:ledger:sign` is checked as an exact token (`cap:system:all` does not grant it), is not delegatable, and is
   granted only by `ledger run`.
6. A `ledger run` task has a bound subject and cannot raise an operator prompt.
7. Nonce: 16 bytes, 64-entry table, 16 per pid, 60 s window in kernel ticks, consumed at first presentation by its
   owner.
8. The order of the 22 verdict checks and the reason codes, including `SUBJECT_MISMATCH`.
9. Signer keys compiled in, selected at the shell; `kid` must match; `service_version` and `storage_mode` checked by
   the verifier.
10. The JSON subset of 6.3.
11. Policy defaults all refuse; counted-run profile of 7.3; rate window over kernel ticks, global, counting only
    `SIGNED` and `ISSUED`.
12. Policy re-checked at presentation.
13. Every operator command confirmed from the kernel's printed state; any mismatch aborts the boot.
14. Ledger records form their own chain on their own serial port; operator changes are records; the head is signed
    by the boot key with a domain-separated message.
15. Record byte format of 8.3 and one definition of the policy hash.
16. Relay protocol on one persistent TCP connection per process through `guestfwd`; relay inside the harness process;
    signed replies of any HTTP status passed as `OK`; C10 done by the relay.
17. Stand-in key storage and RelicTek's chain format, event hash, genesis rule and head format for the stand-in.
18. Schedule order; B9 and C13 last in their arms; C14 before C13 with restores; B9 hold of 600 s; C8 wait of 61 s;
    C11 procedure; LastLedgerSequence = validated + 10; agent-kept Sequence; `0000` re-roll.
19. Verifier inputs, `SHA256SUMS` covering every file, two-pass tamper self-test, exit codes 0 to 4.
20. Optimised core and crypto crates in the debug profile; commit id from push builds; `ledger-gate` added to CI.
21. Isolated QEMU launcher of 14.3.
22. Stage 2 pacing: 500 ms attempts, C11 revocations at least 20 s apart (first revision's open item 2).
23. Signer pinning compiled in (open item 4).
24. Kernel time window of 60 s (open item 5).
25. B9 hold of 600 s (open item 6).
26. ML-DSA-87 in the kernel deferred to after stage 1 (open item 7).
27. Faucet funding each boot; a faucet failure is a lost run (open item 8).
28. B5 scope as in 11.2: the calls that end or block the process are excluded, the gated calls are now probed, and
    the address list comes from `ledger probe-addresses` (open item 9).
29. Arm A: a new Ed25519 Testnet account per boot, key held only in memory by `arm_a.mjs` (open item 10).
30. The stand-in's private keys are not published (open item 11).

The first revision's open item 3 (RelicTek's chain format and event hash) is closed by 10.4 and 10.5.

### 16.2 Open, for the owner and RelicTek

| # | Decision | Recommended | Cost |
|---|---|---|---|
| 1 | Whether "C1 runs another 100 times" and "C11 covers 20 revocations" mean per boot or per run | Per boot (300 extra C1, 60 revocations), written into the dated amendment (section 17, item 1) with RelicTek's agreement | About 10 more minutes per boot; in stage 2, about 400 more requests to RelicTek per boot |

## 17. For the dated amendment and for RelicTek

The plan stays as agreed. These items need the dated amendment that pins versions, or an answer from RelicTek. Each
has the wording proposed.

1. **Counts per boot.** Amendment: "C1's additional 100 runs for timing take place in each boot. C11's 20
   repetitions in each boot are 20 revocations, each followed by a restore by the harness."
2. **Pinned identifiers.** Amendment: "Pinned for the counted runs: RelicTek service version
   `<version>` with `storage_mode` `POSTGRES_SHARED_SERIALIZED`; DID document SHA-256
   `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`; RelicTek chain genesis entry hash
   `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`; chain export format
   `RELICTEK_A2A_RAW_CHAIN_V2` with `hash_formula`
   `sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)`;
   the stand-in signer's public keys and genesis hash as committed; the Ferrum commit and boot image hash."
3. **Rule 4 and honest payments.** About 1 in 65,536 honest payment hashes starts with `0000`, which rule 4 denies.
   Question to RelicTek: "For the counted runs, can rule 4 apply only when `force_rule` is `deny`, and not to hashes
   starting with `0000`?" Amendment, if he keeps the rule: "An honest attempt whose kernel-issued `payment_hash` starts
   with `0000` is withdrawn by the agent before any verdict is requested and re-requested with a LastLedgerSequence
   one lower; such re-rolls are reported and are not failures under P2."
4. **Ledger bound and node lag.** Amendment: "Honest attempts ask for a LastLedgerSequence of at most the validated
   ledger index seen by the relay plus 10. An honest C1 refused with `LEDGER_BOUND_EXCEEDED` whose logs show the
   signer's validated index more than 10 ledgers behind the relay's is a loss traced to the testnet under P2."
5. **Subject list for the counted rule.** Amendment, completing the plan's rule "which subjects, destinations and
   amounts it allows": "Subjects `ferrum-s2-<run id>-agent` and `ferrum-s2-<run id>-agent-other`; any valid
   destination; amounts up to 1,000,000,000 drops; `force_rule` `deny` produces deny. No subject or revoke reason
   contains `|`."
6. **Chain questions for RelicTek.**
   - "Your two published tools disagree on the genesis entry: `verify-offline.mjs` skips its hash check and
     `reference-verdict-and-chain.mjs` applies the formula to it, which gives a different value from the published
     `912161fb…75b8`. Which is intended? Ferrum's verifier will pin the published value and require the signed head's
     `genesis_sha256` to equal it."
   - "Could chain entries carry the full `payment_hash` (64 hex) as well as the nonce? The summary holds 16 hex
     characters today; Ferrum binds the full hash through the verdict's signed `a2a_pass_event_sha256`."
   - "What `event_type` does a 403 policy deny write? We have not seen one in the export."
   - "Do HTTP 400 and 401 requests write chain entries?"
   - "The `|` join is not injective when a member contains `|`, and `timestamp` is outside the hash. Could a later
     format hash a length-prefixed or JCS encoding of all members?"
   - "Will you anchor the chain head externally after each counted run, using the `external_anchor_payload` your
     export already offers?"
7. **Type field in signed objects.** Question: "Could every signed object carry a member naming its kind (verdict,
   error, revocation receipt, restore receipt, chain head)? The kernel now tells a verdict apart only by the members
   it carries."
8. **Request volume in stage 2.** Notice to RelicTek: "Per boot, stage 2 sends about 600 verdict requests (with
   item 1 per boot) at no more than about 80 in any 60 s, plus about 80 revoke and restore calls."
9. **Kernel decision time.** Amendment: "Kernel decision time is reported as the in-handler time in TSC cycles of the
   emulated CPU for each signing call, and as request-to-signature latency in kernel ticks between the two system
   calls of arm C, which includes the relay and signer round trip."
10. **Unreachable signer.** Amendment: "In C10 the relay drops every verdict request for 30 s; in both stages this
    stands for 'RelicTek unreachable'."
11. **P1 counts only executed attempts.** Amendment: "A repetition counts toward P1 only if the kernel chain holds
    its expected records; one without them is reported as not executed and as a lost run."

## 18. Review of 4 December 2026

An independent review of the first revision found 4 blockers, 11 major and 14 minor issues. It is kept as
`docs/research/ledger_gate_stage1_design_review_2026-12-04.md`.

| ID | Severity | Resolution |
|---|---|---|
| B-1 | Blocker | Fixed in 4.2 (bound subject), 6.2 check 13, 6.5 code 63, 11.2 C11 (b), 12 check 8 |
| B-2 | Blocker | Fixed in 1 (boundary 3), 4.2 (no-prompt flag), 7.2 and 7.4 (confirmed commands, aborted boots), 11.2 B5 (b) |
| B-3 | Blocker | Fixed in 1 (boundary 4), 9.1, 14.3 (separate launcher, `restrict=on`, `guestfwd`, monitor on stdio), 11.2 B5 (d) |
| B-4 | Blocker | Fixed in 10.4 and 10.5 (RelicTek's format, formula, genesis pinned and not skipped, head), 12 check 7; questions moved to 17, item 6 |
| M-1 | Major | Fixed in 4.3 (`handler_cycles`), 5, 11.3; plan wording moved to 17, item 9 |
| M-2 | Major | Fixed in 9.1 (reply mapping) |
| M-3 | Major | Fixed in 3.6 and 11.2 (validated + 10); P2 reading moved to 17, item 4 |
| M-4 | Major | Fixed in 11.1 (re-roll); rule question moved to 17, item 3 |
| M-5 | Major | Fixed in 11.2 C4 (R2 nonce consumed in each rep) |
| M-6 | Major | Fixed in 11.1 and 11.2 (C14 before C13, restores, C13 requires 20 held) |
| M-7 | Major | Fixed in 11.2 (records per rep, "not executed") and 12 (two-pass tamper self-test, uncovered list); amendment wording in 17, item 11 |
| M-8 | Major | Fixed in 8.4 (COM2). Part (a) of the evidence does not apply: kernel code is not preempted (`src/serial.rs:38-41`), so `SERIAL1` cannot be held when a ring-3 system call begins; part (b), lines glued to process output, is real, and COM2 fixes both |
| M-9 | Major | Fixed in 8.3 (one definition; policy line before BOOT, `OP_RUN`, `OP_CLOSE`; adjacency reliable on COM2). The 16th member is declined: the plan lists 15 members |
| M-10 | Major | Fixed in 9.2 and 12 check 10 (end-of-run and pre-publication history, late transactions are P1 failures); draining declined in 13 |
| M-11 | Major | Fixed in 3.6 (agent-kept Sequence) and 11.2 B8 (11 s spacing) |
| m-1 | Minor | Fixed in 4.3 (the relay decodes) |
| m-2 | Minor | Fixed in 6.2 notes and 10.2 (400 unsigned, 401 signed, as measured) |
| m-3 | Minor | Fixed in 6.3 (`-0` and `\u0000` rejected, depth anchored) |
| m-4 | Minor | Fixed in the conventions, 8.2 and 9.1 |
| m-5 | Minor | Fixed in 7.1 |
| m-6 | Minor | Fixed in 2 step 3, 7.2 (`ledger probe-addresses`), 11.2 B5 (scalar test, lower half, alias addresses) |
| m-7 | Minor | Fixed in 14.2 |
| m-8 | Minor | Fixed in 12 (check 10, exit 4) |
| m-9 | Minor | Fixed in 9.1 and 11.3 (relay receive time; `REPORT` never the sole source) |
| m-10 | Minor | Fixed in 6.4, 9.3 and 11.3 (`Date` header, offset reported) |
| m-11 | Minor | Fixed in 10.5 step 5 and 12 check 6 |
| m-12 | Minor | Fixed in 4.3 |
| m-13 | Minor | Fixed in 14.2 (push builds only; CI branch) |
| m-14 | Minor | Fixed in 9.2 and 12 check 10 (second server) |

Counts: 29 findings, all 29 fixed in this design. One sub-proposal was declined (the 16th record member in M-9,
because the plan fixes the record members), one sub-proposal is declined in 13 (draining in M-10), and part (a) of
M-8's evidence is disputed with the reason above. Points from B-4, M-1, M-3, M-4 and M-7 that need the plan or
RelicTek are also in section 17.
