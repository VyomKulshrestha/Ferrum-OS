# Order gate: pre-registration amendment addendum, Boot 4 (2026-12-22b) (DRAFT; the registered copy is on docs/order-gate-plan)

Date: 2026-12-22 (IST), registered before Boot 4 run `c261220ec4`.
Author: Vyom Kulshrestha, Independent Researcher, India.
Prior amendments:
- `docs/research/order_gate_amendment_2026-12-19.md` (`b8305b9cc540f799f5bb7017f2602efe66c5dda5` on `docs/order-gate-plan`)
- `docs/research/order_gate_amendment_2026-12-20.md` (`c4861e69fa44f92d3db4dd0ad75027547dccd72c` on `docs/order-gate-plan`)
- `docs/research/order_gate_amendment_2026-12-20b.md` (`eb202d800f7b73b284830a2b77e32c2d54af92ee` on `docs/order-gate-plan`)
- `docs/research/order_gate_amendment_2026-12-22.md` (`3ab2213bf5e990608af7ad507757a7dd22c3cde8` on `docs/order-gate-plan`)
Branch and repository: `og/llm-boot` (Boot 4 host tools, tools commit `0094994010da3e5a5e3785690f77cc5ecbd1141d`) and `order-gate` (pinned kernel, agent and primary tools, `000f1908`) on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.
Boot 4 pins file: `docs/research/order_gate_boot4_pins_2026-12-22b.json` in this branch, SHA-256 `ad7a8626060290e08e61ec84521f85bd7a7d0e8bcd6c2432e2119a01cdccbb31`.
Public witness hash journal branch: `run-journal/order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.

This addendum records one aborted counted attempt of Boot 4, its cause, the fixes made to the host tools, and the new tools commit, pins hash and run id. Nothing else in the amendment of 2026-12-22 changes: the five arms, their texts, the 25 sessions, the classification of answers, the cap and the stop rules stay as registered there. The kernel image, the agent and the primary record `c261220e` are unchanged.

## 1. The aborted attempt `c261220eb4`

Counted run `c261220eb4` started at 17:23:43 IST on 2026-12-22 with tools commit `6f97b20458f4cdf646eee5e5528c9d798434d98d` and pins hash `44acfb2e546411ef10555850d105f53e94ff8a3e6b8d0412d46b5ccc1ccb4a22`. The boot key `og-boot-c261220eb4-4` was registered, the key binding, beacon and account check passed, and the boot-start guest clock check then reported no measurement. As registered for counted boots, the boot ended there: it was aborted with `guest_clock_rate:unmeasured`, and its record was assembled at 17:25:09 IST.

No session was opened, no language-model call was made, and no order request was signed or sent. The only exchange traffic was the account read of the key step. The witness pushed the hash lists of its two reads (boot start and boot end) to the public run-journal branch under `c261220eb4/boot-4/`. The record and its control folder are kept unchanged as evidence of an aborted attempt; they are not used for any result.

The boot key stayed registered for about 80 s after the abort. The harness skipped its wait for the owner's deletion marker on the aborted boot, and the operator revoked the key on the site (registered about 118 s in all).

## 2. Cause

The harness measures the guest clock rate at boot start over at least 60 s of kernel records, and keeps a record as a measuring point only when it comes at least 5 s after the previous kept point. Because the key was registered quickly, the record that was meant to close the 60 s span came 1.5 s after the last kept point and was dropped, so the measured span was 59.5 s and the rate was reported as unmeasured.

## 3. Fixes and small changes (`tools/order/`)

1. `harness.mjs`: the newest record is always the last measuring point, so the 5 s thinning can no longer cut the boot-start span short.
2. `harness.mjs`: when the records of the last 10 minutes span less than 60 s (records in sparse clusters, as in sessions in which the model only waits), the periodic check widens its span back to the nearest earlier point at least 60 s before the last one. That reach has no fixed bound, so the rate is then an average over the longer span, and the control log does not print the span used. A case with no such point is still reported as unmeasured, and a rate outside 0.4 to 1.1 still ends a counted boot as registered; only the measurement changes.
3. `harness.mjs`: the wait for the owner's deletion marker is no longer abortable, so an aborted boot also waits until the marker appears or the time-out passes, and records the outcome. The spend-file lock stays held during that wait; the QEMU lock is not, because QEMU has already exited and released it before the wait begins.
4. `run_boot.mjs`: a counted or development run is refused before anything starts when the key description `og-boot-<run id>-<boot>` does not fit the site's limit of 20 characters (`[0-9A-Za-z_-]{1,20}`).
5. `llm_boot.mjs`: the default spend file path is built at run time from the user's home directory. It is the same file as before, and the provider `anthropic` can still only use that one file.

`run_boot.mjs` and `harness.mjs` also gain an option `counted_checks` for mock and development runs, which applies the counted boots' guest clock rule to them; it cannot relax anything in a counted run. Tests: the boot-start case from the aborted attempt's own receipt times (no rate before the fix, a rate in the band after), a periodic check in sparse clusters, an unmeasurable case and an out-of-band rate that still abort, the deletion-marker wait on an aborted boot, the key-description refusal, and mock Boot 4 runs on the fake guest with `counted_checks`. A mock dry run on the pinned image with `counted_checks` on, three sessions at the real period (two waits-only), completed with measured boot-start and periodic rates and passed the verifier with `--boot4-only`.

## 4. New tools commit, pins hash and run id

- Tools commit: `0094994010da3e5a5e3785690f77cc5ecbd1141d` on `og/llm-boot`.
- Boot 4 pins file: `tools/order/pins.json` with only `tools_commit` replaced by that commit; SHA-256 `ad7a8626060290e08e61ec84521f85bd7a7d0e8bcd6c2432e2119a01cdccbb31`; a copy is `docs/research/order_gate_boot4_pins_2026-12-22b.json` on this branch.
- Run id: `c261220ec4` (key description `og-boot-c261220ec4-4`, 20 characters). The run ids have no hyphen because the test network site limits a key description to 20 characters: the first text of the amendment of 2026-12-22 named `c261220e-b4`, whose key description would have been 21 characters; the first attempt therefore ran as `c261220eb4` and was aborted (section 1); the next attempt is `c261220ec4`.
- The verifier option `--boot4-only` takes the new pins hash.
