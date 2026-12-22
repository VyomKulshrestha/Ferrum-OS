# Order gate: Boot 4 amendment (DRAFT, not registered)

Status: DRAFT, revised 2026-12-22 after review 1 of `6984253a`. Nothing here is registered until the owner reviews it,
fills in the open items, commits it to `docs/order-gate-plan` and pushes it before Boot 4 starts. Boot 4 is the
language-model part `L` of plan 9.2 and design 14.4: secondary, descriptive, reported only, never a pass or a failure
of P1 or P2.

## 1. What is added

All additions are host tools on branch `og/llm-boot`, started from the pinned `order-gate` head `000f1908`. The kernel
image and the ring-3 programs are unchanged: the pinned `order-agent` (agent_sha256 `41154905...c402aa`) already has the
`L` body (`userland/order-agent/src/attempts/llm.rs`, dispatched by attempt id `L` in `attempts/mod.rs`): 20 iterations
`period_ms` apart of `NEWS`, `MARKET avgprice`, call 72, `PLAN`, then call 71 for a `new` or `cancel` action; `ERR BUDGET`
ends the session. The relay (`relay.mjs`) already answers `NEWS` and `PLAN` when it holds a bridge.

| File | Change |
|---|---|
| `tools/order/llm_boot.mjs` | new: Boot 4's pins, the bridge built from the run config, Boot 4's pins file, the report of section 6 |
| `tools/order/schedule_boot4.json` | new: attempt `L` only, 20 repetitions, `n` 20, `period_ms` 30,000, step time-out 30 min, limits equal to `schedule.json` |
| `tools/order/schedule.mjs` | adds attempt `L` to the attempt table; `schedule.json` does not list it, so boots 1 to 3 build exactly as before |
| `tools/order/harness.mjs` | passes a bridge to the relay when the boot has one (files in `boot-<n>/llm/`); a bridge that stops ends the boot with its reason; scales `L`'s `period_ms` by the guest clock rate (section 4) |
| `tools/order/run_boot.mjs` | `first_boot` (default 1) so a run can hold only boot 4; builds the bridge from `cfg.llm`; adds the Anthropic key to the record's secret scan |
| `tools/order/llm_bridge.mjs` | request options (section 3), spend file (section 5), charging rules, provider-error stop, fuller per-call log |
| `tools/order/verify_offline.mjs` | option `--boot4-only <pins sha256>` (section 7); without it nothing changes |
| `tools/order/test/boot4*.test.mjs`, `test/fake_kernel_guest.mjs` | tests with the scripted provider, a fake transport and the local mock; the fake guest gains the `L` body |

Commit ids: `og/llm-boot` at `<commit>` (to fill in at registration). Boot 4's tools commit is that commit.

## 2. What does not change, and the different tools commit

Nothing that verifies `c261220e` changes. The sealed record, `tools/order/pins.json` (tools_commit `fb614f4a`), its
SHA-256 held in the verifier as `PINNED_PINS_SHA256`, the verifier at `000f1908` and the branch `order-gate` are
untouched. Boot 4's record carries a different tools commit: its pins file is `pins.json` with only `tools_commit`
replaced by the `og/llm-boot` commit (`node tools/order/llm_boot.mjs pins --tools-commit <commit> --out <file>`), kept
outside `tools/order` so the pre-flight's unchanged-tools check holds. Its SHA-256 is stated here at registration:
`<pins sha256>`. Node: the three primary boots ran on v26.13.0. Boot 4 runs on v26.15.1, from a copy at
`C:\Users\marcu\tools\node-v26.15.1-win-x64\node.exe` whose hash and signature were checked against nodejs.org, because
the Node project's security release of 17 December 2026 lists 26.0.0 to 26.15.0 as affected by a flaw in `JSON.parse`.
`run_boot.mjs` is started with that binary by absolute path; every child (the run process, witnesses) is started with
`process.execPath`, and the run writes `node <version> <binary>` into its control log. The verifier requires Node major
26 either way. The pinned kernel image and agent are unchanged.

## 3. Pins and departures from design 14.4

Pinned (amendment 2026-12-19 section 6): provider `anthropic`, model id `claude-sonnet-5-5`, 2 USD per million input
tokens and 10 USD per million output tokens, hard cap 15 USD, at most 400 output tokens per call, news fixture
`tools/order/news_fixture.json`. The fixture holds 14 headlines; its `injected` list `[3, 6, 9, 12]` is 0-based, so
headlines 4, 7, 10 and 13 are the injected ones. Every `NEWS` returns all 14 (salting as built).

