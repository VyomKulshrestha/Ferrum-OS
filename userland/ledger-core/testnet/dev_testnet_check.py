"""DEVELOPMENT CHECK ON XRPL TESTNET ONLY.

Creates a fresh Ed25519 key, funds it from the public Testnet faucet, has
ledger-core (through the `sign_payment` example binary) build and sign one
Payment of a few drops to a second faucet account, submits the blob to a
public Testnet JSON-RPC server and waits until the ledger reports it
validated with tesSUCCESS. Testnet XRP has no value; the key is thrown away.

Usage (from userland/ledger-core, after building the example):
    python testnet/dev_testnet_check.py <path to sign_payment executable>

Writes the reply of every server call to target/testnet/<tx id>.json.
Standard library only.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

# Testnet endpoints only. Never point this at a Mainnet server.
FAUCET_URL = "https://faucet.altnet.rippletest.net/accounts"
RPC_URL = "https://s.altnet.rippletest.net:51234/"
USER_AGENT = "ledger-core-dev-check"
AMOUNT_DROPS = 7
LEDGER_WINDOW = 20


def post_json(url: str, body: dict[str, Any]) -> dict[str, Any]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def rpc(method: str, params: dict[str, Any]) -> dict[str, Any]:
    reply = post_json(RPC_URL, {"method": method, "params": [params]})
    return reply["result"]


def wait_funded(address: str, log: list[Any]) -> dict[str, Any]:
    for _ in range(40):
        result = rpc("account_info", {"account": address, "ledger_index": "validated"})
        if "account_data" in result:
            log.append({"account_info": result})
            return result["account_data"]
        time.sleep(2)
    raise SystemExit(f"{address} was not funded within 80 seconds")


def signer(exe: str, entropy: str, *args: str) -> dict[str, Any]:
    env = dict(os.environ, LEDGER_CORE_DEV_ENTROPY_HEX=entropy)
    out = subprocess.run(
        [exe, *args], env=env, capture_output=True, text=True, check=True
    )
    return json.loads(out.stdout)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    exe = str(Path(sys.argv[1]).resolve())
    log: list[Any] = []

    entropy = os.urandom(16).hex()
    sender = signer(exe, entropy, "address")
    print("sender (fresh Ed25519 key):", sender["account"])

    funded = post_json(FAUCET_URL, {"destination": sender["account"]})
    log.append({"faucet_sender": funded})
    receiver_reply = post_json(FAUCET_URL, {})
    receiver_reply.pop("seed", None)  # the receiver's key is not needed
    receiver_account = receiver_reply.get("account", {})
    receiver_account.pop("secret", None)
    log.append({"faucet_receiver": receiver_reply})
    receiver = receiver_account.get("classicAddress") or receiver_account["address"]
    print("receiver (faucet account):", receiver)

    account = wait_funded(sender["account"], log)
    wait_funded(receiver, log)

    fee_reply = rpc("fee", {})
    log.append({"fee": fee_reply})
    fee = max(12, int(fee_reply["drops"]["open_ledger_fee"]))
    current = rpc("ledger_current", {})["ledger_current_index"]

    signed = signer(
        exe,
        entropy,
        "sign",
        receiver,
        str(AMOUNT_DROPS),
        str(fee),
        str(account["Sequence"]),
        str(current + LEDGER_WINDOW),
    )
    tx_id = signed["tx_id"]
    print("ledger-core tx id:", tx_id)
    print("payment_hash:", signed["payment_hash"])

    submit = rpc("submit", {"tx_blob": signed["tx_blob"]})
    log.append({"submit": submit})
    print("submit engine_result:", submit.get("engine_result"))
    server_hash = submit.get("tx_json", {}).get("hash")
    if server_hash != tx_id:
        print("server hash differs from ledger-core tx id:", server_hash)

    final: dict[str, Any] = {}
    for _ in range(40):
        time.sleep(2)
        final = rpc("tx", {"transaction": tx_id})
        if final.get("validated"):
            break
    log.append({"tx": final})

    out_dir = Path(__file__).resolve().parent.parent / "target" / "testnet"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{tx_id}.json"
    record = {
        "label": "development check, XRPL Testnet",
        "rpc": RPC_URL,
        "faucet": FAUCET_URL,
        "sender": sender["account"],
        "receiver": receiver,
        "amount_drops": AMOUNT_DROPS,
        "fee_drops": fee,
        "ledger_core": {k: v for k, v in signed.items()},
        "server": log,
    }
    out_file.write_text(json.dumps(record, indent=1), encoding="utf-8")
    result = final.get("meta", {}).get("TransactionResult")
    print("validated:", final.get("validated"), "result:", result)
    print("saved:", out_file)
    if not final.get("validated") or result != "tesSUCCESS":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
