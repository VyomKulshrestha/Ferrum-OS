# Optional groups of files: what the authors decided

When the file set was first assembled, on 10 December 2026, some groups of files were optional. Both authors decided each one by 11 December 2026. Every file of this record is listed in `README.md` and `MANIFEST_SHA256.txt`.

- Stage 1. In this record: one record holds both stages, with both authors as creators. Stage 1 is Ferrum's own work under the plan.
- E-mail addresses in the sealed `signer/agreements.txt` of the stage-2 counted record. Published as sealed: both authors consented in writing to their addresses being public in the file (RelicTek on 10 December 2026, Vyom Kulshrestha on 11 December 2026). The record's `SHA256SUMS`, whose hash is in the public stage-2 run journal and in every stage-2 report, is unchanged.
- The five stage-2 development records. Not in this record. The joint report (Section 9) gives the SHA-256 of each record's `SHA256SUMS`; its Table 6 cannot be checked from this record's files.
- The boot image `bootimage-ferrumos.bin`. Not in this record; its SHA-256 is pinned in `README.md` and in the joint report.
- Outputs of the after-run stage-1 verifier (`counted-b.after-online.*`, `counted-c.after.*`, `counted-c.after-online.*`, `counted-b.tamper.txt`, `counted-c.tamper.txt`). In this record, as reports a reader can read but not rerun from it; the verifier that made them (branch `lg/verifier-after-run1`, 1dd2840, self-tests at 68b3f03) is in the repository, not here.
- Working role names in dated documents. Left as dated; `README.md` states that they name no separate party.
- Licence file. `LICENSE`, a byte-for-byte copy of the repository's MIT licence, is in this record. It covers the two tools archives, except RelicTek's reference data inside them (`userland/ledger-core/vectors/relictek/` in both, `tools/ledger/relictek/` in the c56f6f8 archive), which is under CC BY 4.0; every other file except `LICENSE` itself is under CC BY 4.0.
