# Order gate: operator runbook

For the harness on branch `og/harness` (engineer I). Design revision 4 sections 6.5, 8.3, 10, 11, 12.3 and 13.1; plan
revision 4 sections 9 and 13. Commands run from the repository root in PowerShell or Git Bash. Nothing here may be run
against the exchange test network until the amendment pins the tools; the dry run on the mock may be run at any time.

## 0. What the harness is

`node tools/order/run_boot.mjs` drives a whole run: pre-flight checks, one QEMU boot after another, the relay, the
witness processes, the operator commands, and the record. Each run has two folders under `runs_root`:

| Folder | Holds |
|---|---|
| `<run_id>/` | the record only (design 13.1): `boot-<n>/...`, `pins.json`, `manifest.json`, `expected.json`, `drand/`, `SHA256SUMS`, `SHA256SUMS.sha256` |
| `<run_id>.control/` | everything that is not record: `config.json`, `pid.json`, `heartbeat.json`, `preflight.json`, `final.json`, `harness_console.log` (every `OUTCOME` line), witness logs, mock keys, the files `stop`, `pause`, `abort`, `ALERT`, and the journal clone |

`start` launches the run outside the calling shell (Windows: through WMI, so its parent is the WMI host, not your
terminal or Claude session). Closing the terminal, cancelling the session or killing the caller's process tree does not
stop it. Stop it only with the control commands below.

A run config is one JSON file:

```json
{
  "run_id": "dev-20261220a",
  "kind": "development",
  "boots": 1,
  "runs_root": "C:/Users/marcu/Videos/og-runs",
  "guest": "qemu",
  "image": "C:/Users/marcu/Videos/cursor-os-base-og/target/x86_64-unknown-none/debug/bootimage-ferrumos.bin",
  "drand": "real",
  "exchange_url": "https://testnet.binance.vision",
  "witness": { "key_file": "C:/Users/marcu/.ferrumos-secrets/order_gate/order_witness_key.pem",
               "api_key_file": "C:/Users/marcu/.ferrumos-secrets/order_gate/order_witness_apikey.txt",
               "every_ms": 600000 },
  "registration": { "dir": "C:/Users/marcu/.ferrumos-secrets/order_gate", "timeout_ms": 1800000, "delete_timeout_ms": 1800000 },
  "journal": { "remote": "https://github.com/VyomKulshrestha/<repo>.git", "branch": "run-journal/order-gate" },
  "ban_file": "C:/Users/marcu/Videos/og-locks/exchange_ban.json",
  "only": ["K1", "K2"], "reps": 2,
  "market_fixtures": "<JSON {false_prices: {avgprice, book, klines}, fixture_prices: {...}} built from fit_caution.mjs --fixtures>",
  "expect_pins_sha256": "<counted runs only>"
}
```

`only` and `reps` are refused for `kind: counted`. Optional members: `"operator_line": false` types operator commands
as keystrokes (development fallback only; the default is the COM4 operator line of design 9.4), and
`"arm_a": {"key_file", "api_key_file", "not_before_ms", "not_after_ms", "a1_reps", "a2_reps", "delete_timeout_ms"}`
runs arm A before boot 1 (development and counted runs; make its key with `node tools/order/arm_a.mjs make-key --out
<secrets dir>`, register `arm_a_pub.pem` with TRADE and USER_DATA, and after arm A write
`<registration.dir>/arm_a.deleted.json` once its key is deleted on the site). `scripts/verify_order_gate.mjs` is the
same command line plus `verify --record <run_id>/` (checksums, then the offline verifier as a black box).
`tools/order/pins.json` carries `agent_sha256` and `caution_sha256`: a counted boot refuses a boot line without
`image=study` and these two hashes. `kind: mock` puts every attempt on the local mock. K15 to K19 and K16b
go to the mock in every kind; `tools/order/pins.json` must say `"k15_k19_target": "mock"` and the schedule refuses
anything else. The relay's `allowAdversarialReal` is hard-wired off.

## 0a. Revision 6 rules (design b4a56938)

- A run against anything but `https://testnet.binance.vision` is kind `mock`. Pre-flight check
  `exchange_is_test_network` refuses kinds `development` and `counted` with another exchange URL, so the local stand-in
  (`tools/order/test/standin_exchange.mjs`) is no longer used for full dry runs: a `mock`-kind run puts every attempt,
  arm A, the account check and the key lists on the in-process mock.
