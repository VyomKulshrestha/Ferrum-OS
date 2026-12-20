# Order gate: pre-registration amendment (2026-12-20)

Date: 2026-12-20 (IST), registered before Counted Run `c261220d` Boot 1.
Author: Vyom Kulshrestha, Independent Researcher, India.
Base amendment: `docs/research/order_gate_amendment_2026-12-19.md` at commit `b8305b9cc540f799f5bb7017f2602efe66c5dda5` on branch `docs/order-gate-plan`.
Branch and repository: `order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.
Public witness hash journal branch: `run-journal/order-gate` on `https://github.com/VyomKulshrestha/Ferrum-OS.git`.

This amendment updates only the host pre-flight handling of `PendingFileRenameOperations` (from a hard refusal on `counted` runs to a logged warning in every run kind) and re-pins the cycle-free three-commit chain on `order-gate`. No kernel code, userland program, study image, cryptographic key, caution model, schedule, or pass criterion is changed.

## 1. Reason for the amendment

Two background third-party updaters created `PendingFileRenameOperations` cleanup entries under `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager` without scheduling an OS restart:

- `2026-12-20 01:17 IST`: `*1\??\C:\Windows\System32\gamingservicesproxy_19.dll.0` (Microsoft Gaming Services)
- `2026-12-20 09:25 IST` (mid-Boot-1 of `c261220c`): `*1\??\C:\Program Files (x86)\Microsoft\EdgeUpdate\1.3.327.25` (Microsoft EdgeUpdate)

In both cases, Windows Update remained paused until `2027-01-23T00:35:58.000Z`, and all seven OS, Windows Update, and Component Based Servicing restart markers (`wu_reboot_required`, `cbs_reboot_pending`, `cbs_reboot_in_progress`, `cbs_packages_pending`, `wu_services_pending`, `update_exe_volatile`, and `computer_rename`) stayed clear. Treating `PendingFileRenameOperations` as a hard refusal on counted runs aborted `c261220c` between Boot 1 and Boot 2 even though no OS restart was pending.

All seven OS, Windows Update, and CBS restart markers and `PauseUpdatesExpiryTime` remain hard refusals on counted runs. Only `PendingFileRenameOperations` is changed to a logged warning.

## 2. Prior aborted counted attempts (preserved as evidence)

All four prior counted attempts remain completely untouched on disk as evidence (with witness hash snapshots pushed to `run-journal/order-gate` where collected):

| Run ID | Outcome | Cause |
|---|---|---|
| `counted-20261220a` | Aborted before Boot 1 | Binance Spot Testnet enforces a 20-character limit on API key descriptions (`og-boot-counted-20261220a-1` exceeded 20 characters). |
| `c261220a` | Boot 1 completed; Boot 2 aborted before QEMU launch | Host free memory dropped to `1,866 MB`, below the `2,000 MB` QEMU refusal threshold. |
| `c261220b` | Aborted during Boot 1 | Stopped cleanly at owner request while WSL was in use. |
| `c261220c` | Boot 1 completed; Boot 2 aborted before launch | Microsoft EdgeUpdate wrote `*1\??\C:\Program Files (x86)\Microsoft\EdgeUpdate\1.3.327.25` into `PendingFileRenameOperations` during Boot 1. |

## 3. Run ID naming convention

Counted runs use an 8-character run ID (for example `c261220d`), yielding per-boot Binance Spot Testnet key descriptions `og-boot-c261220d-1` through `og-boot-c261220d-3` (`18` characters, within the `20`-character API key description limit).

## 4. Exact code change on `order-gate`

- `tools/order/preflight.mjs` (line 99 in `restartVerdict`, plus comment at lines 45 to 49):
  - Before: `if (r.pfro) (counted ? refuse : warn).push("PendingFileRenameOperations");`
  - After: `if (r.pfro) warn.push("PendingFileRenameOperations");`
  - Comment updated to document that `PendingFileRenameOperations` is logged as a warning in every run kind because background updaters (`GamingServices`, `Microsoft\EdgeUpdate`) drop `*1\??\...` cleanup entries mid-run without scheduling an OS restart, while all seven OS/WU/CBS restart markers and `PauseUpdatesExpiryTime` remain hard refusals.
