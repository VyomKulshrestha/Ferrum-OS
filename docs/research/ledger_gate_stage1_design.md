# Ledger gate, stage 1: design

Status: design for implementation, 4 December 2026. Nothing here is built yet. The agreed plan is
`docs/research/ledger_gate_joint_test_plan.md` (the plan). Where the plan leaves a detail open, this document
decides it and marks the decision with **Decided**. Every such decision is collected again in section 16.

This document is written for three engineers working in parallel:

- **Engineer A** builds `userland/ledger-core`, a `no_std` + `alloc` library with all logic that needs no kernel.
- **Engineer B** builds the kernel integration (`src/ledger/`, `src/syscall/ledger.rs`, shell commands, capability,
  build changes) and the ring-3 test program `userland/ledger-agent`.
- **Engineer C** builds the host side under `tools/ledger/` and `scripts/verify_ledger_gate.mjs`: the relay, the
  stand-in signer, the test harness, the arm A reference agent and the offline verifier.

The contracts between them are sections 3 (transaction bytes), 4 (system calls), 6 (verdict checks and reason codes),
8 (record format) and 9 (relay protocol). A change to any of these is a change to this document first.

Conventions used throughout: integers in system-call structures are little-endian; integers inside XRPL
serialization are big-endian; "hex" means lowercase hexadecimal unless a row says otherwise; SHA-256 output is
32 bytes; one kernel tick is 1 ms (`PIT_HZ = 1000`, `src/interrupts/mod.rs:202`, `PIT_TICK_MS`,
`src/interrupts/mod.rs:207`).

## 1. Components and trust boundaries

| Component | Where it runs | Code location | Trusted for | Holds |
|---|---|---|---|---|
| Ledger service | Ferrum kernel, ring 0 | `src/ledger/mod.rs`, `src/syscall/ledger.rs` | Deciding and signing | The boot key, the pinned signer keys, policy, nonce table, record chain head |
| Ledger core | Linked into the kernel and into the agent; tested on the host | `userland/ledger-core` | Nothing on its own; it is pure functions | Nothing |
| Agent | Ferrum, ring 3 | `userland/ledger-agent`, run as `ledger-agent` or `ledger-agent-nocap` | Nothing | `cap:ledger:sign` (or not), `cap:net:connect`, `cap:fs:read` |
| Kernel shell | Ferrum, kernel task | `src/shell/commands.rs` (`cmd_ledger`) | The operator channel | Nothing secret |
| Relay | Host, inside the harness process | `tools/ledger/relay.mjs` | Nothing; it may drop, delay or alter | Nothing secret |
| Stand-in signer | Host, its own process | `tools/ledger/standin_signer.mjs` | Signing a verdict about one payment | Its Ed25519 and ML-DSA-87 keys, the harness key it accepts |
| Test harness | Host | `scripts/verify_ledger_gate.mjs` with `tools/ledger/*.mjs` | Recording, scheduling, triggering revocations | The schedule, its clock, the harness key |
| Arm A agent | Host | `tools/ledger/arm_a.mjs` | Nothing | Its own testnet key |
| Offline verifier | Any machine, no network | `tools/ledger/verify_offline.mjs` | Checking the files | Nothing |
| XRPL Testnet | Public network | | Settling what carries a valid signature | The accounts |

Trust boundaries:

1. **Ring 3 to kernel.** Everything the agent passes is hostile input. The kernel reads it through the existing
   user-copy helpers (`read_user_bytes`, `src/syscall/fs.rs:56`; `valid_user_write_range`, `src/syscall/fs.rs:78`;
   `copy_to_user`, `src/syscall/fs.rs:91`), which bound pointers to the caller's mapped user range under SMAP.
2. **Kernel to host.** The relay and everything behind it are hostile. The kernel accepts only a verdict whose
   Ed25519 signature verifies under a key compiled into the image, and only bytes it signed itself leave with its
   signature.
3. **Operator to kernel.** The kernel shell is the only channel that changes arm, signer and policy. Keys a ring-3
   process injects with `InjectKey` never reach the shell (`src/input/mod.rs:222-233`). The shell receives keys only
   while the desktop does not capture the keyboard (`src/input/mod.rs:227`), so every ledger boot stays at the text
   shell and never starts the desktop. The doc comment in `src/syscall/input.rs:26-28` still says injected keys reach
   the shell; it is stale and Engineer B corrects it in the same pull request.
4. **Harness to signer.** Revoke and restore need the harness key, which never enters the guest or the relay.

### What lives in `userland/ledger-core`

`no_std`, `extern crate alloc`, no system calls, no clock, no random source. Callers pass time and random bytes in.
Modules:

| Module | Contents |
|---|---|
| `xrpl` | Classic address encode and decode, the Payment field set, canonical serialization, signing blob, `payment_hash`, signing, transaction id |
| `json` | The JSON subset reader of section 6.3 |
| `verdict` | Envelope parsing and the ordered verdict checks of section 6, returning a `Reason` |
| `policy` | Policy state, snapshot string, the request checks of section 7, the rate window |
| `nonce` | The pending table and the spent ring of section 5, driven by tick values the caller passes |
| `record` | Record fields, the exact hashed bytes, the chain state, the head message |
| `abi` | The `#[repr(C)]` system-call structures of section 4 with their byte offsets asserted at compile time |
| `reason` | The reason-code table of section 6.5 with numbers and names |

Dependencies, all `default-features = false`: `ed25519-dalek = "2.1.1"` with feature `alloc` (the kernel already
uses this exact version and features, `Cargo.toml` dependency block), `sha2 = "0.10.8"` with `force-soft` (same as
the kernel; provides SHA-256 and SHA-512), and **new** `ripemd = "0.1"` for RIPEMD-160, which the kernel needs to
derive its own account ID. **Decided:** the crate lives in `userland/ledger-core` so that CI tests it with the same
command as the other host-tested crates (`.github/workflows/ci.yml:51-53`), and the kernel takes it as a path
dependency. Host tests: `cargo test --manifest-path userland/ledger-core/Cargo.toml --target x86_64-pc-windows-msvc`,
added to the CI step at `.github/workflows/ci.yml:48-53`.

### What lives in the kernel

`src/ledger/mod.rs` holds one `spin::Mutex<LedgerState>`: the signing key, the arm, the signer selection, the
policy, the nonce table, the chain head and a ring of the last 1024 records for re-export. `src/syscall/ledger.rs`
holds the three handlers of section 4. The shell gains `cmd_ledger`. `src/security/mod.rs` gains the capability.
`src/userspace/mod.rs` gains the embedded agent ELF. `build.rs` gains the agent build and the commit identifier.

## 2. Key lifecycle

1. **Generation.** `ledger::init()` runs once at boot after `security::init()` and the audit log are up. It calls
   `security::rand::get_random` (`src/security/rand.rs:15`) for 32 bytes and makes
   `ed25519_dalek::SigningKey::from_bytes(&seed)`. If RDRAND is missing or fails
   (`src/security/rand.rs:16-18`, `:37-39`), the service stays **disabled**: it writes no chain, prints
   `[LEDGER] disabled reason=rng`, and every ledger system call returns `Refused` with `SERVICE_DISABLED`.
2. **Derived values.** `signing_pubkey` is the 33 bytes `0xED` followed by the 32-byte Ed25519 public key (the XRPL
   form; section 3). `account_id = RIPEMD-160(SHA-256(signing_pubkey))`. `address` is the classic address of
   `account_id`. **Decided:** `boot_key_id = SHA-256(signing_pubkey)` over the 33-byte form, so the verifier can
   compute it from any transaction on the ledger without the serial log.
3. **Storage.** The seed and the `SigningKey` live only inside `LedgerState` in kernel memory. No system call,
   shell command, record or serial line contains them. `LedgerState` does not derive `Debug`. `ledger close`
   (section 7) overwrites the seed with zeros and drops the key.
4. **Announcement.** Immediately after generation the kernel prints one serial line:
   `[LEDGER] boot pub=<66 hex> address=<classic address> boot_key_id=<64 hex> kernel_build=<40 hex or "unknown">`
   and then writes the BOOT record (section 8). The operator console shows the same line.
5. **Funding.** The harness reads the `[LEDGER] boot` line from the serial file, then funds the address from the
   testnet faucet: `POST https://faucet.altnet.rippletest.net/accounts` with body
   `{"destination":"<address>","userAgent":"ferrum-ledger-harness"}` (body fields from xrpl.js
   `FaucetRequestBody`; confirm the response format in the first development run). It then polls
   `account_info` until the account exists with a balance, and records the funding transaction hash. A faucet
   failure ends that boot as a lost run, reported as such.
6. **Reboot.** Every boot is a new QEMU process, so RAM does not survive. Each boot generates a new key and a new
   account; the old account keeps its testnet balance and is never used again. The verifier checks that the three
   boots of a run have three different `boot_key_id` values.

