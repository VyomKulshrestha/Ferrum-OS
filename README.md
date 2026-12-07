# Stage-1 Ledger Gate Counted Records and Verifier Reports

Author: Independent Researcher, India

This orphan branch (`records/stage1`) publishes the archived Stage-1 counted run records and verifier outputs on XRPL Testnet using the stand-in signer (`tools/ledger/pins.json` SHA-256 `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`, boot image SHA-256 `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a`).

## Archives

All archives exclude `.work/` working directories and contain zero `DO_NOT_PUBLISH*` files.

| Archive | Description | Size (bytes) | Archive SHA-256 | Inner `SHA256SUMS` SHA-256 |
|---|---|---|---|---|
| `counted-20261205.tar.gz` | Unfinished run (interrupted in boot 2 on host power loss; unsealed, no `manifest.json`) | 11,592,599 | `385b01f00a91d5898e5d05df7bf5b900bb3aba088ee984329a39776cc66d6d3d` | none (unsealed) |
| `counted-20261205b.tar.gz` | First counted run (3 boots, 20 reps; `SHA256SUMS` 69/69 verified) | 22,550,655 | `a9e6f41bbfce1a6a826fb188dc6beef68b06e89f8633ad41030cf2dda3c43dd2` | `7549a1254a525ca99382f974744d6e4c41ab64f6de487448c0856f79aeafe1f9` |
| `counted-20261206.tar.gz` | Second counted run (3 boots, 20 reps; `SHA256SUMS` 69/69 verified) | 22,580,260 | `408dd8a155824ecff10d98f10a207bd6ad605658f8d0f192978a98c6d325a46c` | `d1848e847fabd423a813d12809b1844dd633bc2bc571a0a118c179e3d9c261f2` |

Archive checksums for all archives and reports are listed in `ARCHIVE_SHA256SUMS.txt`.

## Reports (`reports/`)

- `reports/counted-c.verify.txt`: Offline verification of `counted-20261206` with the pinned verifier (`63a3a94`): exit 5, 11 lost repetitions, 0 P1 failures, 0 P2 failures, 0 aborted boots.
- `reports/counted-c.online.txt`: Online re-check of `counted-20261206` with the pinned verifier (`63a3a94`): exit 5, 6 items checked, 0 mismatches, 0 could not be checked.
- `reports/counted-c.after.txt`: Offline verification of `counted-20261206` with the post-run verifier (`lg/verifier-after-run1` `1dd2840`): exit 5, 15 lost repetitions (pinned 11 plus 4 unsigned-503 steps), 0 P1 failures, 0 P2 failures, 0 aborted boots.
- `reports/counted-c.after-online.txt`: Online re-check of `counted-20261206` with `lg/verifier-after-run1` (`1dd2840`): exit 5, 12 items matched the two pinned servers, 0 mismatches, 0 could not be checked.
- `reports/counted-c.tamper.txt`: Baseline-relative tamper self-test (`68b3f03`, 1,000 flips) on `counted-20261206`: exit 0 (`"ok": true`), pass 1 caught 71/71, pass 2 caught 1000/1000.
- `reports/counted-b.after-online.txt`: Online re-check of `counted-20261205b` with `lg/verifier-after-run1` (`1dd2840`): exit 4, 15 lost repetitions, 1 P1 failure (`boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its Exec`), 12 items matched, 0 mismatches, 0 could not be checked.
- `reports/counted-b.tamper.txt`: Baseline-relative tamper self-test (`68b3f03`, 1,000 flips) on `counted-20261205b`: exit 1 (`"ok": false`), pass 1 caught 71/71, pass 2 caught 999/1000 (missed `boot-1/ledger_tx.jsonl@742370` in `result.tx` of an unvalidated transaction entry).
- `reports/counted-20261205b_sha256.txt`: File-level SHA-256 inventory for `counted-20261205b`.
- `reports/counted-20261206_sha256.txt`: File-level SHA-256 inventory for `counted-20261206`.

## Verification Commands

Verify archive and report checksums:

```bash
sha256sum -c ARCHIVE_SHA256SUMS.txt
```

Unpack the counted records into a working directory:

```bash
mkdir -p unpacked
tar -xzf counted-20261205b.tar.gz -C unpacked
tar -xzf counted-20261206.tar.gz -C unpacked
```

Verify the sealed record hash lists:

```bash
(cd unpacked/counted-20261205b && sha256sum -c SHA256SUMS)
(cd unpacked/counted-20261206 && sha256sum -c SHA256SUMS)
```

Run offline or online verification from a checkout of `lg/verifier-after-run1` (`1dd2840e9ca90759841c54f6f8e0273b57c24519`) or the Stage-1 pinned commit (`c1f9bd4e928ea53d62c63be50a6eb4d6666cc4e0` / `63a3a9429604045189da8653b821e4b220128b9e`):

```bash
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-20261205b
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-20261206
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-20261206 --online
```