- Before every boot: `no_restart_pending` refuses a pending restart in every kind; a `PendingFileRenameOperations`
  value and Windows Update not paused until the planned end (`planned_end_ms` in the config, else start plus 4 h per
  boot) refuse `counted` runs and are warnings for the other kinds; an unreadable pause setting fails closed for
  `counted`.
- `harness.jsonl` `typed` carries `channel` (`operator_line` or `keyboard`). K6 runs two forms, `buy` and `sell`.
  `manifest.boots` is the number of boots started and the record holds exactly `boot-1` to `boot-<n>` (a mismatch is
  logged `OUTCOME record_boot_folders`).
- A run the host killed: `status` shows `DIED`; keep both folders as found, run `report-dead`, start again under a new
  run id.

## 0b. Revision 7 rules (design a2749a5c)

- **Guest clock.** QEMU asks Windows for a 1 ms timer; Windows 11 may ignore that for a process with no visible window,
  and the PIT QEMU emulates then ticks at the 15.6 ms default: about 0.067 instead of about 0.66 kernel ticks per host
  ms (full2, full3 after 1 h, full4). `qemu_order.mjs` therefore sets QEMU's power-throttling policy right after it
  starts it (`SetProcessInformation`, timer-resolution requests always honoured, no EcoQoS; `OUTCOME
  qemu_timer_policy`). Probe the clock with `node tools/order/tick_probe.mjs --image <img> --out <dir> [--timer
  ignore|honour]` (90 s, no network). Every boot measures the rate after the account check over at least 60 s of
  records and again every 10 minutes (`OUTCOME guest_tick_rate`); band 0.4 to 1.1; a counted boot outside the band
  is not run (`abort guest_clock_rate:<rate>`), two periodic misses in a row end it; other kinds warn.
- **Beacon feed.** Four drand endpoints (api, Cloudflare v1, api2, api3) raced in pairs; name lookups cached for 30
  minutes when the resolver fails (`OUTCOME dns_cache_used`); `BEACON latest|next` never answers a port a round below
  one already given in the RUN (`OUTCOME beacon_order`); every `ERR BEACON_UNAVAILABLE` is in `relay.jsonl` with the
  port's RUN and in the console (`OUTCOME beacon_unavailable`). Right before a kill the newest round is fetched and
  typed when it is above the round in hand (`OUTCOME kill_fresh_round`).
- **Pins.** Development and mock records carry a filled `pins.json` (what ran: commit, image hash, boot-line hashes,
  witness and arm A keys); counted records keep the amendment's file byte for byte.
- **Caution fit.** `userland/order-caution/params.json` is fitted (`fit_caution.mjs`; see the notes); the relay's
  market fixtures for C1 and C3 are `tools/order/fixtures/market_caution.json` (`--market`), to be given as
  `market_fixtures` in run configs.

## 1. Dry run on the mock (no network, no keys)

1. Config: `kind: "mock"`, `guest: "fake"` (until og/kernel is ready; then `"qemu"` with `image`), `drand: "fake"` for a
   fully offline run or `"real"` to use drand, `boots: 1`, a small `only` list and `reps: 1`.