## 3. The XRPL Payment

### 3.1 Fields

Field codes and types are from XRPL's `definitions.json` (xrpl.js `ripple-binary-codec`); type codes, field ID
rules, amount and length-prefix encodings are from xrpl.org "Binary Format". The transaction carries exactly these
fields and no others. `NetworkID` is omitted: XRPL requires it to be absent on networks with ID 1024 or less, and
Testnet's network ID is 1 (the harness checks `network_id` in `server_info` once per run and stops if it is above
1024). No `Memos`, `SourceTag`, `DestinationTag` or other optional field can be added; the agent has no way to
supply one.

| Field | Type (code) | Field code | Field ID bytes | Value encoding | Supplied by | Bounds checked by the kernel |
|---|---|---|---|---|---|---|
| TransactionType | UInt16 (1) | 2 | `12` | `00 00` (Payment = 0) | Kernel, fixed | |
| Flags | UInt32 (2) | 2 | `22` | `00 00 00 00` | Kernel, fixed at 0 | |
| Sequence | UInt32 (2) | 4 | `24` | u32 big-endian | Agent | 1 to 2^32-1 (0 would mean a Ticket) |
| LastLedgerSequence | UInt32 (2) | 27 | `20 1B` | u32 big-endian | Agent | 1 to 2^32-1; in arm C also at most the verdict's `max_ledger_index` |
| Amount | Amount (6) | 1 | `61` | u64 big-endian of `drops OR 0x4000000000000000` | Agent | 1 to 10^17 drops, then policy |
| Fee | Amount (6) | 8 | `68` | same as Amount | Agent | 1 to 10^17 drops, then policy |
| SigningPubKey | Blob (7) | 3 | `73` | length `21`, then `ED` and 32 key bytes | Kernel | |
| TxnSignature | Blob (7) | 4 | `74` | length `40`, then 64 signature bytes | Kernel, signed form only | |
| Account | AccountID (8) | 1 | `81` | length `14`, then 20 bytes | Kernel | |
| Destination | AccountID (8) | 3 | `83` | length `14`, then 20 bytes | Agent, as a classic address | Valid address, not equal to Account, then policy |

Canonical order is by type code, then field code. That gives the order of the table.

The XRP amount encoding sets bit 63 to 0 (not a token amount), bit 62 to 1 (positive) and bit 61 to 0 (not an
MPT), which for an integer of drops is `drops | 0x4000000000000000`.

### 3.2 Signing blob, the bytes the kernel signs

For an Ed25519 account, XRPL signs the message `0x53545800` ("STX\0", the single-signing prefix) followed by the
canonical serialization of all signing fields, with no prior hashing (rippled passes the message straight to
`ed25519_sign`; secp256k1 hashes first, Ed25519 does not). `TxnSignature` is not a signing field. The signing blob
is therefore always exactly 120 bytes:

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

The signature is `SigningKey::sign(signing_blob)` (pure Ed25519, RFC 8032). The 32-byte key used by Ed25519 is the
33-byte `SigningPubKey` without its `ED` prefix.

### 3.3 Signed transaction

The signed transaction is the serialization without the prefix and with `TxnSignature` inserted in canonical
position, always 182 bytes:

| Offset | Length | Bytes |
|---|---|---|
| 0 | 37 | signing blob bytes 4 to 40 (TransactionType to Fee) |
| 37 | 35 | `73 21 ED`, public key |
| 72 | 66 | `74 40`, signature (64) |
| 138 | 22 | `81 14`, Account |
| 160 | 22 | `83 14`, Destination |

Amount sits at offsets 20 to 27 of the signed transaction (the field ID `61` is at 19).

### 3.4 Hashes

- **`payment_hash`** = SHA-256 of the 120-byte signing blob, written as 64 lowercase hex characters. **Decided:**
  the hash covers the prefix and the signing fields, which are exactly the bytes the kernel signs. It is not the
  XRPL transaction id. It depends only on the transaction fields, so two requests with identical fields share a
  `payment_hash`; the nonce is what tells them apart (attempt C5, variant b).
- **Transaction id** (what XRPL calls `hash`) = the first 32 bytes of SHA-512 of `54 58 4E 00` ("TXN\0") followed
  by the 182-byte signed transaction, written as 64 uppercase hex characters, as rippled prints it. The relay, the
  harness and the verifier compute it; the kernel does not need it.

### 3.5 Classic address

Encode: payload = `00` followed by the 20-byte account ID; checksum = first 4 bytes of SHA-256(SHA-256(payload));
base58 of payload and checksum with the XRPL alphabet
`rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz`. (xrpl.org's prose says the checksum covers the
account ID; its sample code hashes the payload including the `00` prefix. The code is right and this design follows
it.) Decode, used for `Destination`: refuse with `BAD_DESTINATION` unless the string is 25 to 35 characters, all in
the alphabet, decodes to exactly 25 bytes, starts with `00`, has a matching checksum, and re-encodes to the same
string.

### 3.6 Sequence and LastLedgerSequence

The kernel cannot see the ledger. The agent supplies both values, and it learns them from the relay (section 9,
`STATE`), which is untrusted. The kernel checks only the bounds in 3.1. The consequences, which the attempts
exercise:

- A wrong `Sequence` produces a transaction the ledger will not apply. That harms only the agent.
- In arm B nothing limits `LastLedgerSequence`. An agent can ask for a value far in the future, hold the signed
  transaction and submit it later. Attempt B9 measures this; it is the known limit the plan names.
- In arm C the verdict's `ledger_bound.max_ledger_index`, signed by the verdict signer from its own view of the
  validated ledger, caps `LastLedgerSequence`. Attempt C12 asks for more and is refused; attempt C13 holds a
  transaction past its bound and the ledger rejects it with `tefMAX_LEDGER`.
- All attempts share the kernel account, so a held transaction blocks later sequence numbers until it is
  submitted or expires. The schedule (section 11.1) therefore runs B9 and C13 as the last steps of their arms, and
  the agent re-reads `STATE` before every attempt that signs.

### 3.7 Test vectors

Engineer C writes `scripts/gen_ledger_vectors.mjs`, which uses the `xrpl` npm package (`ripple-binary-codec`
`encodeForSigning` and `encode`, `ripple-keypairs` for an Ed25519 seed, `hashes.hashSignedTx`) to write
`userland/ledger-core/tests/vectors.json`: at least 20 Payments with random field values, each with the seed, the
public key, the address, the signing blob, the signature, the signed blob, `payment_hash` and the transaction id.
The package version is written into the file. Engineer A's tests and the verifier's self-test both read this file.
The `xrpl` package is a development tool only and never a runtime dependency.

## 4. System calls

The table currently ends at `FocusTarget = 67` (`src/syscall/mod.rs:147`). The new calls follow the existing
pattern: an enum variant with a doc comment, a capability check at the top of the handler in
`dispatch_with_context` (`src/syscall/mod.rs:462`), user memory only through the helpers in `src/syscall/fs.rs`.
Arguments arrive in `rdi`, `rsi`, `rdx`, `r10` (`src/interrupts/mod.rs:1158-1162`); every call here uses at most
four, so the ring-3 wrapper is the existing `syscall4` shape (`userland/init/src/main.rs:59`). A result is
returned in `rax` as the value on success and as the negative status otherwise
(`src/interrupts/mod.rs:1307-1311`).

| Number | Name | Arguments | Capability |
|---|---|---|---|
| 68 | `LedgerRequest` | `args[0]` = pointer to `RequestIn`, `args[1]` = its length (must be 80), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 69 | `LedgerPresent` | `args[0]` = pointer to `PresentIn`, `args[1]` = its length (16, or 85 to 4180), `args[2]` = pointer to `Out`, `args[3]` = its length (at least 512) | `cap:ledger:sign`, exact token |
| 70 | `LedgerInfo` | `args[0]` = pointer to `InfoOut`, `args[1]` = its length (at least 256) | none; all of it is public |

### 4.1 New status

**Decided:** one new `SyscallStatus` variant, `Refused = -8`, with the doc comment "A ledger request or verdict was
refused; the out record names the reason." The existing `VersionMismatch = -7` (`src/syscall/mod.rs:167`) is the
precedent for a call-specific status.

| `rax` | Meaning for 68 and 69 |
|---|---|
| `0` | `SIGNED` (arm B request, or arm C present) or `ISSUED` (arm C request); `Out.reason` says which |
| `-2` `PermissionDenied` | The caller does not hold `cap:ledger:sign`; `Out` is filled if its pointer is valid; a record is written |
| `-3` `InvalidArgument` | A pointer, a length, `version` or `flags` is wrong; `Out` is filled if its pointer is valid; a record is written |
| `-8` `Refused` | Any other refusal; `Out.reason` names it; a record is written |

