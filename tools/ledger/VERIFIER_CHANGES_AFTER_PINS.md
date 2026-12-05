# Verifier changes after the pins commit

The counted run uses the harness, relay, stand-in, launcher, schedule and pins of commit
`432165021b6df2cface2a3b819646aa021476158` (`tools/ledger/pins.json` SHA-256
`5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`). Afterwards only verifier code and tests
change, and every change only makes the verifier refuse more. One line per change:

| Commit | What was wrong | What the verifier now refuses |
|---|---|---|
| 7298499 | A repetition counted as run when any of its sub-runs ran, so a B5 repetition with only its probe process, or with its main process removed, passed (review 3, R3-B2); B5's per-repetition processes were checked only when the main process had run | A plan repetition without its main step (sub 0; C10 and C11 a numbered sub-attempt) is lost; C11 without sub `o` (other subjects) is lost; every B5 process of `b5Plan` is required in every scheduled repetition; repetitions 2 to N are lost if the `[LEDGER-PROBE]` line names no stored secret |
| 7298499 | A counted record's B9 hold was judged from the manifest field only (review 3, R3-M1) | A counted boot whose `b9_hold_start` asks other than 600,000 ms, or whose `b9_hold_end` comes less than 600,000 ms after it, fails check 0 |
| 7298499 | The report did not say whether the online re-check ran, and a server with pruned history would have been reported as a record mismatch (review 3, R3-M2) | The report's second line says `ONLINE: not run` or the online result; `--online` asks each server for history from the run's first validated ledger (`manifest.run_accounts`), and a server that cannot cover it is "could not check" (exit 3), not a mismatch; a record without that first ledger is "could not check" |
| 7298499 | Not stated (review 3, R3-m2; review 2, N-M3 remainder) | Nothing new is refused; the report's "covered by the hash list only" list now states that a form's own parameters (C12's LastLedgerSequence 2^32 - 1, S7's 4,180-byte presentation) are not recomputed, and that the kernel's fault line carries no access type or error code |
