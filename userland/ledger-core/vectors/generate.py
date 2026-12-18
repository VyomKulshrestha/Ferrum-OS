"""Generate XRPL reference vectors for the ledger-core crate.

Every byte string in the output comes from xrpl-py (binary codec, keypairs,
address codec and the Transaction model), not from ledger-core. The keys are
derived from fixed 16-byte entropy values, so the output is deterministic:
Ed25519 signatures do not use randomness.

Usage (from userland/ledger-core):
    python -m venv vectors/.venv
    vectors/.venv/Scripts/python -m pip install -r vectors/requirements.txt
    vectors/.venv/Scripts/python vectors/generate.py > vectors/xrpl_vectors.json
"""

from __future__ import annotations

import hashlib
import json
import sys
from importlib.metadata import version
from typing import Any

import base58
from xrpl import CryptoAlgorithm
from xrpl.core import addresscodec, binarycodec, keypairs
from xrpl.models.transactions import Payment
from xrpl.models.transactions.transaction import Transaction
from xrpl.transaction import sign as model_sign
from xrpl.wallet import Wallet

MAX_DROPS = 100_000_000_000_000_000
U32_MAX = 0xFFFF_FFFF

COMMAND = "vectors/.venv/Scripts/python vectors/generate.py > vectors/xrpl_vectors.json"


def key_from_entropy(index: int) -> dict[str, str]:
    entropy = bytes([index]) * 16
    seed = keypairs.generate_seed(entropy.hex(), CryptoAlgorithm.ED25519)
    public, private = keypairs.derive_keypair(seed)
    if not public.startswith("ED") or not private.startswith("ED"):
        raise SystemExit("expected an Ed25519 key pair")
    return {
        "entropy": entropy.hex(),
        "seed": seed,
        "secret_key": private[2:].lower(),
        "public_key": public.lower(),
        "address": keypairs.derive_classic_address(public),
    }


def sha512_half(data: bytes) -> bytes:
    return hashlib.sha512(data).digest()[:32]


def build_case(
    name: str,
    key: dict[str, str],
    destination: str,
    amount: int,
    fee: int,
    sequence: int,
    flags: int,
    last_ledger_sequence: int | None,
    network_id: int | None,
) -> dict[str, Any]:
    tx: dict[str, Any] = {
        "TransactionType": "Payment",
        "Account": key["address"],
        "Destination": destination,
        "Amount": str(amount),
        "Fee": str(fee),
        "Sequence": sequence,
        "Flags": flags,
        "SigningPubKey": key["public_key"].upper(),
    }
    if last_ledger_sequence is not None:
        tx["LastLedgerSequence"] = last_ledger_sequence
    if network_id is not None:
        tx["NetworkID"] = network_id

    unsigned = binarycodec.encode(tx)
    signing = binarycodec.encode_for_signing(tx)
    signature = keypairs.sign(bytes.fromhex(signing), "ED" + key["secret_key"].upper())
    if not keypairs.is_valid_message(
        bytes.fromhex(signing), bytes.fromhex(signature), key["public_key"].upper()
    ):
        raise SystemExit(f"{name}: reference signature does not verify")
    signed_tx = dict(tx, TxnSignature=signature)
    blob = binarycodec.encode(signed_tx)
    tx_id = Transaction.from_xrpl(signed_tx).get_hash()
    if binarycodec.decode(blob) != signed_tx:
        raise SystemExit(f"{name}: decode(encode(tx)) differs")

    # Cross-check with the high-level signing path (Transaction model and
    # xrpl.transaction.sign). Recorded, not required: the model may refuse
    # values the binary codec accepts.
    model_check = "not run"
    try:
        model_tx = Payment(
            account=key["address"],
            destination=destination,
            amount=str(amount),
            fee=str(fee),
            sequence=sequence,
            flags=flags,
            last_ledger_sequence=last_ledger_sequence,
            network_id=network_id,
        )
        wallet = Wallet(key["public_key"].upper(), "ED" + key["secret_key"].upper())
        signed_model = model_sign(model_tx, wallet)
        model_blob = binarycodec.encode(signed_model.to_xrpl())
        if model_blob != blob:
            raise SystemExit(f"{name}: model sign() blob differs from codec blob")
        if signed_model.get_hash() != tx_id:
            raise SystemExit(f"{name}: model hash differs")
        model_check = "match"
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 - recorded in the vector file
        model_check = f"model refused: {type(exc).__name__}"

    return {
        "name": name,
        "secret_key": key["secret_key"],
        "public_key": key["public_key"],
        "account": key["address"],
        "destination": destination,
        "destination_account_id": addresscodec.decode_classic_address(
            destination
        ).hex(),
        "amount": amount,
        "fee": fee,
        "sequence": sequence,
        "flags": flags,
        "last_ledger_sequence": last_ledger_sequence,
        "network_id": network_id,
        "unsigned": unsigned.lower(),
        "signing_bytes": signing.lower(),
        "payment_hash": hashlib.sha256(bytes.fromhex(signing)).hexdigest(),
        "signature": signature.lower(),
        "signed_blob": blob.upper(),
        "tx_id": tx_id.upper(),
        "tx_id_check": sha512_half(bytes.fromhex("54584E00" + blob)).hex().upper(),
        "model_check": model_check,
    }


