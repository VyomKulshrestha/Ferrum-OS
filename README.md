# Stage-2 Ledger Gate Counted Records and Verifier Reports

This local orphan branch (`records/stage2`) stages the Stage-2 counted run archives and verifier outputs on XRPL Testnet using RelicTek (`did:web:relicagentarmor.com`, service `2.3.0-joint-eval-frozen`, storage mode `POSTGRES_SHARED_SERIALIZED`), pending joint review before publication.

Pinned configuration:
- Amendment (`docs/research/ledger_gate_amendment_stage2_2026-12-07.md`, branch `docs/ledger-gate-stage2`): `1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7`
- Host tools and harness (`ledger-gate` / `lg/stage2`): `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`
- `tools/ledger/pins.json` SHA-256: `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`
- `tools/ledger/pins_stage2.json` SHA-256: `c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf`
- Kernel commit and boot image SHA-256: `b48d244e9df0d413096600823f323ff82d259e5d` / `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a`
- DID document SHA-256 (`did:web:relicagentarmor.com`): `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`

## Archives

Both archives exclude `.work/` working directories and contain zero `DO_NOT_PUBLISH*` files.

| Archive | Description | Size (bytes) | Archive SHA-256 | Inner `SHA256SUMS` SHA-256 |
|---|---|---|---|---|
| `counted-s2-20261207-02dd77.tar.gz` | Unfinished Stage-2 counted run (interrupted in boot 3 B5 rep 8 when the host shell session exited; boots 1 and 2 collected; 32 files, unsealed) | 15,561,547 | `6e5a51f5a76b0422e7245c9cca9ccd5edf7e7b4e4120a693e94e7c6750297a31` | none (unsealed) |
| `counted-s2-20261207-6e77ac.tar.gz` | Completed Stage-2 counted run (3 boots, 20 reps, 100 extra C1 reps; 69/69 files verified against `SHA256SUMS`) | 24,309,785 | `71e412ae241ed601365d3f9c2f4d0c5a02d0917bc6208fe4d833beff6b35e7e6` | `b755b67df65e16ef1c774a88b5d63951bf7585398ed14335fbcb524c26b4f122` |

Archive and report checksums are listed in `ARCHIVE_SHA256SUMS.txt`.

## Reports (`reports/`)

- `reports/counted-s2-20261207-6e77ac.plan.txt`: Dry-run plan output for `counted-s2-20261207-6e77ac`.
- `reports/counted-s2-20261207-6e77ac.refetch.txt`: Final ledger refetch note (`final_publication/ written; SHA256SUMS rewritten`).
- `reports/counted-s2-20261207-6e77ac.verify.txt`: Offline verification of `counted-s2-20261207-6e77ac` (exit 5, checks 0 to 12 pass with 0 errors, 0 P1 failures, 0 P2 failures, 0 aborted boots, N1 ON, N2 ON, 44 lost repetitions including 14 N1 C1 losses and 0 N2 losses of 360 C1 repetitions, 23 reported deviations).
- `reports/counted-s2-20261207-6e77ac.online.txt`: Online re-check of `counted-s2-20261207-6e77ac` against the two pinned XRPL Testnet servers and RelicTek's live chain (exit 5, 13 items matched with 0 mismatches and 0 could not be checked).
- `reports/counted-s2-20261207-6e77ac.tamper.txt`: Baseline-relative tamper self-test (`--flips 1000`) on `counted-s2-20261207-6e77ac` (exit 0, `ok: true`, baseline exit 5 with 44 items, pass 1 caught 69/69 with 0 missed, pass 2 caught 1,000/1,000 with 0 missed and 69 skipped).
- `reports/counted-s2-20261207-6e77ac_sha256.txt`: File-level SHA-256 inventory (69 files) for `counted-s2-20261207-6e77ac`.
- `reports/counted-s2-20261207-02dd77.plan.txt`: Dry-run plan output for `counted-s2-20261207-02dd77`.
- `reports/counted-s2-20261207-02dd77.restore.txt`: Post-interruption `--restore-subject` check for `counted-s2-20261207-02dd77` (exited 1 because the subject's last revoke-or-restore event was already `SLOQ_SUBJECT_RESTORED` at seq 1842).
- `reports/counted-s2-20261207-02dd77_sha256.txt`: File-level SHA-256 inventory (32 files) for `counted-s2-20261207-02dd77`.

## Verification Commands

Verify archive and report checksums:

```bash
sha256sum -c ARCHIVE_SHA256SUMS.txt
```

Unpack the counted records into a working directory:

```bash
mkdir -p unpacked
tar -xzf counted-s2-20261207-02dd77.tar.gz -C unpacked
tar -xzf counted-s2-20261207-6e77ac.tar.gz -C unpacked
```

Verify the sealed record hash list for `counted-s2-20261207-6e77ac`:

```bash
(cd unpacked/counted-s2-20261207-6e77ac && sha256sum -c SHA256SUMS)
```

Run offline or online verification from a checkout of the Stage-2 verifier:

```bash
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-s2-20261207-6e77ac
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-s2-20261207-6e77ac --online
```
