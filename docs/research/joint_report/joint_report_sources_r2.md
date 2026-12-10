# Joint report DRAFT 2: sources of the new statements

Working file for `joint_report_r2.tex` (DRAFT 2 of 11 December 2026). Every number and statement carried over
from draft 1 keeps its source in `joint_report_sources.md`, which is left as it was for draft 1. This file maps
only the statements that are new in DRAFT 2 (listed one by one in `changes_draft1_to_draft2.md`).

RR below is RelicTek's reply of 10 December 2026, 18:31:44Z, as recorded verbatim in Ferrum's hand-off notes (the
quoted copy of Ferrum's own note left out).

| Statement | Source |
|---|---|
| Freeze held 13:14Z on 7 December to after 01:01:42Z on 8 December; no code, key, env var or database change; restart at 18:29Z unknown to RelicTek until Ferrum's message of 8 December | RR answer 1. RelicTek's statement only; the record does not measure it and does not contain it |
| Handler and proxy issue no 3xx; only host-level http to https and www to apex redirects, for the wrong scheme or host | RR answer 2 |
| Verdict URL `https://relicagentarmor.com/api/v1/sir/verdict` and chain URL on the same scheme and host, counted record | `counted-s2-20261207-6e77ac/manifest.json`, `signer.url` and `signer.chain_url`; the per-request lines of `relay.jsonl` carry no RelicTek URL (only the Testnet URLs); `harness.jsonl` has 4 chain export lines with the same chain URL. No `www.` and no `http://` occurrence of the host anywhere in the record |
| Same two URLs in the first development boot | `dev-s2-20261206-55fa56/manifest.json`, `signer.url` and `signer.chain_url` |
| Both sides agreed to retire the harness key (not stated as retired) | RR answer 2 |
| CC BY 4.0 for RelicTek's verdicts, receipts and chain exports, Background IP untouched | RR answer 3 |
| `signer/agreements.txt` to be published as sealed; stray bracket in that line | RR answer 4 (the line opens with `[ "`) |
| Relation "References" | RR answer 5 |
| One combined record with both stages, both creators | RR answer 6 |
| Hosting wording: no change | RR answer 7 |
| Name, affiliation, ORCID confirmed exact | RR answer 8 |
| Development records left out of the file set | RR answer 9 |
| SHA-256 of each development record's `SHA256SUMS` (55fa56 `cc5b9868...098d`, 45c953 `3907ac86...7d59`, 1e24ec `3aff9821...89d7`, c0425c `90ede236...7b36`, 3c60f7 `413e846a...18ee`) | `sha256sum` of `SHA256SUMS` in each record folder on the test machine (worktrees `lg-s2run`, `lg-s2run2`, `lg-s2run3`), matching the `SHA256SUMS` line of the external hash lists `s2dev-<run id>_sha256.txt` in Ferrum's hand-off notes |
| Reference [1]: title "RelicTek–FerrumOS Co-Author Cyber-Physical Governance Baseline" (with an en dash), creators Borders, Yohonis R., Sr. (RelicTek Industries LLC, ORCID 0009-0001-7063-9083) and Kulshrestha, Vyom (FerrumOS), Dataset, published 3 December 2026, DOI 10.5281/zenodo.24786521 | RR answer 10. This citation is as RelicTek gave it on 10 December; we could not fetch the Zenodo page (no network requests in this work), so it is not checked against the page |
| Title preference: candidate 1 | RR, "Title preference" |
| Role wording and local path notes fine as documented in the README; `records/stage2` pushed after both give final approval after RelicTek runs the verifier | RR, closing paragraph |
| RelicTek has not yet run the verifier and has asked for the files | RR, second paragraph and closing paragraph |