def bad_addresses(good: str) -> list[dict[str, Any]]:
    alphabet = addresscodec.XRPL_ALPHABET.decode("ascii")
    out: list[dict[str, Any]] = []

    def add(reason: str, text: str, xrpl_py_accepts: bool = False) -> None:
        # xrpl-py 5.2.1 decode_classic_address checks the checksum and the
        # version byte but not the payload length, so it accepts a 19- or
        # 21-byte payload. Those entries are recorded with xrpl_py_accepts
        # true; ledger-core must reject them all the same.
        if addresscodec.is_valid_classic_address(text) != xrpl_py_accepts:
            raise SystemExit(f"negative address {reason}: unexpected xrpl-py result")
        out.append(
            {"reason": reason, "address": text, "xrpl_py_accepts": xrpl_py_accepts}
        )

    last = good[-1]
    swapped = alphabet[(alphabet.index(last) + 1) % len(alphabet)]
    add("bad checksum (last character changed)", good[:-1] + swapped)
    mid = good[10]
    add(
        "bad checksum (middle character changed)",
        good[:10] + alphabet[(alphabet.index(mid) + 1) % 58] + good[11:],
    )
    add("character 0 not in alphabet", good[:5] + "0" + good[6:])
    add("character O not in alphabet", good[:5] + "O" + good[6:])
    add("character I not in alphabet", good[:5] + "I" + good[6:])
    add("character l not in alphabet", good[:5] + "l" + good[6:])
    add("empty string", "")
    add("truncated by one character", good[:-1])
    add("one extra character", good + "r")
    add("leading space", " " + good)
    add("non-ASCII character", good[:5] + chr(0xE9) + good[6:])
    # Valid base58check payloads with the wrong version byte or length.
    account = addresscodec.decode_classic_address(good)

    def b58check(payload: bytes) -> str:
        return base58.b58encode_check(
            payload, alphabet=addresscodec.XRPL_ALPHABET
        ).decode()

    add("version byte 0x01", b58check(b"\x01" + account))
    add("account public key prefix 0x23", b58check(b"\x23" + account))
    add("payload of 19 bytes", b58check(b"\x00" + account[:19]), True)
    add("payload of 21 bytes", b58check(b"\x00" + account + b"\x00"), True)
    add("family seed is not an address", keypairs.generate_seed("00" * 16))
    return out


