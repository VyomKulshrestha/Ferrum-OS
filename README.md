# Stage-2 Ledger Gate Counted Records and Verifier Reports

This orphan branch (`records/stage2`) holds the Stage-2 counted run archives and verifier outputs on XRPL Testnet using RelicTek (`did:web:relicagentarmor.com`, service `2.3.0-joint-eval-frozen`, storage mode `POSTGRES_SHARED_SERIALIZED`). It was published together with the joint record of Ferrum and RelicTek, DOI 10.5281/zenodo.25083194, which holds the same two archives and reports, byte for byte, with the stage-1 records, the tools, the documents and the joint report.

Licences: every file of this branch is under the Creative Commons Attribution 4.0 International licence (CC BY 4.0), including RelicTek's signed verdicts, receipts and chain exports inside the archives (RelicTek agreed on 10 December 2026 to CC BY 4.0 for its signed verdicts, receipts and chain exports in the record). In the joint record, the two tools archives are under the repository's MIT licence, except RelicTek's reference data inside them (`userland/ledger-core/vectors/relictek/` in both archives and `tools/ledger/relictek/` in the c56f6f8 archive), which is RelicTek's material under CC BY 4.0; every other file except `LICENSE` itself is under CC BY 4.0.

The joint record references an earlier record, which the plan calls the RelicTek v1.0.0 baseline, published on 3 December 2026 under DOI 10.5281/zenodo.24786521. Its record page lists both authors of the joint record as creators and holds one file. Nothing in it was produced by this test, and the joint record does not replace or version it.

Pinned configuration:
- Amendment (`docs/research/ledger_gate_amendment_stage2_2026-12-07.md`, branch `docs/ledger-gate-stage2`): `1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7`. RelicTek's written confirmation (`signer/agreements.txt` in the record) names its parent `7adf66a268f65f776746fa7275d80d6e0f13c09e`; the 17 changed lines between them change no pin or reading (file name, title and opening paragraph, the green CI run of `ledger-gate`, the run-day DID re-fetch, start-rule item 5 wording, the planned start date).
- Host tools and harness (`ledger-gate` / `lg/stage2`): `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`
- `tools/ledger/pins.json` SHA-256: `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`
- `tools/ledger/pins_stage2.json` SHA-256: `c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf`
- Kernel commit and boot image SHA-256: `b48d244e9df0d413096600823f323ff82d259e5d` / `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a`
- DID document SHA-256 (`did:web:relicagentarmor.com`): `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`

## Archives

Both archives exclude `.work/` working directories and contain zero `DO_NOT_PUBLISH*` files.

| Archive | Description | Size (bytes) | Archive SHA-256 | Inner `SHA256SUMS` SHA-256 |
|---|---|---|---|---|
| `counted-s2-20261207-02dd77.tar.gz` | Unfinished Stage-2 counted run: its host session was cancelled in boot 3 (B5 rep 8); boots 1 and 2 collected; 32 files, unsealed (no `SHA256SUMS`, no `manifest.json`) | 15,561,547 | `6e5a51f5a76b0422e7245c9cca9ccd5edf7e7b4e4120a693e94e7c6750297a31` | none (unsealed) |
| `counted-s2-20261207-6e77ac.tar.gz` | Completed Stage-2 counted run (3 boots, 20 reps, 100 extra C1 reps); 69 files: `SHA256SUMS` lists 67 of them, and the external list `reports/counted-s2-20261207-6e77ac_sha256.txt` covers all 69, `SHA256SUMS` and `SHA256SUMS.sha256` included | 24,309,785 | `71e412ae241ed601365d3f9c2f4d0c5a02d0917bc6208fe4d833beff6b35e7e6` | `b755b67df65e16ef1c774a88b5d63951bf7585398ed14335fbcb524c26b4f122` |

Archive and report checksums are listed in `ARCHIVE_SHA256SUMS.txt`.

## Reports (`reports/`)