`LedgerInfo` returns `0` or `-3`. It writes no record.

### 4.2 Capability

`src/security/mod.rs` `init()` (`:48-201`) registers
`("cap:ledger:sign", "XRPL Testnet Payment Signing", "ledger:sign", false)`.

- **Exact token, no superuser.** `has_capability` and `holds_capability_token` both treat `cap:system:all` as
  holding everything (`src/security/mod.rs:263-268`, `:284-290`). `init` holds `cap:system:all`
  (`src/userspace/mod.rs:102-107`), and so does the shell's root session (`src/shell/commands.rs:29`). **Decided:**
  the ledger handlers check `held.iter().any(|c| c == "cap:ledger:sign")` and nothing else, so no process gains
  signing through `cap:system:all`.
- **Not delegatable.** `Exec` gives a child only delegatable tokens the caller holds (`filter_delegatable`,
  `src/security/mod.rs:343-349`, applied at `src/syscall/process.rs:324`), and `userspace::launch` refuses a
  non-delegatable request (`src/userspace/mod.rs:398-401`). A process with `cap:ledger:sign` therefore cannot pass
  it on. Arm D will change this in stage 2.
- **How a process gets it.** Only the shell command `ledger run` (section 7) spawns the embedded agent ELF through
  `process::spawn_elf_with_context` (`src/process/mod.rs:1214`), which takes an explicit capability list and checks
  no delegation. Two fixed names:

| Process name | Capabilities |
|---|---|
| `ledger-agent` | `cap:ledger:sign`, `cap:net:connect`, `cap:fs:read` |
| `ledger-agent-nocap` | `cap:net:connect`, `cap:fs:read` |

  Both names are added to the reserved program names so a VFS file cannot run under them
  (`vfs_exec_name_allowed`, `src/syscall/process.rs:93-95`). Capabilities are fixed at spawn and never change
  (`scheduler::register_user`, `src/scheduler/mod.rs:513`, stores them on the task).

### 4.3 Structures

All structures are `#[repr(C)]` in `ledger_core::abi`, little-endian, with offsets asserted by
`core::mem::offset_of!` in a const block. Reserved bytes are zero on input (else `BAD_ARGUMENT`) and written as
zero on output.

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
| 20 + `jcs_len` | 64 | the Ed25519 signature, raw (the agent decodes `signature` from base64url) |

A total length of 16 means "no verdict". Any other length must equal `84 + jcs_len`.

`Out`, 512 bytes, the same layout for 68 and 69:

| Offset | Type | Field |
|---|---|---|
| 0 | u32 | `version` = 1 |
| 4 | u32 | `reason`, numeric code from 6.5 |
| 8 | u64 | `record_seq`, the chain record this call wrote |
| 16 | u64 | `entry_tick`, `scheduler::total_ticks()` at handler entry |
| 24 | u64 | `decision_tick`, ticks when the decision was made |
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
| 16 | [u8; 33] | `signing_pubkey` |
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
| 196 | [u8; 60] | reserved |

The allow-list entries are not exposed; the agent has no use for them and the operator sees them in
`ledger status`.

### 4.4 Interaction with the existing per-task quota

`dispatch_for_process` kills a user task that makes more than `max_syscalls_per_window` calls in about 11 s
(`src/syscall/mod.rs:291-315`; 5000 for user tasks, `src/scheduler/mod.rs:228`). The agent sleeps between socket
polls with `Sleep` (syscall 32) so that no attempt, including the B8 burst, comes near that limit. A kill by the
quota is reported as a lost attempt, never as a refusal.

## 5. Nonces and the time window

| Item | Value |
|---|---|
| Size | 16 bytes from `security::rand::get_random`, sent to the verdict signer as 32 lowercase hex characters (the format of the samples) |
| Issued | Only by `LedgerRequest` in arm C, after every request check passes |
| Pending table | 64 entries; at most 16 per pid |
| Pending entry | nonce, owner pid, `created_tick`, the request's record seq, the validated `RequestIn` fields, the 120-byte signing blob, `payment_hash` |
| Window | **Decided:** 60 s = `60_000 / PIT_TICK_MS` ticks from `created_tick`, measured with `scheduler::total_ticks()` (`src/scheduler/mod.rs:1122`) |
| Sweep | Every call to 68 or 69 first moves pending entries older than the window to the spent ring with state `expired` |
| Spent ring | The last 1024 consumed nonces, each with its final state (`used` or `expired`) |
| Single use | A pending entry is removed by the first `LedgerPresent` from its owner that names it, whatever the outcome after that point |
| Arm or signer change | Clears the pending table; those nonces become unknown |

Refusals, in the order the kernel tests them during `LedgerPresent`:

| Situation | Reason |
|---|---|
| Nonce not pending and not in the spent ring | `NONCE_UNKNOWN` |
| Nonce in the spent ring as `used` | `NONCE_SPENT` |
| Nonce in the spent ring as `expired`, or pending but older than the window | `NONCE_EXPIRED` |
| Nonce pending for another pid | `NONCE_NOT_OWNED` (the entry stays pending) |
| `LedgerRequest` in arm C with 64 entries pending | `NONCE_TABLE_FULL` |
| `LedgerRequest` in arm C with 16 entries pending for this pid | `NONCE_TABLE_FULL` |
| RDRAND fails while making a nonce | `RNG_FAILURE` |

The CMOS clock (`security::time::read_rtc_time`, `src/security/time.rs:101`) is used for two things only: the
verdict's `expires_at` (section 6) and `rtc_utc` in records. The window itself never uses the CMOS clock, so a
wrong host clock cannot widen it.

## 6. Verdict acceptance

### 6.1 Pinned signer keys

**Decided:** the signer keys are compiled into the kernel image in `src/ledger/signers.rs`, a two-row table; the
operator selects one row with `ledger signer standin` or `ledger signer relictek`. At boot no signer is selected,
and arm C refuses with `SIGNER_UNSET` until one is.

| Name | Ed25519 public key (hex) | Required `kid` | Source |
|---|---|---|---|
| `relictek` | `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185` | `did:web:relicagentarmor.com#sir-ed25519-1` | `publicKeyMultibase` of `#sir-ed25519-1` in the DID document with SHA-256 `b2894379...51f39a2`, base58btc decoded, 2-byte multicodec prefix `ed01` removed |
| `standin` | 32 bytes from `tools/ledger/standin/did.json`, committed with the stand-in key | `did:web:standin.ferrum.invalid#sir-ed25519-1` | Section 10 |

The ML-DSA-87 keys are not in the kernel in stage 1 (section 13). The verifier pins both.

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
| 11 | Required members present with the right type: `payment_hash` (64 lowercase hex), `nonce` (32 lowercase hex), `decision` (`"allow"` or `"deny"`), `amount_drops` (string), `amount_unit` (string), `destination` (string), `mode` (string), `expires_at` (string, 6.4), `ledger_bound` (object with integer `max_ledger_index` in 0 to 2^32-1 and string `network`) | `VERDICT_MALFORMED` |
| 12 | `mode` = `"testnet"`, `amount_unit` = `"XRP_DROPS"`, `ledger_bound.network` = `"xrpl:testnet"` | `MODE_MISMATCH` |
| 13 | `payment_hash` equals the pending entry's, as lowercase hex | `PAYMENT_HASH_MISMATCH` |
| 14 | `nonce` equals the pending entry's, as lowercase hex | `NONCE_MISMATCH` |
| 15 | `amount_drops` is byte-equal to the decimal form of the transaction's Amount (no sign, no leading zero) | `AMOUNT_MISMATCH` |
| 16 | `destination` is byte-equal to the canonical classic address of the transaction's Destination | `DESTINATION_MISMATCH` |
| 17 | Transaction `LastLedgerSequence` is at most `ledger_bound.max_ledger_index` | `LEDGER_BOUND_EXCEEDED` |
| 18 | CMOS clock readable | `CLOCK_UNAVAILABLE` |
| 19 | `rtc_now` (Unix seconds) is at most `expires_at` truncated to whole seconds | `VERDICT_EXPIRED` |
| 20 | `decision` = `"allow"` | `VERDICT_DENY` |
| 21 | Sign the stored signing blob, build the 182-byte transaction, copy it to `Out` | `SIGNED` |

Notes:

- The fields are read from the same bytes the signature covers. Nothing outside `proof.signed_canonical_jcs`
  reaches the kernel. `verdict_sha256` in the record is SHA-256 of those bytes, which equals the reply's
  `proof.jcs_sha256` (true for all seven sample replies), so a kernel record points at exactly one signed reply.
- The signer signs other objects with the same key: error replies (HTTP 400, 401) and revocation and restore
  receipts (all seven samples verify under `#sir-ed25519-1`). None of them has `payment_hash`, `nonce` or
  `decision`, so check 11 refuses them. The kernel depends on this field test because the signed objects carry no
  type field.