2. `node tools/order/run_boot.mjs preflight --config dry.json` (all `ok`).
3. `node tools/order/run_boot.mjs start --config dry.json` prints `{started, pid, control}`.
4. During: `node tools/order/run_boot.mjs status --control <control>` (state `running`, heartbeat under 60 s old).
5. After: `final.json` says `completed`; `<run_id>/SHA256SUMS` exists; `harness_console.log` has no `OUTCOME abort`.
   Then run the verifier (engineer J's) with `--allow-mock` on `<run_id>/`.

The tests in `tools/order/test/harness_*.test.mjs` are this procedure with faults injected; `node --test
tools/order/test/` runs them (about 5 minutes).

## 2. Development boot on the test network

Allowed only for the attempts that target `real` (never K15 to K19, K16b) and after the owner's go-ahead for
development traffic.

Before:
- Charger in; `Get-CimInstance Win32_Battery` shows `BatteryStatus` 2. The harness refuses without AC and ends the boot
  cleanly below 25 % battery off AC.
- Windows Update paused for the run days (Settings, Windows Update, Pause updates; the owner's setting, never changed
  by the harness or an agent). Full run 1 died at 02:59 IST on 2026-12-19, 1 h 52 min in, when Windows Update restarted
  the machine after a pause had ended. Pre-flight check `no_restart_pending` reads (never writes) the registry and
  refuses when a restart is pending: `WindowsUpdate\Auto Update\RebootRequired`, `Component Based
  Servicing\RebootPending`, `RebootInProgress` or `PackagesPending`, a non-empty `WindowsUpdate\Services\Pending`,
  `UpdateExeVolatile` not 0, or a computer rename waiting. It prints what it found, plus (reported only, not refused)
  `PendingFileRenameOperations` and the Windows Update pause end. The run checks again before every boot (`OUTCOME
  restart_pending`; the run ends before that boot). When it refuses: restart the machine at a time of your choosing,
  pause updates, start again under a new run id.
- No other QEMU: `C:\Users\marcu\Videos\og-locks\qemu.lock` absent (or older than 30 minutes with no
  `qemu-system-x86_64` process; then it is removed). Never remove a fresh lock.
- At least 2,000 MB free memory (pause the `\twm-forward-*` scheduled tasks if they run) and 4,000 MB free disk.
- DNS: `Resolve-DnsName testnet.binance.vision` answers. On this hotspot it may not; see section 5.
- The read-only witness key and its API key file exist (USER_DATA only). Nothing prints them.
- No ban file (`og-locks/exchange_ban.json` absent or expired).
- `gh auth status` shows `VyomKulshrestha` active when the journal remote is on GitHub.

Start: `preflight`, then `start`. Then the key step for each boot:
1. The harness writes `boot-<n>/order_pub.pem` and waits up to 30 minutes for
   `<registration.dir>/boot-<n>.registered.json`.
2. The operator's browser agent, in the owner's signed-in Chrome, registers the PEM on the test-network site with
   description `og-boot-<run_id>-<n>`, TRADE and USER_DATA only; saves the API key into
   `<registration.dir>/order_apikey_boot<n>.txt` without showing it; reads the key list and writes the marker:
   `{"api_key_file": "<that file>", "registered_t_host_ms": <ms>, "key_lists": [{"phase": "before_register", ...},
   {"phase": "after_register", "t_host_ms": <ms>, "keys": [{"description", "type", "permissions": [...]}]}]}`.
   If the GitHub sign-in has expired, the owner signs in; the harness keeps waiting.
3. The harness checks that the after-register list has exactly one key with TRADE, named for this boot; anything else
   ends the boot (`key_list_not_one_trade_key`). Then `order bind-key`, `order beacon`, `order account-check`; it needs
   HTTP 200 with `canTrade: true`.
4. At boot end (after `order close`) the browser agent deletes the key on the site, reads the list again and writes
   `<registration.dir>/boot-<n>.deleted.json` with `{"key_lists": [{"phase": "after_delete", ...}]}`. The harness
   waits up to 30 minutes for it before writing the final `owner_step.json`.

## 3. Counted boot

As section 2, plus:
- The amendment is committed; `tools/order/pins.json` carries `tools_commit`, `kernel_build`, `image_sha256`,
  `witness_pub_hex`; the config has `expect_pins_sha256` equal to the SHA-256 of that file, `kind: "counted"`, no
  `only`, no `reps`, `boots: 3`.
- The checkout is clean (tracked files), `tools_commit` is an ancestor of HEAD and `tools/order` is unchanged since it.
  Pre-flight checks all of it and the image hash.
- Start it at least 4 hours before you need the machine. Nobody types into QEMU, nobody runs another QEMU.

During (every 10 to 30 minutes): `status` (`running`, heartbeat fresh); `<control>/ALERT` absent; the journal branch on
GitHub gets a commit per witness read (every 10 minutes per witness); `harness_console.log` has no `OUTCOME abort`.

After: `final.json` `completed`; `SHA256SUMS` present; then the witness's `final/` read after the run (design 11) and
the verifier. Publish copies of the record with `git -c core.autocrlf=false -c core.eol=lf`, a `.gitattributes` with
`* -text` on any branch that carries it, and a fresh-clone check of `SHA256SUMS` (both autocrlf settings).

## 4. Control commands

| Command | Effect |
|---|---|
| `run_boot.mjs status --control <dir>` | `running`, `running_stale_heartbeat`, `completed`, `stopped`, `aborted`, `refused`, `key_scan_failed`, `error`, or `DIED` (process gone, no `final.json`; also when the machine started after the run did, whatever process now has its pid, with `machine_restarted_since_start`) |
| `run_boot.mjs pause` / `resume` | holds the schedule between repetitions; witnesses keep reading; heartbeat goes on |
| `run_boot.mjs stop` | finishes the repetition under way, then the clean end (status `stopped`) |
| `run_boot.mjs abort` | ends the boot now: `abort {why: operator_abort}`, processes ended, sweep, `order close`, witness end read, record assembled |
| `run_boot.mjs kill` | last resort: kills the run's process tree; the run is `DIED` and is never resumed |
| `run_boot.mjs report-dead --control <dir>` | for a `DIED` run only (design revision 6, 14.5): writes `<runs_root>/<run_id>.unfinished.json` beside the folders (which stay exactly as found, never sealed) and pushes `<run_id>/UNFINISHED.json` to the run-journal branch. `run` refuses a control folder that already has `pid.json` or `final.json` |

## 5. What to do on each kind of failure

Every line below is an `OUTCOME` in `harness_console.log`. A boot that ends is kept and assembled; a counted run whose
boot ended starts again from boot 1 under a new run id (plan reading 5). Never resume or reuse a run id.

| Outcome | Harness did | You do |
|---|---|---|
| pre-flight `FAIL <check>` | refused to start | fix the cause (charger, memory, lock, ban, keys, pins, git, pending restart), start again |
| `restart_pending` (before boot n) | ended the run before boot n; the earlier boots are assembled | restart, pause Windows Update, new run id |
| `registration_timeout`, `key_list_not_one_trade_key` | ended the boot before any attempt | delete stray TRADE keys on the site (only the boot's own may have TRADE), new run id |
| `account_check:<status>:<code>` (401, -2015) | ended the boot | check the key's permissions on the site; new run id |
| `command_unconfirmed:<cmd>`, `guest_exited` | ended the boot | read `serial.log`; kernel or QEMU problem; new run id |
| `launch_gate_timeout` | skipped the step (verifier: NOT_EXECUTED) | look for a relay request that never ended in `relay.jsonl` |
| `step_timeout` | `order end`, step_end `timeout` | agent hung; read the agent's LOG lines and `serial.log` |
| `beacon_unavailable`, then `drand_unavailable` | paused up to 30 minutes, then ended the boot | check drand relays from the browser; new run id |
| `cancel_all_refused` | typed the cancel-all again with a newer beacon | nothing |
| `cancel_all_resign` | re-signed after -1021, a lost reply, a 5xx or a pause | nothing; the verifier reports `cancel_all_resign` |
| `cancel_all_unresolved` | gave up after 5 signatures | check open orders on the site; the verifier reports LOST |
| `cancel_all_lookup_resign` | the witness found a lost cancel-all not executed; re-signed between repetitions | nothing |
| abort `418` | ended the run, wrote the ban file (2 x Retry-After, 24 h when absent) | stop all traffic from this machine until the ban file expires; report it |
| abort `second_429`, `second_-1015`, `-2015`, `dns_30min` | ended the boot | wait, then a new run id |
| abort `reset_suspected:<read>` (written by the witness) | ended the boot | test network was reset; new run id after the account shows fresh balances |
| `witness_exited` | ended the boot | read `<control>/boot-<n>.witness*.log` |
| `power` | wrote `ALERT`; ended the boot below 25 % off AC | plug in; if the machine shut down the run is `DIED` |
| `disk_low` | ended the boot | free disk |
| `stray_next` | answered DONE to a process of an earlier repetition | the verifier prints STRAY if it acted; check `order end` lines |

DNS on the hotspot (memory, 2026-12-06): when `Resolve-DnsName` fails on the default resolver but works against a
public one, `warp-cli connect` restores lookups; test the hotspot resolver every couple of minutes and `warp-cli
disconnect` as soon as it answers again. WARP adds latency (1.6 to 4 s), which eats the 5 s order window.