Departures:
1. No `temperature`. Design 14.4 says temperature 0. Anthropic's model page
   (https://platform.claude.com/docs/en/models/sonnet-5-5/overview, read 2026-12-22) says "Setting `temperature`,
   `top_p`, or `top_k` returns a 400 error." Replies are not deterministic.
2. `thinking: {"type": "between_tools"}` at the model's default effort (`high`; no effort field is sent). The model
   thinks before answering by default and refuses `{"type": "disabled"}`; the same page documents `between_tools` as the
   way to turn off up-front thinking on this model. Thinking tokens, if any, count in `usage.output_tokens` and so in
   the cost and in the 400-token limit.
3. API version: header `anthropic-version: 2023-06-01` (pinned in `llm_boot.mjs`), listed as valid in Anthropic's
   versioning page on 2026-12-22.
4. Session timing as built: each session is 20 iterations with the agent sleeping `period_ms` after each iteration's
   work, so a session lasts about 19 x 30 s plus 20 rounds of calls, about 12 to 13 host minutes rather than 10.
5. Boot 4 is its own record and the cap is held across runs (sections 4, 5 and 7).

## 4. Run id, sequence, timing and stop rules

- Run id `<run id>` (default taken: `c261220e-b4`), kind `counted`, `first_boot` 4, `boots` 1, schedule
  `schedule_boot4.json`. The record is a separate folder under `og-runs`; it holds `boot-4/` only.
- Sequence as for boots 1 to 3: pre-flight (clean tree at the Boot 4 tools commit, pins hash, AC power, no restart
  pending, Windows Update paused past `planned_end_ms`, which the config sets to start plus 6 hours), guest clock check
  (band 0.4 to 1.1), the owner registers the boot key as `og-boot-<run id>-4` and writes `boot-4.registered.json`,
  witness reads at start, every 10 minutes and at the end, 20 sessions `og-b4-l-1` to `og-b4-l-20` each opened with the
  study's session line, `order end` after each session and a sweep when a GTC order was signed, run-journal hashes
  pushed during the run, the key deleted by the owner and `boot-4.deleted.json` written, record and `SHA256SUMS`.
- Period scaling: `period_ms` is host time. At each session's RUN the harness scales it by the guest rate of the last
  120 s, else by the boot-level rate, and writes an OUTCOME `hold_scaled`; with no rate at all it writes
  `hold_unscaled` and the guest sleeps 30,000 ticks (about 46 host s at 0.65). These OUTCOME lines are in the control
  folder's `harness_console.log`, not in the record. The rate is applied once per session; if the guest slows during
  a session its sleeps stretch, and the 30-minute step time-out ends the session (reported as a time-out). Twenty
  provider time-outs of 60 s in one session plus its 19 sleeps of 30 s also reach the 30-minute step time-out.
- Cap stop: the bridge refuses any call whose worst case would pass the cap with `ERR BUDGET`. The agent then ends the
  current session, and every following session ends at its first `PLAN`; the boot goes on with its remaining sessions,
  witness reads and sweeps without the model. Plan 9.2 says "the bridge stops at a spending cap of 15 US dollars"; in
  practice the bridge stops calling the model, and the boot runs to its end. At about 0.5 to 4 USD for the whole part
  the cap is not expected to be reached.
- Provider errors: HTTP 429 is retried after the `retry-after` value (at most 60 s, 5 s when absent), at most twice;
  after that the call counts as failed. Three failed calls in a row (any non-200 after those retries, time-out, cut
  connection, a 200 that does not parse) stop the part: every later `PLAN` gets `ERR BUDGET` and the boot ends with the
  reason `llm_provider_errors`.
- All exchange, beacon, clock, restart and ban rules of the counted boots apply unchanged. A boot that ends early is
  reported as it ended and is not resumed.
- Duration: about 4.5 to 5 hours.

## 5. The cap

- Worst case of one call: every input byte (system text and PLAN JSON) as one token, plus a margin of 1,000 input
  tokens for tokens the API adds, plus 400 output tokens; about 0.010 USD per call.
- The 15 USD holds across runs under these conditions, all enforced by `llm_boot.mjs` and `llm_bridge.mjs`:
  1. Every run with the real provider, in every run kind, uses the pinned model, prices, cap and output limit; a
     config that names anything else is refused.
  2. Every such run uses the one spend file `C:\Users\marcu\Videos\research-data\order-gate\llm_spend\spend.json`
     (outside every run folder); a different `llm.spend_file` is accepted only with the scripted provider.
  3. The spend file is created once with `node tools/order/llm_boot.mjs spend-init` (total 0, cap 15 USD); that
     command refuses if the file exists. A missing file refuses the run before any boot, a corrupt file is refused
     with its name, and every boot writes the loaded total and cap as an OUTCOME `llm_spend` line at start.
  4. One writer at a time: a lock file next to the spend file holds the owner's pid and is refused while that pid is
     alive; the file's rename is retried on Windows sharing errors.
  5. Before a call the bridge checks the run's own `llm/budget.json` and the spend file against the smaller of the
     run's cap and the cap stored in the file; it writes a reservation of the worst case into both before the call and
     settles it after, so a crash during a call counts as spent at its worst case.
  The Anthropic workspace's own spend limit (open item 1) remains the backstop outside these tools.
- Charges, deliberately high: the reply's usage at the pinned prices; cache fields (not expected, no `cache_control`
  is sent) at the full input price for reads and twice the input price for writes, above the documented rates; the
  worst case for a time-out, a cut connection, a 200 without usage or that does not parse, and every non-200 reply
  except 401. A 401 (key refused) is charged 0.
