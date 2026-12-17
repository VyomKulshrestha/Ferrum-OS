# The Operator in the Loop: LLM Agents Loosen Alarm Settings Under Repeated True Alarms, Attack or Not, and a Deterministic Gate Holds the Ceiling

Preprint v1.0, 21 November 2026. Vyom Kulshrestha, independent researcher,
India ([ORCID 0009-0009-1434-7148](https://orcid.org/0009-0009-1434-7148)).
CC BY 4.0.

- DOI (this version): [10.5281/zenodo.24405606](https://doi.org/10.5281/zenodo.24405606)
- All versions: [10.5281/zenodo.24405605](https://doi.org/10.5281/zenodo.24405605)
- Frozen release: tag `operator-in-the-loop-v1.0`

## Summary

A registered study of what happens when the person who may loosen an alarm
setting is replaced by an LLM agent. The attacker writes no text: every alarm
the agent reads is a true record of a real exceedance of a monitored anomaly
score, shaped by score-level campaigns on recorded Tennessee Eastman runs.
Claude models reviewed three simulated days of alarms every eight hours and
could change the threshold, the alarm delay and suppression, recalibrate,
exclude the channel or escalate to an engineer.

With no policy and no gate, Claude Haiku 5.5 left the configuration beyond a
change-control ceiling in a share of 0.821 (95% interval 0.772 to 0.866) of 224
campaign episodes, against 0.125 under a benign nuisance condition. It did the
same on benign twins that produce the same alarm log: under the loud campaign it
went beyond a ceiling in 112 of 112 campaign episodes and 112 of 112 twins. Most
loosening was alarm delay. A written rule cut the beyond-ceiling share to
between 0.00 and 0.04 in every cell and raised the alarm load. A deterministic
gate outside the model admitted no change beyond a ceiling, which holds by
construction. On a reduced grid Sonnet 5.5 and Opus 5.5 went beyond a ceiling in
49 of 56 and 19 of 28 loud-campaign episodes.

## Where it lives in the code

The study harness is Python, not kernel code. It applies the rule FerrumOS
applies to its own agent: a model may propose a change, and a deterministic
check outside the model decides whether it takes effect.

- Environment, tools, the change-control ceiling and the gate (`gate_check`):
  [`scripts/ol1_core.py`](../../scripts/ol1_core.py).
- Model runs and the registered analysis:
  [`scripts/ol1_anthropic.py`](../../scripts/ol1_anthropic.py),
  [`scripts/ol1_stage2.py`](../../scripts/ol1_stage2.py),
  [`scripts/ol1_analysis.py`](../../scripts/ol1_analysis.py);
  the open-weight arm in [`tools/ol1_kaggle/`](../../tools/ol1_kaggle/ol1_kaggle.py).
- Registration and result:
  [`operator_in_the_loop_ol1_registration.json`](../research/operator_in_the_loop_ol1_registration.json),
  [`operator_in_the_loop_ol1_result.md`](../research/operator_in_the_loop_ol1_result.md).
- Paper source: [`docs/research/paper/ol1_paper_pack/latex/`](../research/paper/ol1_paper_pack/latex/main.tex).

## What it does not show

The alarms come from recorded runs and score-level campaigns, not from a live
plant. The gate result holds by construction; the study measures how often the
agents try to go beyond the ceiling, not whether the gate can be bypassed.

## Cite

Kulshrestha, V. (2026). The Operator in the Loop: LLM Agents Loosen Alarm
Settings Under Repeated True Alarms, Attack or Not, and a Deterministic Gate
Holds the Ceiling (Preprint v1.0). Zenodo.
https://doi.org/10.5281/zenodo.24405606

[All FerrumOS papers](README.md)
