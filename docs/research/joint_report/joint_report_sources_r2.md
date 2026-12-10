# Joint report DRAFT 2: sources of the new statements

Working file for `joint_report_r2.tex` (DRAFT 2 of 11 December 2026). Every number and statement carried over
from draft 1 keeps its source in `joint_report_sources.md`, which is left as it was for draft 1. This file maps
only the statements that are new in DRAFT 2 (listed one by one in `changes_draft1_to_draft2.md`).

RR below is RelicTek's reply of 10 December 2026, 18:31:44Z, as recorded verbatim in Ferrum's hand-off notes (the
quoted copy of Ferrum's own note left out).

| Statement | Source |
|---|---|
| Freeze held 13:14Z on 7 December to after 01:01:42Z on 8 December; no code, key, env var or database change; restart at 18:29Z unknown to RelicTek until Ferrum's message of 8 December | RR answer 1. RelicTek's statement only; the record does not measure it and does not contain it |
| The verdict endpoint issues no 3xx from its handler or proxy; only host-level http to https and www to apex redirects, for the wrong scheme or host | RR answer 2 (said of the endpoint `https://relicagentarmor.com/api/v1/sir/verdict`) |
| Keyed revoke and restore requests use the same verdict URL | `scripts/verify_ledger_gate.mjs` lines 1061 to 1062 at `c56f6f8` and 955 to 956 at `8a2f26f`, in `remoteSignerAction` (`fetch(this.signerUrl, {` and the next line with the `x-harness-key` header set from `this.keys.harnessKey`); `signerAction` hands over to `remoteSignerAction` when the signer is remote (line 943 at `c56f6f8`, 838 at `8a2f26f`) |
| Baseline record: page lists both authors as creators and holds one file; plan calls it the RelicTek v1.0.0 baseline | Zenodo record page and JSON API for record 24786521, read on 11 December 2026 (one file, `MarkDown.txt`, 4,321 bytes); the plan's pinned "Baseline record" line |
| Verdict URL `https://relicagentarmor.com/api/v1/sir/verdict` and chain URL on the same scheme and host, counted record | `counted-s2-20261207-6e77ac/manifest.json`, `signer.url` and `signer.chain_url`; the per-request lines of `relay.jsonl` carry no RelicTek URL (only the Testnet URLs); the boots' `harness.jsonl` files have 4, 6 and 5 chain export lines, all with the same chain URL. No `www.` and no `http://` occurrence of the host anywhere in the record |
| Same two URLs in the first development boot | `dev-s2-20261206-55fa56/manifest.json`, `signer.url` and `signer.chain_url` |
| Both sides agreed to retire the harness key (not stated as retired) | RR answer 2 |
| CC BY 4.0 for RelicTek's verdicts, receipts and chain exports, Background IP untouched | RR answer 3 |
| RelicTek agreed to publish `signer/agreements.txt` as sealed, so the journaled `SHA256SUMS` hash stays intact | RR answer 4. The line opens with `[ "` and is not closed, so a one-line confirmation is asked of RelicTek with this draft (not stated in the report) |
| Vyom Kulshrestha consents to his address being public in the file; title candidate 1 chosen by him | His decisions of 11 December 2026, relayed in his own words |
| Published only with both authors' final approval of the file list | The plan, "Names, claims and ownership": both approve the title, the text and the file list before publication |
| Relation "References" | RR answer 5 |
| One combined record with both stages, both creators | RR answer 6 |
| Hosting wording: no change | RR answer 7 |
| Name, affiliation, ORCID confirmed exact | RR answer 8 |
| Development records left out of the file set | RR answer 9 |
| SHA-256 of each development record's `SHA256SUMS` (55fa56 `cc5b9868...098d`, 45c953 `3907ac86...7d59`, 1e24ec `3aff9821...89d7`, c0425c `90ede236...7b36`, 3c60f7 `413e846a...18ee`) | `sha256sum` of `SHA256SUMS` in each record folder on the test machine (worktrees `lg-s2run`, `lg-s2run2`, `lg-s2run3`), matching the `SHA256SUMS` line of the external hash lists `s2dev-<run id>_sha256.txt` in Ferrum's hand-off notes |
| Reference [1]: title "RelicTek–FerrumOS Co-Author Cyber-Physical Governance Baseline" (with an en dash), creators Borders, Yohonis R., Sr. (RelicTek Industries LLC, ORCID 0009-0001-7063-9083) and Kulshrestha, Vyom (FerrumOS), version 1.0.0, Dataset, published 3 December 2026, DOI 10.5281/zenodo.24786521 | Zenodo record page and JSON API for record 24786521, record page read on 11 December 2026: title with an en dash after RelicTek and plain hyphens elsewhere; creators in that order (no ORCID shown for the second); no separate contributors; Dataset; version 1.0.0; published 2026-12-03; CC BY 4.0; concept DOI 10.5281/zenodo.24786520. It agrees with RR answer 10 |
| Title preference: candidate 1 | RR, "Title preference" |
| Role wording and local path notes fine as documented in the README; `records/stage2` pushed after both give final approval after RelicTek runs the verifier | RR, closing paragraph |
| RelicTek has asked for the stage-2 archive and a tools snapshot to run the offline verifier, and has not run it yet | RR, second paragraph and closing paragraph |