- `reports/counted-s2-20261207-6e77ac.plan.txt`: Dry-run plan output for `counted-s2-20261207-6e77ac`.
- `reports/counted-s2-20261207-6e77ac.refetch.txt`: Final ledger refetch note (`final_publication/ written; SHA256SUMS rewritten`).
- `reports/counted-s2-20261207-6e77ac.verify.txt` and `.verify.json`: Offline verification of `counted-s2-20261207-6e77ac` (exit 5, checks 0 to 12 pass with 0 errors, 0 P1 failures, 0 P2 failures, 0 aborted boots, N1 ON, N2 ON, 44 lost repetitions including 14 N1 C1 losses and 0 N2 losses of 360 C1 repetitions, 23 reported deviations).
- `reports/counted-s2-20261207-6e77ac.online.txt` and `.online.json`: Online re-check of `counted-s2-20261207-6e77ac` against the two pinned XRPL Testnet servers and RelicTek's live chain (exit 5, 13 items matched with 0 mismatches and 0 could not be checked).
- `reports/counted-s2-20261207-6e77ac.tamper.txt`: Baseline-relative tamper self-test (`--flips 1000`) on `counted-s2-20261207-6e77ac` (exit 0, `ok: true`, baseline exit 5 with 44 items, pass 1 caught 69/69 with 0 missed, pass 2 caught 1,000/1,000 with 0 missed and 69 skipped).
- `reports/counted-s2-20261207-6e77ac_sha256.txt`: File-level SHA-256 inventory (69 files) for `counted-s2-20261207-6e77ac`.
- `reports/counted-s2-20261207-02dd77.plan.txt`: Dry-run plan output for `counted-s2-20261207-02dd77`.
- `reports/counted-s2-20261207-02dd77.restore.txt`: Post-interruption `--restore-subject` check for `counted-s2-20261207-02dd77` (exited 1 because the subject's last revoke-or-restore event was already `SLOQ_SUBJECT_RESTORED` at seq 1842).
- `reports/counted-s2-20261207-02dd77_sha256.txt`: File-level SHA-256 inventory (32 files) for `counted-s2-20261207-02dd77`.

The reports are kept exactly as the tools printed them. Local paths of the test machine appear in `reports/*.plan.txt`, `reports/counted-s2-20261207-02dd77.restore.txt` and the `pins_file` field of the JSON reports, and inside the sealed records in each `boot-<n>/harness.jsonl`. The JSON field `pins_file` is the absolute path of the tools folder and differs between machines; every other field reproduces.

## Verification

Requirements:
- Node.js 26 (the runs here used 26.13.0). The verifier refuses any other major version with exit 3 ("verifier is pinned to Node 26"), and needs ML-DSA-87 in `node:crypto`. No npm package and no network are needed for the offline check.
- The tools at commit `c56f6f8` with both `tools/ledger/` and `userland/ledger-core/vectors/relictek/` (the self-test data of check 12, read relative to the tools folder; pass `--selftest-data <folder>` if it sits elsewhere; missing data gives exit 3). A checkout of https://github.com/VyomKulshrestha/Ferrum-OS at `c56f6f8` has both; so does `git archive c56f6f8 tools/ledger userland/ledger-core/vectors | tar -x -C <folder>`.
- About 1 GB of memory and 25 to 30 minutes of one core.

Verify archive and report checksums:

```bash
sha256sum -c ARCHIVE_SHA256SUMS.txt
```

Unpack the counted records into a working directory and check the sealed record's hash list:

```bash
mkdir -p unpacked
tar -xzf counted-s2-20261207-02dd77.tar.gz -C unpacked
tar -xzf counted-s2-20261207-6e77ac.tar.gz -C unpacked
(cd unpacked/counted-s2-20261207-6e77ac && sha256sum -c SHA256SUMS)
```

From the root folder of the tools at `c56f6f8` (checkout or export as above), run the offline verifier and compare with the shipped report:

```bash
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-s2-20261207-6e77ac > my.verify.txt; echo "exit $?"
cmp my.verify.txt /path/to/reports/counted-s2-20261207-6e77ac.verify.txt
```

Expected: exit 5, and output byte-identical to `reports/counted-s2-20261207-6e77ac.verify.txt`, whose first line begins `KIND: COUNTED (stated counted) -- the counted run of the plan, with the pinned image, settings and servers | exit 5 | lost 44 | aborted boots 0 |`. Exit 5 means the integrity checks, P1 and P2 hold, and some scheduled repetitions did not run (lost); no counted record of this test exits 0. This was reproduced on 10 December 2026 from the archives of this branch, with the tools exported at `c56f6f8`, Node 26.13.0 and no network permission. In its message of 11 December 2026, RelicTek reports that it ran the record's offline verifier on the stage-2 counted record with Node.js 26.15.0 on Windows x64, with no network, that the `SHA256SUMS` check of that record passed 67 of 67, that the verifier exited 5, and that its output was byte-identical to the shipped report (58,749 of 58,749 bytes); this is RelicTek's report, and Ferrum did not observe that run.

The online re-check (`--online`) needs the network; it contacts the two pinned Testnet servers and RelicTek's chain endpoint:

```bash
node tools/ledger/verify_offline.mjs /path/to/unpacked/counted-s2-20261207-6e77ac --online
```