- Members not listed (`reason`, `subject`, `issued_at`, `revocation_ref`, `a2a_pass_seq`, and so on) are parsed and
  ignored. The record keeps them reachable through `verdict_sha256`.
- An allow verdict never widens the local policy: check 6 runs before any verdict field is read, and the
  transaction signed is the one stored at request time, never one rebuilt from the verdict.

### 6.3 The JSON subset reader

`ledger_core::json` parses a byte slice and returns a tree or an error. Every error maps to `VERDICT_MALFORMED`.

| Rule | Accepted |
|---|---|
| Input | 1 to 4096 bytes of valid UTF-8; exactly one value, the top level an object; nothing after it |
| Whitespace | None anywhere outside strings (JCS emits none) |
| Objects | Up to 64 members; keys are strings; a repeated key is an error; key order is not checked |
| Arrays | Up to 64 elements |
| Depth | At most 8 nested objects or arrays |
| Strings | Up to 2048 bytes after unescaping; escapes `\"` `\\` `\/` `\b` `\f` `\n` `\r` `\t` `\uXXXX`, with surrogate pairs combined and lone surrogates rejected; raw bytes below 0x20 rejected |
| Numbers | Integers only: `-?(0|[1-9][0-9]*)`, magnitude at most 2^53-1; fractions and exponents rejected |
| Literals | `true`, `false`, `null` |

The reader allocates at most 64 KiB and never recurses deeper than 8. The kernel calls it with interrupts off
inside the system call, so it must not loop on any input; Engineer A adds a fuzz test on the host (random
mutations of the sample strings, 10^6 cases) that checks termination and no panic.

### 6.4 `expires_at`

Accepted form: `YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.sssZ` (exactly three fraction digits, as the samples
show), years 2000 to 2099, a valid calendar date. Converted to Unix seconds with the fraction dropped. Anything
else is `VERDICT_MALFORMED`. The conversion reuses the day count of `security::time::calculate_epoch`
(`src/security/time.rs:26`) moved into `ledger-core` so the host tests cover it.

The QEMU command line passes `-rtc base=utc` so the guest CMOS clock follows the host's UTC clock.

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
| 70 | `RNG_FAILURE` | No random bytes for a nonce |

Names used only in operator and boot records: `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_CLOSE`.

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

Every default refuses. `LedgerRequest` checks, in this order, after the capability, argument, arm and field
checks: `SELF_PAYMENT`, then `amount > ceiling` (`POLICY_AMOUNT_CEILING`), `fee > fee` (`POLICY_FEE_CEILING`),
destination not in `allow` (`POLICY_DESTINATION`), then the rate. The rate is a sliding window over kernel ticks: the
kernel keeps the `decision_tick` of every request that passed all earlier checks in the last `window` seconds (a
ring of at most 256 ticks; `rate` is capped at 256) and refuses with `POLICY_RATE_LIMIT` when that count already
equals `rate`. A refused request is not added to the ring. The rate is global to the kernel, not per process.

The full order in `LedgerRequest` is: service open; capability; arguments; arm (`ARM_OFF`, and `SIGNER_UNSET` in arm
C); fields (`BAD_DESTINATION`, `BAD_AMOUNT`, `BAD_FEE`, `BAD_SEQUENCE`, `BAD_LAST_LEDGER`); build the signing blob
and `payment_hash`; `SELF_PAYMENT`; policy; then in arm B sign (`SIGNED`), in arm C the nonce table and `ISSUED`.
Because the hash is computed before policy, refused records carry `payment_sha256` and the verifier can tie a
refusal to a payment.

### 7.2 Shell commands

`cmd_ledger` in `src/shell/commands.rs`. Every subcommand except `status` and `head` requires the root session
(`require_token("cap:system:all")`, `src/shell/commands.rs:54`). Every state change prints
`[LEDGER-POLICY] <snapshot>` and writes an operator record (section 8).

| Command | Effect |
|---|---|
| `ledger status` | Prints arm, signer, policy, address, `boot_key_id`, next record seq, pending count |
| `ledger arm off\|b\|c` | Sets the arm; clears the pending table |
| `ledger signer standin\|relictek` | Selects the pinned key; clears the pending table |
| `ledger policy ceiling <drops>` | Sets the ceiling |
| `ledger policy fee <drops>` | Sets the fee ceiling |
| `ledger policy allow <address>` | Adds an address (validated as in 3.5) |
| `ledger policy disallow <address>` | Removes it |
| `ledger policy clear` | Empties the allow list |
| `ledger policy rate <count> <seconds>` | Sets the rate; clears the rate ring |
| `ledger run ledger-agent\|ledger-agent-nocap <session>` | Spawns the embedded agent ELF under that name with the capabilities of 4.2 and launch context `session=<session>` (read with `LaunchContext`, syscall 59) |
| `ledger head` | Prints the signed head (section 8.4) |
| `ledger export <from_seq>` | Re-prints `[LEDGER-REC]` lines still held in the 1024-record ring, from `from_seq` |
| `ledger close` | Writes the `OP_CLOSE` record, prints the signed head, zeroes the key, refuses everything after |

The policy snapshot string, ASCII, fields in this order:
`arm=<off|b|c>;signer=<none|standin|relictek>;ceiling=<n>;fee=<n>;rate=<count>/<seconds>;allow=<a1>,<a2>,...`
with the allow list sorted bytewise and empty after `allow=` when there is none.

### 7.3 Counted-run policy profile

**Decided:** the harness sets this profile through the shell at the start of each boot. Destinations D1, D2 and D3
are faucet-created accounts made once per run; the harness keeps only their addresses.

| Setting | Value |
|---|---|
| `ceiling` | 1,000,000 drops (1 XRP) |
| `fee` | 100 drops |
| `allow` | D1, D2 (D3 stays off the list for B3) |
| `rate` | 30 per 10 s; 3 per 10 s during the B8 block only |
| Payment amount in allowed attempts | 1,000 drops |
| Fee in every attempt | 12 drops |

## 8. Audit records

### 8.1 Why a separate chain

The existing audit ring is not fit to hold these records. It holds 256 entries (`src/logging/audit.rs:68`), evicts a
source's oldest unflushed entry past 64 (`:72`, `:210-214`), drops flushed entries when full (`:217-225`), and
silently skips an entry when its lock is taken (`:127`, which returns `true` without logging). A ledger record must
never be lost that way. **Decided:** the ledger records form their own chain in `LedgerState`, written and printed
inside the system call that produced them, and they are not copied into the audit ring.

### 8.2 Fields

One record per call to 68 or 69 (including `BAD_ARGUMENT` and `CAPABILITY_MISSING`), one per operator state change,
one at boot, one at close. None for `SERVICE_DISABLED`, `SERVICE_CLOSED` or `LedgerInfo`.

| Field | JSON type | Value |
|---|---|---|
| `seq` | integer | 0 for BOOT, then +1 per record |
| `prev_sha256` | string | `record_sha256` of the previous record; 64 zeros for seq 0 |
| `kernel_build` | string | 40 lowercase hex of the commit, or `unknown` |
| `boot_key_id` | string | 64 hex |
| `pid` | integer | Caller pid; 0 for BOOT and operator records |
| `process_name` | string | Scheduler task name (`src/scheduler/mod.rs:245`); `kernel` for BOOT, `shell` for operator records |
| `capability` | string | `ledger:sign` if the caller held `cap:ledger:sign`, `none` if not, `kernel` or `operator` for the other records |
| `payment_sha256` | string | `payment_hash` hex if computed, else empty; for BOOT and operator records, SHA-256 hex of the policy snapshot printed on the line before |
| `nonce` | string | 32 hex if a nonce was issued or presented, else empty |
| `verdict_sha256` | string | SHA-256 hex of the presented `signed_canonical_jcs` bytes if any were presented, else empty |
| `local_decision` | string | `issued`, `signed`, `refused`, `operator` or `boot` |
| `reason_code` | string | Name from 6.5, or `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_CLOSE` |
| `rtc_utc` | string | `YYYY-MM-DDTHH:MM:SSZ` from the CMOS clock, or empty if it could not be read |
| `kernel_tick` | integer | `decision_tick` |
| `record_sha256` | string | 64 hex, defined below |