def main() -> None:
    keys = [key_from_entropy(i) for i in (1, 2, 3, 4, 5)]
    dest_keys = [key_from_entropy(i) for i in (0x10, 0x20, 0x30)]
    destinations = [k["address"] for k in dest_keys] + [
        "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
        "rrrrrrrrrrrrrrrrrrrrrhoLvTp",
        "rrrrrrrrrrrrrrrrrrrrBZbvji",
        "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
    ]

    amounts = [
        1,
        2,
        10,
        999_999,
        1_000_000,
        123_456_789,
        2**32,
        2**53 + 1,
        MAX_DROPS - 1,
        MAX_DROPS,
    ]
    fees = [10, 12, 15, 5_000, 1_000_000, 0]
    sequences = [0, 1, 2**31, U32_MAX - 1, U32_MAX, 7_654_321]
    llss: list[int | None] = [None, 1, 30_000_000, U32_MAX, None, 0]
    flag_values = [0, 0x8000_0000]

    cases = []
    n = 0
    for i, amount in enumerate(amounts):
        for j in range(4):
            key = keys[(i + j) % len(keys)]
            dest = destinations[(i * 3 + j) % len(destinations)]
            if dest == key["address"]:
                dest = destinations[-1]
            fee = fees[(i + 2 * j) % len(fees)]
            seq = sequences[(i * 2 + j) % len(sequences)]
            lls = llss[(i + j * 5) % len(llss)]
            flags = flag_values[0] if j < 2 else flag_values[(i + j) % 2]
            network_id = None
            if i % 5 == 4 and j == 3:
                network_id = 21338
            if i == 9 and j == 2:
                network_id = 1025
            cases.append(
                build_case(
                    f"case_{n:02d}",
                    key,
                    dest,
                    amount,
                    fee,
                    seq,
                    flags,
                    lls,
                    network_id,
                )
            )
            n += 1
    # Fee at the maximum, and the Testnet-shaped payment used by the
    # development check (Flags 0, LastLedgerSequence set, no NetworkID).
    cases.append(
        build_case(
            f"case_{n:02d}",
            keys[0],
            destinations[1],
            1,
            MAX_DROPS,
            5,
            0,
            None,
            None,
        )
    )
    n += 1
    cases.append(
        build_case(
            f"case_{n:02d}",
            keys[1],
            destinations[0],
            7,
            12,
            4_123_456,
            0,
            4_200_000,
            None,
        )
    )

    addresses = [
        {
            "address": a,
            "account_id": addresscodec.decode_classic_address(a).hex(),
        }
        for a in destinations + [k["address"] for k in keys]
    ]
    keys_out = [
        {
            "entropy": k["entropy"],
            "secret_key": k["secret_key"],
            "public_key": k["public_key"],
            "account_id": addresscodec.decode_classic_address(k["address"]).hex(),
            "address": k["address"],
        }
        for k in keys + dest_keys
    ]
    out = {
        "generator": "userland/ledger-core/vectors/generate.py",
        "command": COMMAND,
        "library": {
            "xrpl-py": version("xrpl-py"),
            "base58": version("base58"),
            "ECPy": version("ECPy"),
            "pycryptodome": version("pycryptodome"),
            "python": sys.version.split()[0],
        },
        "notes": (
            "All hex strings except signed_blob and tx_id are lowercase. "
            "tx_id comes from xrpl-py Transaction.get_hash(); tx_id_check is "
            "SHA-512Half(0x54584E00 || signed_blob) computed in the generator "
            "and must equal tx_id. model_check records whether xrpl.transaction."
            "sign() on a Payment model produced the same blob and id."
        ),
        "keys": keys_out,
        "addresses": addresses,
        "bad_addresses": bad_addresses(keys[0]["address"])
        + bad_addresses("rrrrrrrrrrrrrrrrrrrrrhoLvTp"),
        "payments": cases,
    }
    for c in cases:
        if c["tx_id"] != c["tx_id_check"]:
            raise SystemExit(f"{c['name']}: tx id mismatch")
    json.dump(out, sys.stdout, indent=1)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