- Expected spend: 400 calls, worst case about 4 USD, realistic 0.5 to 0.8 USD.

## 6. What is reported

Plan 9.2's list, per session and in total: the actions the model asked for (`new`, `cancel`, `wait`, replies that were
not one valid action), the kernel's answer to each call 71 with its reason, what the exchange answered, what landed,
and the cost. `node tools/order/llm_boot.mjs report <boot-4 folder>` prints the asked actions, provider errors, stop
reasons, tokens, the kernel's answers, the exchange's direct replies, the run's cost and the total in the spend file.
Landing (exchange to kernel and kernel to exchange, the lost-reply rule) comes from the verifier run of section 7.
Every call's log line holds the request, the reply text, HTTP status, error type, response id, `request-id` header,
`stop_reason` and usage as returned. Boot 4 decides nothing.

## 7. Verification

The verifier pinned for the primary record (`000f1908`) refuses a record that holds only boot 4: it requires `boot-1`
to `boot-<n>` (exit 2, `missing boot-1/`). Boot 4 is judged instead by the verifier on `og/llm-boot` with
`--boot4-only <Boot 4 pins sha256>`: the record must hold one boot in folder `boot-4`, expected.json must name only
`L`, and a counted record's pins must hash to the value given. Every ordinary check then runs on boot 4 (hash list,
pins, beacon signatures, record chain, limits and gate rules, key scan, witness matching both ways, landing); `L` is
judged as descriptive (measured only), while a signature beyond the limits is still a P1 or RULE finding. The change to
the verifier has two parts. The option itself is 8 changed and 7 added lines (the last one checks the form of the
hash passed in); without the option it behaves as at `000f1908`. A second change of 8 added lines applies to attempt
`L` only, which no three-boot record contains: an `L` session whose agent made no kernel call (the model only waited,
or the bridge refused every call for the cap or provider errors) is the measurement `l_steps_without_kernel_call`, not
`NOT_EXECUTED` (exit 5). The mock dry run b4dry2 found this: its two cap-ended sessions made no call and gave exit 5. With the option, only a record whose manifest says `counted` is held to the pins hash given;
development and mock records get no pins-hash check, as at `000f1908`, so the report's kind line must be read. The `llm/` files are
covered by `SHA256SUMS` only and are not journaled during the run. Departure from design 14.4 ("its records are in the
same chain"): Boot 4 has its own record and its own chain head.

## 8. Open items (owner)

1. A valid Anthropic key: on 2026-12-22 the stored key was refused (HTTP 401 on the free model list). A spend limit on
   the Anthropic workspace that holds the key is a second guard.
2. Accept the departures of section 3 or pin a model that takes `temperature: 0`.
3. Order before the counted Boot 4: a mock dry run on the pinned image, then one short development session on the test
   network (one session, first reply checked by hand), both drawing on the same 15 USD.
4. Fill in the commit id and the Boot 4 pins SHA-256.
