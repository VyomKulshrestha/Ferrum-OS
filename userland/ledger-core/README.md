# ledger-core

`no_std` + `alloc` Rust library for the FerrumOS ledger gate. It builds a plain
XRP-to-XRP `Payment`, serializes it in XRPL's canonical binary format, signs it
with an Ed25519 key, and returns the signed blob and the transaction id. It has
no I/O, no `unsafe`, no floating point, and returns an `Error` value instead of
panicking. The kernel will link it later; this crate does not touch `src/`.

It also holds the gate's decision logic (design sections 5 to 8 and 10.5): the
JSON subset reader (`json`), the ordered verdict checks (`verdict`), policy and
rate window (`policy`), nonce table (`nonce`), records and head (`record`),
system-call byte layouts (`abi`), reason codes (`reason`), the two system-call
paths in order (`gate`) and the signer chain checks (`chain`). The kernel-facing
API, call order and departures from the design are in `GATE_API.md`. Gate tests
are `tests/gate.rs`, `json.rs`, `nonce.rs`, `records.rs` and `chain.rs`; the
RelicTek replies and chain export they use are in `vectors/relictek/` (sources
in `SOURCES.txt`).

## API

- `AccountId::from_address(&str)` decodes a classic address with full
  validation: 25 to 35 characters, XRPL base58 alphabet, 25-byte payload,
  version byte `0x00`, 4-byte double-SHA-256 checksum, and canonical form (the
  decoded id must re-encode to the same text). `AccountId::to_address()` encodes.
- `account_id_from_public_key(&[u8; 33])` (key must start with `0xED`) and
  `account_id_from_ed25519_public_key(&[u8; 32])`: RIPEMD-160(SHA-256(key)).
- `ed25519_secret_from_entropy(&[u8; 16])` (SHA-512Half of the seed entropy)
  and `ed25519_public_key_from_secret(&[u8; 32])` (returns `0xED || key`).
- `Payment { account, destination, amount_drops, fee_drops, sequence,
  last_ledger_sequence, flags, network_id, signing_pub_key }`:
  - `validate()`: amount 1..=10^17 drops, fee 0..=10^17 drops, flags 0 or
    `tfFullyCanonicalSig` (0x80000000) only, NetworkID absent or above 1024,
    Account different from Destination, SigningPubKey starts with `0xED`.
  - `unsigned_bytes()`: canonical serialization without TxnSignature.
  - `signing_bytes()`: `53 54 58 00` followed by the unsigned bytes. This whole
    byte string is the Ed25519 message; XRPL does not pre-hash it for Ed25519.
  - `payment_hash()`: lowercase hex SHA-256 of `signing_bytes()`.
  - `sign(&[u8; 32])`: checks that the secret produces `signing_pub_key`,
    signs, verifies the signature (`verify_strict`), and returns
    `SignedPayment { signature, blob, tx_id }` with `blob_hex()` (uppercase,
    the `tx_blob` for `submit`) and `tx_id_hex()` (uppercase).
    `tx_id` = SHA-512Half(`54 58 4E 00` || blob).

Fields in canonical order (type code, field code): TransactionType (1,2),
NetworkID (2,1), Flags (2,2), Sequence (2,4), LastLedgerSequence (2,27),
Amount (6,1), Fee (6,8), SigningPubKey (7,3), TxnSignature (7,4),
Account (8,1), Destination (8,3). Flags is always serialized, also when 0.

## Findings that shaped the field set

- NetworkID: XRPL requires it to be omitted on networks with an id of 1024 or
  less, which includes Mainnet (0), Testnet (1) and Devnet (2). A Testnet
  payment therefore has no NetworkID. The field is supported for networks
  above 1024; `validate()` refuses a value of 1024 or less.
- tfFullyCanonicalSig: documented as deprecated with no effect once the
  RequireFullyCanonicalSig amendment is enabled. The page ties it to
  transaction malleability, links only to secp256k1 signatures and says
  nothing about Ed25519. The flag is allowed but not needed; the Testnet
  check used Flags 0 and validated. Other Payment flags (tfNoRippleDirect, tfPartialPayment,
  tfLimitQuality) do not apply to XRP-to-XRP payments and are refused.
