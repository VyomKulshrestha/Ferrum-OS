# When Agents Control the Kernel: A JEPA World Model Safety Gate with Empirical False-Negative Decomposition

Technical report v1.3, 13 November 2026. Vyom Kulshrestha, independent
researcher, India ([ORCID 0009-0009-1434-7148](https://orcid.org/0009-0009-1434-7148)).
CC BY 4.0.

- DOI (this version): [10.5281/zenodo.24189855](https://doi.org/10.5281/zenodo.24189855)
- All versions: [10.5281/zenodo.21829807](https://doi.org/10.5281/zenodo.21829807)
- Dataset: [FerrumOS World-Model Safety Dataset v1.0.0](https://doi.org/10.5281/zenodo.21829193)
- Frozen release: [`world-model-study-v1.0.0`](https://github.com/VyomKulshrestha/Ferrum-OS/releases/tag/world-model-study-v1.0.0)

## Abstract

Autonomous agents that modify files, processes, services, and network state
require controls where proposed actions become operating-system effects.
FerrumOS normalizes provider output into 41 canonical actions and evaluates
independent deterministic and action-conditioned JEPA transition branches before
capability-gated syscalls. The original study accounted for 13,697 transitions
from 3,639 QEMU episodes. On a 500-episode authored fixture, rules plus the
selected JEPA reached 81.4% balanced accuracy, but a per-action mean was nearly
tied; five complete pipelines varied substantially, and all 52 hybrid false
negatives were decomposed into missing semantic assets, process accumulation,
and heap underprediction.

Version 1.2 adds a registered v3-v3.4 lineage and retains four failed
iterations before opening a source-held-out final catalog. The frozen candidate
improves untouched-test rollout error at H=1, H=3, and H=5 by 9.54%, 2.36%, and
0.92%. On a new 512-episode deterministic simulator, request-bounded v3.4 policy
records 100% balanced accuracy; the paired source-stratified 95% improvement
interval over runtime-v2 is +46.35 to +48.82 points. Rules-only and rules+JEPA
are identical, so the final safety result belongs to deterministic authority,
not incremental learned safety value. The candidate remains archived and not
deployed.

## Where it lives in the code

The report studies the gate between the agent and the kernel. The agent,
`heliox-daemon`, runs in Ring 3; every action it proposes is mapped to one of
41 canonical operations, previewed by two forecasts, and only then sent to a
capability-checked syscall.

- Action catalog and mapping:
  [`userland/heliox-daemon/src/cognitive/tool_mapper.rs`](../../userland/heliox-daemon/src/cognitive/tool_mapper.rs),
  published as [`capabilities.json`](../../capabilities.json).
- Deterministic and learned forecasts, combined so the riskier result wins:
  [`userland/heliox-daemon/src/cognitive/world_model/`](../../userland/heliox-daemon/src/cognitive/world_model/mod.rs).
- Tiers and operator confirmation:
  [`userland/heliox-daemon/src/cognitive/authority.rs`](../../userland/heliox-daemon/src/cognitive/authority.rs)
  and the kernel's syscall layer in [`src/syscall/`](../../src/syscall/mod.rs).
- Data collection and evaluation:
  [`scripts/collect_world_model_dataset.mjs`](../../scripts/collect_world_model_dataset.mjs),
  [`scripts/evaluate_world_model_paper.py`](../../scripts/evaluate_world_model_paper.py),
  [`scripts/analyze_world_model_false_negatives.py`](../../scripts/analyze_world_model_false_negatives.py).
- Protocol and analysis notes:
  [`WORLD_MODEL_PAPER_EVALUATION.md`](../research/WORLD_MODEL_PAPER_EVALUATION.md),
  [`WORLD_MODEL_FALSE_NEGATIVE_ANALYSIS.md`](../research/WORLD_MODEL_FALSE_NEGATIVE_ANALYSIS.md),
  [`WORLD_MODEL_DATASET_CARD.md`](../research/WORLD_MODEL_DATASET_CARD.md).
- Report source and PDF:
  [`when_agents_control_kernel_technical_report_v1_3.md`](../research/paper/when_agents_control_kernel_technical_report_v1_3.md),
  [`FerrumOS_WorldModel_Technical_Report_v1.3.pdf`](../research/paper/FerrumOS_WorldModel_Technical_Report_v1.3.pdf).

## What it does not show

The fixtures are authored software simulations over QEMU-derived or constructed
states. They are not production incident replays, independently adjudicated
hazards, formal proofs or evidence of complete safety.

## Cite

Kulshrestha, V. (2026). When Agents Control the Kernel: A JEPA World Model
Safety Gate with Empirical False-Negative Decomposition (Technical Report v1.3).
Zenodo. https://doi.org/10.5281/zenodo.24189855

[All FerrumOS papers](README.md)
