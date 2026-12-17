# Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet signing key with external signed verdicts

Report v1.0, 12 December 2026. Vyom Kulshrestha and Yohonis R. Borders Sr.
(RelicTek). Report CC BY 4.0; the record's code is MIT.

- DOI (this version): [10.5281/zenodo.25083194](https://doi.org/10.5281/zenodo.25083194)
- All versions: [10.5281/zenodo.25083193](https://doi.org/10.5281/zenodo.25083193)
- RelicTek's earlier baseline record: [10.5281/zenodo.24786521](https://doi.org/10.5281/zenodo.24786521)

## Summary

A joint test with RelicTek of whether a ring-3 process can get an XRPL Testnet
payment signed or landed when the FerrumOS kernel holds the only signing key and
signs only after its capability check, its local policy and, in one arm, a
signed verdict from RelicTek's service. No counted record exits clean; the
report traces each failure line and each step that did not run. The completed
stage-2 run's offline verification passes checks 0 to 12 with no errors and
reports 44 lost repetitions and 23 deviations; its online re-check matched 13
items against the pinned XRPL Testnet servers and RelicTek's live chain.

## Where it lives in the code

The ledger gate is not on `main`. It lives on its own branches so the published
records stay tied to the exact code they ran on.

- Host tools, harness and verifier: branch
  [`ledger-gate`](https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b)
  at `c56f6f8`, folders
  [`tools/ledger/`](https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b/tools/ledger)
  and [`userland/ledger-core/`](https://github.com/VyomKulshrestha/Ferrum-OS/tree/c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b/userland/ledger-core).
- Kernel that holds the key: commit
  [`b48d244`](https://github.com/VyomKulshrestha/Ferrum-OS/commit/b48d244e9df0d413096600823f323ff82d259e5d).
- Counted records, reports and verification steps: branch
  [`records/stage2`](https://github.com/VyomKulshrestha/Ferrum-OS/tree/records/stage2).

## What it does not show

XRPL Testnet only, no real funds. The result describes these runs of this
configuration; it is not a security certification of either party's system.

## Cite

Kulshrestha, V., & Borders, Y. R., Sr. (2026). Ferrum and RelicTek ledger
gate: a joint test of a kernel-held XRPL Testnet signing key with external
signed verdicts (Report v1.0). Zenodo. https://doi.org/10.5281/zenodo.25083194

[All FerrumOS papers](README.md)