- Sequence 0 serializes like any other value and matches the reference. On
  the ledger, Sequence 0 is only meaningful together with TicketSequence,
  which this crate does not carry, so such a payment would not apply.
- Maximum amount: 10^17 drops (100 billion XRP). The XRP amount is the
  64-bit big-endian drop count OR `0x4000000000000000`; 10^17 needs 57 bits.
- xrpl-py 5.2.1 `decode_classic_address` does not check the payload length:
  a valid base58check string with a 19- or 21-byte account id is accepted
  there. ledger-core rejects both; the vector file marks those negative
  entries with `"xrpl_py_accepts": true`.

## Sources

XRPL documentation pages opened for this crate:

- https://xrpl.org/docs/references/protocol/binary-format (field ids, order,
  XRP amount, VL prefix, AccountID, signing fields, signing prefix)
- https://xrpl.org/docs/references/protocol/transactions/common-fields
  (required fields, NetworkID, tfFullyCanonicalSig)
- https://xrpl.org/docs/references/protocol/transactions/types/payment
- https://xrpl.org/docs/references/protocol/data-types/basic-data-types
  (transaction id prefix 0x54584E00, SHA-512Half)
- https://xrpl.org/docs/references/protocol/data-types/currency-formats
  (XRP limits)
- https://xrpl.org/docs/references/protocol/data-types/base58-encodings
- https://xrpl.org/docs/concepts/accounts/addresses (account id and address
  derivation)
- https://xrpl.org/docs/concepts/accounts/cryptographic-keys (Ed25519 key
  derivation, 0xED prefix)

Reference package source read (xrpl-py 5.2.1): `core/binarycodec/definitions/
definitions.json`, `core/binarycodec/main.py`, `core/binarycodec/types/
amount.py`, `core/addresscodec/codec.py`, `core/keypairs/ed25519.py`,
`asyncio/transaction/main.py`, `models/transactions/transaction.py`.

## Reference vectors

`vectors/xrpl_vectors.json` holds 42 payments, 12 addresses, 8 keys and 32
malformed addresses, all produced by xrpl-py. For every payment it records the
reference unsigned serialization, signing bytes, SHA-256 payment hash,
signature, signed blob and transaction id, and it checks that
`xrpl.transaction.sign()` on a `Payment` model gives the same blob and id.

Regenerate (Windows paths; on Linux use `vectors/.venv/bin/python`):

```
cd userland/ledger-core
python -m venv vectors/.venv
vectors/.venv/Scripts/python -m pip install -r vectors/requirements.txt
vectors/.venv/Scripts/python vectors/generate.py > vectors/xrpl_vectors.json
```

The output is deterministic; a regeneration must leave the file unchanged.

## Tests

```
TC=C:/Users/marcu/.rustup/toolchains/stable-x86_64-pc-windows-gnu
RUSTC=$TC/bin/rustc.exe RUSTDOC=$TC/bin/rustdoc.exe RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-gnu \
  $TC/bin/cargo.exe test --target x86_64-pc-windows-gnu --manifest-path userland/ledger-core/Cargo.toml
```

CI runs the same tests with `--target x86_64-pc-windows-msvc` and builds the
library for the kernel target:

```
cargo build --lib --release --manifest-path userland/ledger-core/Cargo.toml --target x86_64-unknown-none
```

## Testnet development check

`testnet/dev_testnet_check.py` is a development check against XRPL Testnet
only. It creates a fresh Ed25519 key, funds it from the Testnet faucet, has
the `sign_payment` example build and sign a 7-drop Payment to a second faucet
account, submits it to `https://s.altnet.rippletest.net:51234/` and waits for
validation. Server replies go to `target/testnet/<tx id>.json`.

```
cargo build --target x86_64-pc-windows-gnu --example sign_payment
python testnet/dev_testnet_check.py target/x86_64-pc-windows-gnu/debug/examples/sign_payment.exe
```