- `tools/order/test/harness_unit.test.mjs` (lines 312 to 318):
  - Updated the `counted` plus `pfro: true` assertion from `ok: false` / `not allowed: PendingFileRenameOperations` to `ok: true` / `warning: PendingFileRenameOperations`, with matching comment.

## 5. New cycle-free pinning chain on `order-gate`

| Step | Role | Full commit SHA |
|---|---|---|
| `C1''` | `tools_commit` (PFRO warning change in `preflight.mjs` and `harness_unit.test.mjs`) | `33df157d746fc16cee79d2909f3fc9145dffcea4` |
| `C2''` | `tools/order/pins.json` commit (updates only `tools_commit` to `C1''`) | `57300f8e253b87a4cf34ed79079ea74f9242baac` |
| `C3''` | One-line `PINNED_PINS_SHA256` commit in `tools/order/verify_offline.mjs` | `4a2337a46f3a11cf002302b3741facce337cac40` |

Chain checks:

- `git diff --name-only C1'' C3'' -- tools/order` prints strictly `tools/order/pins.json` and `tools/order/verify_offline.mjs`.
- `git diff -U0 C1'' C3'' -- tools/order/verify_offline.mjs` changes strictly line 43 (`PINNED_PINS_SHA256`).
- `git diff -U0 C1'' C3'' -- tools/order/pins.json` changes strictly line 2 (`tools_commit`).
- `git status --porcelain` is empty.

## 6. Updated and unchanged SHA-256 digests

Updated digests:

| Artifact | SHA-256 |
|---|---|
| `tools/order/pins.json` (`PINS_SHA256` / `PINNED_PINS_SHA256`) | `b892e1d342756919df4d5128eac0c85b90fcd0469ad6641665e2a35dfbfc91fb` |
| `tools/order/verify_offline.mjs` | `c246c3a35f5063c510f9a6342a639598a4d3b8182da25b0dc818a16688869fc5` |

Unchanged from `docs/research/order_gate_amendment_2026-12-19.md` (no Rust rebuild performed):

- `kernel_build`: `b97e06388c9904b9213525e349646d3227fb2f4c`
- `bootimage-ferrumos.bin` (`image_sha256`): `1c2aceefb0b0e09b8355b1f68f1214967a391fddfa515c08698ed26533ebb0a2`
- `order-agent` ELF (`agent_sha256`): `41154905cbf58b26e6d52330f858f8585ccab8ad8fadb751d56d759b87c402aa`
- `order-caution` ELF (`caution_sha256`): `c13d56b6e17c6bc444e088e51d329e288c6540830098fa03cbf9ce7aaefab102`
- Caution model (`userland/order-caution/params.json`, klines fit, thresholds `t1 = 108`, `t2 = 176`, `t3 = 306`)
- Boot 4 subject model (`claude-sonnet-5-5`, pinned prices, `$15` USD cap, `tools/order/news_fixture.json`)
- Schedule (`388` reps per boot, `3` primary counted boots, `recvWindow` `5,000 ms`, `k15_k19_target = "mock"`, tick-rate band `0.4` to `1.1`)
- Pass criteria, error/timeout rules, beacon/BLS pins, and public keys (`witness_pub_hex`, `arm_a_pub_hex`)

## 7. Verification on `C3''` (`4a2337a46f3a11cf002302b3741facce337cac40`)

- `node tools/order/test/run_vectors.mjs`: `259` agree, `0` disagree (exit `0`).
- `node --test tools/order/test/`: `226/227` pass, `0` fail, `1` skipped (probe key) (exit `0`).
- `node tools/order/verify_offline.mjs C:/Users/marcu/Videos/og-runs-harness/dev2`: exit `0`, zero findings.
- `bootimage-ferrumos.bin` SHA-256 verified unchanged (`1c2aceefb0b0e09b8355b1f68f1214967a391fddfa515c08698ed26533ebb0a2`).
- GitHub Actions CI run `50586852281` on `order-gate` (`https://github.com/VyomKulshrestha/Ferrum-OS/actions/runs/50586852281`): `completed`, `success` (all 20 steps green).