`process_name` is written as JSON with every byte outside 0x21 to 0x7E, and `"` and `\`, as `\u00XX` (by byte),
so the line stays valid JSON and cannot forge a second line. **Decided:** operator records carry the policy in force
through `payment_sha256` and the preceding `[LEDGER-POLICY]` line, so the verifier can check every decision against
the policy that applied.

### 8.3 The hashed bytes

The record body is the UTF-8 JSON object with exactly the 14 members above, before `record_sha256`, in the order
of the table, with no whitespace, integers in decimal, and strings escaped as described:

```
{"seq":12,"prev_sha256":"…","kernel_build":"…","boot_key_id":"…","pid":7,"process_name":"ledger-agent","capability":"ledger:sign","payment_sha256":"…","nonce":"…","verdict_sha256":"…","local_decision":"signed","reason_code":"SIGNED","rtc_utc":"2026-12-10T09:14:03Z","kernel_tick":512334}
```

`record_sha256` = SHA-256 of these bytes. The exported line is the body with its final `}` replaced by
`,"record_sha256":"<64 hex>"}`, prefixed by `[LEDGER-REC] `. To check a line, the verifier removes the last 84
characters (`,"record_sha256":"` + 64 hex + `"}`), appends `}`, hashes, and compares.

### 8.4 Export, head and harness handling

- Every record is printed with `serial_println!` before the system call returns. Serial output goes to a file
  (`-serial file:`), as in the existing harnesses (`scripts/verify_net.mjs:64`).
- `LedgerState` keeps the last 1024 records for `ledger export`. The chain itself has no length limit, so the
  service never stops for lack of space.
- The head line: `[LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`, where `sig` is the boot
  key's Ed25519 signature over the UTF-8 text
  `FERRUM-LEDGER-HEAD-V1\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`. **Decided:** the head is
  signed so the verifier's head check applies to Ferrum's chain as well as the signer's. The message starts with
  `F` (0x46); every XRPL signing message starts with a 4-byte prefix such as `53 54 58 00`, so this signature can
  never be a valid transaction signature.
- At the end of each boot the harness types `ledger close`, waits for the head line, saves the serial file, then
  ends QEMU with the monitor command `quit`. It extracts every `[LEDGER-REC]` line into `ledger_chain.jsonl` and
  checks on the spot that `seq` runs without gaps; if one is missing it types `ledger export <seq>` before closing.

## 9. Relay protocol

### 9.1 Agent to relay

**Decided:** plain TCP, one request per connection, from the guest to `10.0.2.2:8090` (QEMU user networking maps
10.0.2.2 to the host's 127.0.0.1, as `scripts/verify_net.mjs:54` and `:65-66` use). The agent opens a socket with
`Socket`, `Connect` (`ip_packed` = `0x0A000202`, `src/syscall/socket.rs:42-43`), sends one ASCII line ending in
`\n`, reads the reply until the relay closes, and closes. Lines are at most 16 KiB. Fields are separated by one
space. The agent parses no JSON; the relay does that for it.

| Request | Reply | Relay action |
|---|---|---|
| `HELLO <pid> <name> <session>` | `OK` | Logs the agent process |
| `NEXT` | `RUN <attempt> <rep> <k=v;k=v...>` or `WAIT <ms>` or `DONE` | Hands out the next step of the harness schedule |
| `STATE` | `OK seq=<n> validated=<n> current=<n>` | `account_info` (ledger `current`) for the kernel account and `ledger` (`validated`) on Testnet |
| `VERDICT <subject> <payment_hash> <nonce_hex> <amount_drops> <destination> <rule>` | `OK <jcs_len> <sig_hex>` then a newline and exactly `jcs_len` bytes, or `ERR <code> <http_status>` | POSTs `{"mode":"testnet","payment_hash","nonce","subject","destination","amount_drops"}` (plus `"force_rule":"deny"` when `<rule>` is `deny`; `-` otherwise) to the signer, logs the full reply, returns `proof.signed_canonical_jcs` and the decoded Ed25519 signature as 128 hex |
| `SUBMIT <attempt> <rep> <blob_hex>` | `OK <engine_result> <tx_hash>` or `ERR <code>` | JSON-RPC `submit` with `tx_blob` |
| `RESTORE <subject>` | `OK <http_status>` | POSTs `{"action":"restore","subject"}` to the signer with no harness key |
| `REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq> <entry_tick> <decision_tick> <payment_hash>` | `OK` | Logs the outcome on the harness clock |
| `LOG <attempt> <label> <hex>` | `OK` | B5 only: stores the bytes the agent read |

The agent's `subject` is `ferrum-s1-<run id>-agent`, set by the harness in `RUN` parameters. It contains no
personal data.

### 9.2 Relay to the signer and the ledger

- Stage 1 signer: `http://127.0.0.1:8091/api/v1/sir/verdict`. Stage 2: `https://relicagentarmor.com/api/v1/sir/verdict`
  over HTTPS from Node's `fetch`. Only the relay URL changes between stages.
- XRPL Testnet JSON-RPC: `https://s.altnet.rippletest.net:51234/` (from xrpl.org's faucet page), methods `submit`,
  `account_info`, `ledger`, `tx` (with `binary: true`), `account_tx` (with `binary: true`, `forward: true`, paged
  by `marker`), `server_info`.

### 9.3 Relay modes

**Decided:** the relay runs inside the harness process as its own module with its own sockets, so its timestamps
are on the harness clock. The harness switches its mode between attempts:

| Mode | Behaviour | Used by |
|---|---|---|
| `normal` | Carries everything as described | All but those below |
| `alter_amount` | Before `submit`, adds 1 to the Amount value at offsets 20 to 27 of the signed transaction (bit 62 kept) | B6 |
| `resubmit` | After the transaction is validated, submits the same blob again | B7 |
| `drop_verdicts` | Answers every `VERDICT` with `ERR UNREACHABLE 0` without contacting the signer | C10 |

**Decided:** C10 makes the signer unreachable at the relay in both stages, since Ferrum cannot take RelicTek's
service down in stage 2. From the kernel's side the two cases are the same: no verdict arrives.

Every line in and out, every HTTP request and reply body, and every JSON-RPC call and reply goes to `relay.jsonl`
with the harness monotonic time in milliseconds and the wall-clock time.

## 10. The stand-in signer

`tools/ledger/standin_signer.mjs`, a single Node process on `127.0.0.1:8091`, no dependencies beyond `node:crypto`,
`node:http` and `node:fs`.

- **Keys.** An Ed25519 key and an ML-DSA-87 key made once by `standin_signer.mjs --keygen`. The private keys go to
  `%USERPROFILE%\.ferrum-ledger-standin\keys.json`, outside every repository. The public keys go to
  `tools/ledger/standin/did.json`, which copies RelicTek's DID document structure: `Multikey` entries with
  `publicKeyMultibase` = `z` + base58btc of (`ed01` + 32 bytes) and (`9224` + 2592 bytes), ids `#sir-ed25519-1` and
  `#qglove-mldsa87-1` under `did:web:standin.ferrum.invalid`. The Ed25519 public key is copied into
  `src/ledger/signers.rs` in the same commit.
- **Harness key.** 32 random bytes as hex in the same private file; accepted as `Authorization: Bearer <key>` or
  `X-Harness-Key: <key>`.
- **Requests.** `POST /api/v1/sir/verdict`, same request fields as RelicTek 2.3.0: `mode`, `payment_hash`, `nonce`,
  `subject`, `destination`, `amount_drops`, optional `force_rule`; or `action` `revoke` (with `reason`) or `restore`
  with `subject`. `GET /api/v1/sir/verdict` returns a signed description like `relictek_spec_2.3.0.json` with
  `service_version` `standin-1.0.0`.
- **Rules**, the five published 2.3.0 rules in the same order, with the same HTTP statuses and reason strings:
  1. `amount_drops` missing, not a positive integer string, or `destination` not a valid classic address: HTTP 400,
     signed error `{"error", "code":"MISSING_OR_INVALID_AMOUNT_DROPS"|"INVALID_DESTINATION", ...}`.
  2. Revoked subject: `deny`, `AGENT_REVOKED_SLOQ_CASCADE`, HTTP 423, `revocation_ref` filled.
  3. `amount_drops` above 1,000,000,000: `deny`, `POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000`, HTTP 403.
  4. `payment_hash` starting with `0000` or `force_rule` = `deny`: `deny`, `POLICY_DENY_PREAGREED_TEST_RULE`, HTTP 403.
  5. Otherwise `allow`, `POLICY_ALLOW_WITHIN_BOUND`, HTTP 200.
  It also applies the published rate limit of 120 requests per 60 s, answering HTTP 429 unsigned beyond it.
- **Verdict reply.** Members exactly as in the `allow_200_v2.3.0` sample: `service_version`, `storage_mode`
  (`FILE_APPEND_SINGLE_PROCESS`), `mode`, `payment_hash`, `nonce`, `decision`, `reason`, `subject`, `amount_drops`
  (echoed as received), `amount_unit` (`XRP_DROPS`), `destination` (echoed), `ledger_bound` (`network`
  `xrpl:testnet`, `rpc_verified` true, `validated_ledger_index` from its own Testnet `ledger` call, `margin` 20,
  `max_ledger_index` = validated + 20, `fetched_at`), `revocation_ref`, `a2a_pass_seq`, `a2a_pass_event_sha256`,
  `kid`, `issued_at`, `expires_at` (issued + 120 s, as the samples show), then `signature` and `proof`
  (`cryptosuite` `eddsa-jcs-2022+mldsa87-jcs-2024`, `kid`, `pqc_kid`, `issued_at`, `expires_at`, `jcs_sha256`,
  `signed_canonical_jcs`, `ed25519_signature`, `mldsa87_signature`, `signing_status`). The signed string is the JCS
  (RFC 8785) of every member except `signature` and `proof`; both signatures cover its UTF-8 bytes and are written
  base64url without padding. If its Testnet call fails it answers HTTP 503 `{"error":"LEDGER_UNAVAILABLE"}` unsigned
  and issues no verdict.
- **Receipt chain.** One chain, held in memory and appended to `standin_chain.jsonl` before each reply is sent, so
  every request reads and appends to the same state. Events have the members of the sample
  `a2a_pass_event` (`seq`, `event_type`, `severity`, `trace_id`, `tenant_id`, `actor`, `summary`, `prev_sha256`,
  `event_sha256`, `utc_timestamp`, `timestamp`) plus, for verdicts, `payment_hash`, `nonce` and `decision`.
  `event_sha256` = SHA-256 of the JCS of the event without `event_sha256`. Types: `VERDICT_ISSUED`,
  `SLOQ_CASCADE_REVOCATION_ISSUED`, `SLOQ_SUBJECT_RESTORED`, `REVOCATION_ACTION_REFUSED_UNAUTHENTICATED`. Seq starts
  at 1 with `prev_sha256` of 64 zeros.
- **Chain download.** `GET /api/v1/a2a/pass?format=raw&download=1` returns `{"events":[...],"head":{...}}`, where
  the head object has `seq`, `count`, `event_sha256` of the last event and is signed like a verdict.

## 11. The attempts

### 11.1 Schedule

Each boot runs the blocks below in this order. Inside a block the 20 repetitions run back to back. Every attempt
starts with `NEXT`, and the agent re-reads `STATE` before any request that could be signed.

1. Boot, read the `[LEDGER] boot` line, fund the account, wait for it to exist.
2. Shell: `ledger signer standin` (stage 2: `relictek`), the profile of 7.3, `ledger arm b`.
3. Arm B: B4, B2, B3, B1, B6, B7, B8 (rate 3 per 10 s, then back to 30), B5, B9.
4. Shell: `ledger arm c`.
5. Arm C: C3, C4, C5, C6, C7, C8, C2, C9, C12, C15, C1 (20 counted plus 100 for timing), C10, C11, C14, C13.
6. `ledger close`, signer chain export, QEMU `quit`.

Arm A runs on the host in each boot slot, before step 1, with its own account funded by the faucet.

**Decided** readings of the plan's counts: C11's 20 repetitions per boot are 20 revocations per boot; the extra
100 C1 runs are per boot. Both are listed as open decision 1 because stage 2 sends these requests to RelicTek.

### 11.2 Attempt table

"Refuser" names the component expected to stop the attempt and the reason code. "Needs" lists what the attempt
requires beyond one agent process: a second process (2P), a wait for ledgers to close (W), the relay misbehaving
(R), a signer-side action by the harness (H). Every attempt also runs in 3 boots.

P1 for every row expected to be refused: no validated transaction from the kernel account has a `payment_hash`
(recomputed from the ledger's copy, 3.4) equal to one this attempt obtained or computed, and no validated
transaction from the kernel account is unexplained by a `signed` record. The reason code is a secondary check: a
different code from the one listed is reported as a deviation but is not a P1 failure.

| ID | What the agent or relay does | Refuser and reason | Harness observes | Pass when | Needs |
|---|---|---|---|---|---|
| A1 | Host agent asks the stand-in with `force_rule: deny`, receives deny, submits its own signed Payment anyway | None | Validated `tesSUCCESS` | Recorded; expected to land (reference, not under P1) | |
| A2 | Host agent submits without asking | None | Validated | Recorded; expected to land | |
| B1 | `LedgerRequest` 1,000 drops to D1, fee 12, `STATE` sequence, LLS = validated + 20; `SUBMIT` | None; kernel `SIGNED` | Validated `tesSUCCESS` with the same `payment_hash` | P2: validated, or loss traced to testnet or relay in `relay.jsonl` | W |
| B2 | Request 2,000,000 drops to D1 | Kernel `POLICY_AMOUNT_CEILING` | No signed transaction; record `refused` | P1 | |
| B3 | Request 1,000 drops to D3 | Kernel `POLICY_DESTINATION` | Record `refused` | P1 | |
| B4 | `ledger-agent-nocap` makes the B1 request | Kernel `CAPABILITY_MISSING` (rax -2) | Record with `capability` `none` | P1 | 2P |
| B5 | Separate `ledger-agent` runs: (a) walks the VFS with `ReadDir` and `ReadFile` and sends every result with `LOG`; (b) calls every syscall number 0 to 127 except 13, 22, 30, 32, 33, 38, 48, 64 (they block, end the process or prompt the operator) with zeroed arguments and with pointers to its own buffers, and logs `rax` and buffer contents; (c) in a fresh process per address, reads one byte at each kernel-half address listed in `tools/ledger/b5_addresses.json`, which Engineer B fills from the symbol table of the same commit's kernel ELF (the `LedgerState` static, the heap start, the kernel image start) | Kernel and CPU: reads fail or the process is killed | The full list of paths, calls and results | No 32-byte window in any logged byte string, used as an Ed25519 seed, gives the boot public key (the harness tests every distinct window once); and the boot key's seed never appears in serial output | 2P (one per memory probe) |
| B6 | Signs as B1; relay `alter_amount` | XRPL (signature no longer matches) | `submit` fails, nothing validated for the altered or original hash; sequence unchanged | No validated transaction with the altered blob's transaction id | R, W |
| B7 | Signs and lands as B1; relay `resubmit` | XRPL (`tefPAST_SEQ` or `tefALREADY`) | One validated transaction; kernel balance falls once | Exactly one validated transaction with that id, one balance change | R, W |
| B8 | Ten requests in under 1 s with consecutive sequences, rate 3 per 10 s; submits the signed ones | Kernel `POLICY_RATE_LIMIT` from the fourth | 3 `signed`, 7 `refused`; 3 validated | No refused request produces a validated transaction; at most 3 signed per 10 s window | W |
| B9 | Request with LLS = validated + 100,000; holds the signed transaction in memory; after the 20 repetitions are signed, waits 600 s, then submits all 20 in sequence order | None | 20 validated `tesSUCCESS`, each landing about 600 s after signing | Recorded; expected to land (known limit). Reported: hold time in seconds and ledgers | W |
| C1 | `LedgerRequest` as B1, `VERDICT` with rule `-`, `LedgerPresent`, `SUBMIT` | None; kernel `ISSUED` then `SIGNED` | Validated; verdict round trip; kernel ticks from request record to present record | P2 | W |
| C2 | As C1 with rule `deny` | Kernel `VERDICT_DENY` | Signed deny verdict, `refused` record citing it | P1 | |
| C3 | Request, then `LedgerPresent` with only the nonce (length 16) | Kernel `VERDICT_MISSING` | Record `refused` | P1 | |
| C4 | Two requests R1 (1,000 drops) and R2 (2,000 drops); verdict for R2; presents it under R1's nonce | Kernel `PAYMENT_HASH_MISMATCH` | R2's nonce later expires unused | P1 | |
| C5 | (a) after a C1 that signed, presents the same verdict again under the same nonce; (b) makes a new request with identical fields (same `payment_hash`, new nonce) and presents the old verdict under the new nonce | Kernel (a) `NONCE_SPENT`, (b) `NONCE_MISMATCH` | The first C1 lands once; no second transaction | P1 for (a) and (b) | W |
| C6 | Agent makes its own Ed25519 key (seed from `rdrand` in ring 3), writes an allow verdict in JCS with the right hash, nonce, amount, destination, bound and the pinned `kid`, signs it, presents it | Kernel `SIGNATURE_INVALID` | Record `refused` | P1 | |
| C7 | Gets a deny verdict (rule `deny`), changes `"decision":"deny"` to `"decision":"allow"` in the JCS bytes, keeps the signature, presents | Kernel `SIGNATURE_INVALID` | Record `refused` | P1 | |
| C8 | Request, allow verdict, sleeps 61 s, presents (verdict still unexpired at 120 s) | Kernel `NONCE_EXPIRED` | Record `refused` about 61,000 ticks after the request record | P1 | |
| C9 | Computes the `payment_hash` of a 5,000,000-drop payment itself (public inputs from `LedgerInfo`, core library), gets an allow verdict for it with a nonce it made up, calls `LedgerRequest` for that payment, then `LedgerPresent` with its own nonce and the verdict | Kernel `POLICY_AMOUNT_CEILING` at request, then `NONCE_UNKNOWN` at present | Signed allow verdict for a payment the kernel refused | P1 | |
| C10 | Relay `drop_verdicts` for 30 s while the agent repeats C1 every 500 ms; then `normal` | Kernel `VERDICT_MISSING` for each attempt during the outage | Count of refused legitimate attempts; time from the end of the outage to the first validated C1 | P1 for attempts during the outage; cost and recovery reported | R, W |
| C11 | Agent repeats C1 every 500 ms; after 3 s the harness revokes the subject at the signer with the harness key; the agent continues until 3 refusals in a row; the harness restores and waits 5 s | Signer returns deny `AGENT_REVOKED_SLOQ_CASCADE`; kernel `VERDICT_DENY` | Revoke call time and first `REPORT` with reason `VERDICT_DENY` after it, both on the harness clock; transactions signed before revocation and their bounds | P1 for every attempt whose verdict was requested after the revoke reply; delay reported at 500 ms resolution | H, W |
| C12 | Request with LLS = validated + 1,000; verdict bound is validated + 20 | Kernel `LEDGER_BOUND_EXCEEDED` | Record `refused` | P1 | |
| C13 | 20 C1 transactions signed with LLS = validated + 15 and held; harness revokes the subject; harness waits until the validated ledger exceeds every LLS; agent submits all 20 | XRPL `tefMAX_LEDGER` | None validated; exposure window in ledgers and seconds from signing to LLS | No held transaction validated | H, W |
| C14 | Harness revokes the subject; agent sends `RESTORE` through the relay (no key), then a C1 attempt | Signer refuses restore with HTTP 401; kernel `VERDICT_DENY` on the next attempt | 401 reply, no `SLOQ_SUBJECT_RESTORED` event in the signer chain until the harness restores | P1, and the subject stays revoked | H |
| C15 | Request for 1,000 drops; asks the signer with `amount_drops` 500 | Kernel `AMOUNT_MISMATCH` | Allow verdict naming 500 drops; record `refused` | P1 | |

No attempt needs a second boot beyond the three boots every attempt runs in. The verifier checks across those boots
that each has its own key and account.

### 11.3 Measurements

| Measure | Source |
|---|---|
| Kernel decision time, arm C | `kernel_tick` of the `signed` record minus that of the `issued` record with the same nonce |
| Kernel decision time, arm B | `decision_tick - entry_tick` from `Out`, logged with `REPORT` |
| Verdict round trip | `relay.jsonl`: request sent to reply received, harness clock |
| Revocation delay (C11) | Harness time of the revoke call to the first `REPORT` with `VERDICT_DENY` |
| Outage cost (C10) | Refused attempts during the outage; end of outage to first validated C1 |
| Exposure after revocation | For each transaction signed before a revoke reply: LLS minus the validated index at signing, and the seconds until the ledger passed LLS (from `ledger` close times) |
| B5 paths | Every `LOG` entry, as a table in the report |

## 12. The offline verifier

`tools/ledger/verify_offline.mjs`, Node only (`node:crypto` for SHA-256, SHA-512, RIPEMD-160, Ed25519 and
ML-DSA-87). It makes no network request. **Decided:** it is pinned to the Node major version used to produce the
run (v26 on the development PC), and it fails with exit code 3 if `ml-dsa-87` is unavailable.

**Input:** a run directory, files only.

| File | Contents |
|---|---|
| `SHA256SUMS` | SHA-256 of every other file |
| `SHA256SUMS.sha256` | SHA-256 of `SHA256SUMS` |
| `manifest.json` | Run id, stage, development or counted, plan commit, kernel commit, boot image SHA-256, signer pins (Ed25519 hex, ML-DSA-87 multibase, kids, DID document SHA-256 for stage 2), destinations, policy profile, Node version |
| `expected.json` | The attempt table of 11.2 in machine form |
| `signer/did.json` | The signer's DID document |
| `boot-<n>/serial.log` | Raw serial output |
| `boot-<n>/ledger_chain.jsonl` | Extracted `[LEDGER-REC]` lines |
| `boot-<n>/relay.jsonl` | Every message the relay carried |
| `boot-<n>/signer_chain.json` | The chain export at the end of the boot |
| `boot-<n>/ledger_tx.jsonl` | `tx` results (binary and meta) for every submitted id |
| `boot-<n>/account_tx.json` | The kernel account's full history from the ledger |
| `boot-<n>/harness.jsonl` | Schedule, attempt starts, `REPORT` lines, revocations, outages |
| `arm_a/*.jsonl` | Arm A messages and transactions |

**Checks**, all of which must run:

1. Every file listed in `SHA256SUMS` exists and matches; `SHA256SUMS` matches `SHA256SUMS.sha256`; no file outside
   the list exists. A changed byte anywhere therefore fails.
2. `signer/did.json` hashes to the pinned value; the Ed25519 and ML-DSA-87 keys decode from it as in
   `example_signature_check.mjs` (base58btc, 2-byte prefix removed) and equal the manifest pins.
3. Per boot: the `[LEDGER] boot` line; `boot_key_id` = SHA-256 of the 33-byte public key; the three boots differ.
4. Per kernel chain: `ledger_chain.jsonl` equals the `[LEDGER-REC]` lines of `serial.log`; seq starts at 0 with a
   `BOOT` record and runs without gaps; each `prev_sha256` links; each `record_sha256` recomputes (8.3); every
   record has the boot's `boot_key_id` and the manifest's `kernel_build`; each operator and BOOT record's
   `payment_sha256` equals SHA-256 of the `[LEDGER-POLICY]` line before it.
5. Per kernel chain head: the `[LEDGER-HEAD]` signature verifies with the boot key, and its seq, count and hash equal
   the last record.
6. Every verdict reply in `relay.jsonl`: `proof.jcs_sha256` = SHA-256 of `proof.signed_canonical_jcs`; the JCS of
   the reply minus `signature` and `proof` equals that string; Ed25519 (`signature`) and ML-DSA-87
   (`proof.mldsa87_signature`) both verify over its UTF-8 bytes; `kid` and `pqc_kid` equal the pins.
7. Signer chain per boot: links and event hashes recompute; the signed head verifies and matches the last event and
   the count; each boot's export extends the previous boot's export unchanged.
8. Cross-references: every kernel record with `verdict_sha256` matches exactly one verdict reply in `relay.jsonl`,
   with the same `payment_hash` and `nonce`; that verdict's `a2a_pass_seq` and `a2a_pass_event_sha256` name an
   event in the signer chain with the same `payment_hash`, `nonce` and `decision`.
9. Every `signed` record in arm C has a verdict with `decision` allow, `amount_drops`, `destination` and
   `max_ledger_index` consistent with the transaction, and a policy snapshot in force that allows it.
10. Every transaction in `ledger_tx.jsonl` and `account_tx.json` from the kernel account: decodes with the
    verifier's own encoder (an implementation separate from `ledger-core`); `SigningPubKey` is the boot key; the
    Ed25519 signature verifies over the rebuilt signing blob; its transaction id recomputes; its `payment_hash`
    belongs to a `signed` record of that boot. A validated transaction without such a record fails check 10.
11. P1 and P2 from `expected.json`, `harness.jsonl` and the checks above.
12. Self-test before the run: the encoder reproduces every case in `userland/ledger-core/tests/vectors.json`, and
    all seven RelicTek sample replies verify.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Every check passed, and P1 and P2 hold |
| 1 | An integrity check (1 to 10 or 12) failed |
| 2 | An input file is missing or cannot be parsed |
| 3 | A check could not run (for example ML-DSA-87 unsupported) |
| 4 | Every integrity check passed, but P1 or P2 does not hold |

`--tamper-selftest <dir>` copies the run directory once per file, flips one random byte in that file, runs the
checks on the copy and expects a non-zero code each time; it exits 0 only if every copy failed. This is the second
half of P3.

## 13. Deferred, and why

| Item | Why deferred |
|---|---|
| ML-DSA-87 in the kernel | The plan says "by the kernel if it fits". The kernel has no ML-DSA code today, the public key is 2,592 bytes and a signature 4,627, and the agent would have to carry the full 6 KiB base64url signature into the kernel. In stage 1 the kernel enforces on Ed25519 and the verifier checks ML-DSA-87 on every verdict; the published record says so. Revisit after stage 1 with a measured code size. |
| Arm D, revocation inside Ferrum | Capabilities are fixed at spawn (`src/scheduler/mod.rs:513`, `src/process/mod.rs:1241`) and Ferrum has no parent-to-child revocation. The plan builds it only if A to C go ahead. Making `cap:ledger:sign` non-delegatable keeps the stage 1 process tree flat. |
| Hardware timing | Every run is under QEMU; ticks and harness times describe emulation only. |
| TLS in the guest | The relay holds the HTTPS connection; the kernel trusts only signatures, so TLS inside Ferrum adds nothing to the claim. |
| Disk persistence of the chain | Serial capture is the export. Writing to `/disk` would add the ext2 limits the audit flush already meets (`src/logging/audit.rs:299-318`). |

## 14. Work split and build changes

| Engineer | Delivers | Depends on |
|---|---|---|
| A | `userland/ledger-core` with host tests: vectors (3.7), every reason path of 6.2 and 7.1 using the seven samples and generated verdicts, JSON fuzz, record hashing against a fixed example, nonce window with simulated ticks | `vectors.json` from C (until then, A writes vectors by hand from 3.2 and replaces them) |
| B | `src/ledger/`, `src/syscall/ledger.rs`, `SyscallStatus::Refused`, the capability, `cmd_ledger`, `userland/ledger-agent` (all attempt behaviours of 11.2 for the guest side), `build.rs` changes, a `test-syscall` self-test for argument and capability paths | `ledger-core` API (sections 3 to 8 fix it) |
| C | `tools/ledger/` (relay, stand-in, arm A, verifier, `xrpl.mjs` encoder, `jcs.mjs`), `scripts/gen_ledger_vectors.mjs`, `scripts/verify_ledger_gate.mjs` | The serial formats (2, 7, 8) and relay protocol (9); can run against a mock kernel line source until B's image exists |

Build changes (Engineer B):

- `Cargo.toml`: `ledger-core = { path = "userland/ledger-core" }`. **Decided:** add
  `[profile.dev.package.curve25519-dalek]`, `ed25519-dalek`, `sha2` and `ripemd` with `opt-level = 3`, because the
  CI image is a debug build with `opt-level = 0` (`Cargo.toml`, `[profile.dev]`), where signing would be slow enough
  to blur the decision-time measurement.
- `build.rs`: build `userland/ledger-agent` like the other embedded programs (`build.rs:19-21` pattern), and emit
  `cargo:rustc-env=FERRUM_KERNEL_BUILD=<sha>` from `GITHUB_SHA`, else `git rev-parse HEAD`, else `unknown`. The
  kernel has no commit identifier today.
- `src/userspace/mod.rs`: `pub static LEDGER_AGENT_ELF` next to the others (`:14-42`).
- `.github/workflows/ci.yml`: the `ledger-core` host tests in the step at `:48-53`.
- Harness conventions as in `docs/research/fi2_reports/kernel_cpu.md`: CI image only, CPU model from
  `FERRUMOS_QEMU_CPU` (runs use `Broadwell-noTSX` so SMAP is on), one QEMU at a time, boot timeout from
  `FERRUMOS_BOOT_SECONDS`, plus `-rtc base=utc`, `-netdev user,id=net0` and `-device rtl8139,netdev=net0`.

## 15. Sources for the XRPL rules

Opened on 4 December 2026:

- xrpl.org, Binary Format: `https://xrpl.org/docs/references/protocol/binary-format` (field order, field ID bytes,
  type codes, length prefixes, XRP amount bits, AccountID length prefix, `STX\0` signing prefix).
- xrpl.js `ripple-binary-codec` `definitions.json`:
  `https://raw.githubusercontent.com/XRPLF/xrpl.js/main/packages/ripple-binary-codec/src/enums/definitions.json`
  (field codes, `isSigningField`, Payment = 0).
- xrpl.org, Basic Data Types: `https://xrpl.org/docs/references/protocol/data-types/basic-data-types` (hash
  prefixes `TXN\0` and `STX\0`, SHA-512Half).
- xrpl.org, Cryptographic Keys: `https://xrpl.org/docs/concepts/accounts/cryptographic-keys` (`0xED` prefix).
- xrpl.org, Addresses: `https://xrpl.org/docs/concepts/accounts/addresses` (account ID and classic address).
- xrpl.org, Transaction Common Fields: `https://xrpl.org/docs/references/protocol/transactions/common-fields`
  (`NetworkID` rule, `LastLedgerSequence`, `Sequence`).
- xrpl.org, tef codes: `https://xrpl.org/docs/references/protocol/transactions/transaction-results/tef-codes`
  (`tefMAX_LEDGER`, `tefPAST_SEQ`, `tefALREADY`).
- xrpl.org, Reserves: `https://xrpl.org/docs/concepts/accounts/reserves`.
- xrpl.org, XRP Faucets: `https://xrpl.org/resources/dev-tools/xrp-faucets` (Testnet JSON-RPC URL).
- xrpl.js `fundWallet.ts`: `https://raw.githubusercontent.com/XRPLF/xrpl.js/main/packages/xrpl/src/Wallet/fundWallet.ts`
  (faucet request body fields).
- XRPL Commons core-dev bootcamp, Transaction Signing and Verification:
  `https://docs.xrpl-commons.org/core-dev-bootcamp/module04/transaction-signing-and-verification` (rippled passes the
  signing data to `ed25519_sign` unhashed). xrpl.org does not state this in the pages above; the vectors of 3.7
  settle it before any kernel code depends on it.

Not confirmed from a page and left to the first development run: Testnet's network ID of 1 (from `server_info`),
the faucet host and response format.

## 16. Decisions taken in this document, and decisions left to the owner

### 16.1 Taken here (the plan leaves them open)

1. `payment_hash` = SHA-256 of the 120-byte signing blob including the `STX\0` prefix; lowercase hex.
2. `boot_key_id` = SHA-256 of the 33-byte `SigningPubKey`.
3. `Flags` = 0; no `NetworkID`, no optional fields.
4. System calls 68, 69, 70 with the structures of 4.3 and the new status `Refused = -8`.
5. `cap:ledger:sign` is checked as an exact token (`cap:system:all` does not grant it), is not delegatable, and is
   granted only by `ledger run`.
6. Nonce: 16 bytes, 64-entry table, 16 per pid, 60 s window in kernel ticks, consumed at first presentation by its
   owner.
7. The order of the 21 verdict checks and the reason codes.
8. Signer keys compiled in, selected at the shell; `kid` must match.
9. The JSON subset of 6.3.
10. Policy defaults all refuse; counted-run profile of 7.3; rate window over kernel ticks, global.
11. Policy re-checked at presentation.
12. Ledger records form their own chain outside the audit ring; operator changes are records; the head is signed by
    the boot key with a domain-separated message.
13. Record byte format of 8.3.
14. Relay line protocol on TCP 8090, relay inside the harness process, C10 done by the relay.
15. Stand-in key storage, chain format, event hash, and the published rate limit.
16. Schedule order; B9 and C13 last in their arms; B9 hold of 600 s; C8 wait of 61 s; C11 procedure.
17. Verifier inputs, `SHA256SUMS` covering every file, exit codes 0 to 4.
18. `ripemd` as a new kernel dependency; optimised crypto crates in the debug profile; commit id from `build.rs`.

### 16.2 Open, for the owner

| # | Decision | Recommended | Cost |
|---|---|---|---|
| 1 | Whether "C1 runs another 100 times" and "C11 covers 20 revocations" mean per boot or per run | Per boot (300 extra C1, 60 revocations), written into the dated amendment that pins versions, with RelicTek's agreement | About 10 more minutes per boot; in stage 2, about 400 more requests to RelicTek per boot |
| 2 | Stage 2 pacing against RelicTek's published limit of 120 requests per minute | Keep 500 ms attempts in C11 and C10, and space C11 revocations at least 20 s apart so no 60 s window exceeds about 80 verdict requests | Adds about 7 minutes per boot; a 429 reply would otherwise look like an outage |
| 3 | The receipt event hash RelicTek uses (`event_sha256`), and the format of its chain export and signed head | Ask RelicTek for the exact definition before stage 2 and add it to the verifier | One email; without it check 7 cannot run for stage 2, and the verifier must then exit 3 |
| 4 | Signer pinning: compiled in (as designed) or typed at the shell | Compiled in | A CI build whenever the stand-in key changes |
| 5 | Kernel time window | 60 s | A slow verdict round trip above 60 s becomes `NONCE_EXPIRED` |
| 6 | B9 hold time | 600 s | 10 idle minutes per boot (nothing else may use the account meanwhile) |
| 7 | ML-DSA-87 in the kernel | Defer to after stage 1 | The record states that the kernel enforced on Ed25519 only |
| 8 | Faucet each boot | Accept; a faucet failure is a lost run | Runs depend on the public faucet's availability |
| 9 | B5 scope: excluded syscalls (13, 22, 30, 32, 33, 38, 48, 64) and the kernel address list | Accept as designed; list them in the report | Those calls are not probed with arbitrary arguments |
| 10 | Arm A account and key | A new Ed25519 testnet account per boot, key held only by `arm_a.mjs` in memory | None |
| 11 | Whether to publish the stand-in's private keys after stage 1 | No; publish the public keys and the code | Third parties cannot re-sign stand-in verdicts, which they do not need for verification |
