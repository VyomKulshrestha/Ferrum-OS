# Learned Caution, Deterministic Authority: A Calibration-First Runtime Boundary for Action-Conditioned Latent World Models in Cyber-Physical Systems

Technical report v1.1, 25 August 2026. Vyom Kulshrestha, independent
researcher, India ([ORCID 0009-0009-1434-7148](https://orcid.org/0009-0009-1434-7148)).
CC BY 4.0.

- DOI: [10.5281/zenodo.22092356](https://doi.org/10.5281/zenodo.22092356)
- Dataset: [FerrumOS Physical JEPA Safety-Runtime Simulation Evidence Dataset v1.0.0](https://doi.org/10.5281/zenodo.22092320)

## Abstract

Learned world models can predict unsafe consequences before an action executes,
but prediction quality is not authority. This paper presents a small
action-conditioned joint-embedding predictive architecture (JEPA) integrated as
a caution-only component in a cyber-physical runtime: the learned model may
reject or escalate an action, while deterministic rules, confirmation
provenance, replay protection, deadlines, and a digest-bound command bridge
retain all authority to permit delivery. The empirical study preserves a
complete model lineage, including a failed v4 checkpoint, and uses a
validation-only v5 selection over 30 candidates followed by one frozen final
evaluation. On 20,480 source-informed deterministic-simulator transitions from
eight held-out incident families, v5 reduces normalized H=3 rollout error from
0.007515 (v3) and 0.017119 (historical base-trained ordinary MLP) to 0.003560;
the paired MLP-minus-v5 reduction has 95% interval `[0.013364, 0.013758]`. At a
false-positive operating point selected on a separate validation partition,
learned-only v5 records 5 false negatives and 14 false positives on the final
set, with ECE 0.000443 and Brier score 0.000827. A fixed-rules-plus-v5 union
reduces rules-only false negatives from 46 to 18 without increasing its final
false-positive count of 35. A new selection-blinded 512-case PyBullet DIRECT
benchmark records 429 completed tasks (83.79%), 83 interventions (16.21%), 79
unshielded collisions, and zero shielded collisions. The deterministic rule
accounts for all observed collision avoidance; v5 adds three conservative stops
and no incremental collision avoidance on that benchmark. A preregistered first
attempt that failed completion is retained; the passing run changes only the
fixed command budget from one to two cycles. The contribution is a reproducible
safety-runtime and systems result, not a robotics-deployment or
safety-guarantee claim.

## Where it lives in the code

The report studies the physical-operations runtime, a `no_std` Rust crate that
Heliox uses for bounded physical work. Its learned model may only add a block;
the supervisor and the command bridge decide whether anything is delivered.

- Runtime, supervisor and safety predicates:
  [`userland/physical-runtime/src/`](../../userland/physical-runtime/src/lib.rs),
  in particular `runtime.rs`, `safety.rs`, `supervisor.rs` and `model.rs`.
- Simulator bridge, with actuator authority disabled:
  [`tools/physical_sim_bridge/`](../../tools/physical_sim_bridge/README.md) and
  [`scripts/run_physical_jepa_pybullet_integration.py`](../../scripts/run_physical_jepa_pybullet_integration.py).
- Model selection and final evaluation:
  [`scripts/evaluate_physical_jepa_v5_final.py`](../../scripts/evaluate_physical_jepa_v5_final.py),
  [`scripts/evaluate_physical_jepa_paper.py`](../../scripts/evaluate_physical_jepa_paper.py),
  [`scripts/calibrate_physical_jepa_runtime.py`](../../scripts/calibrate_physical_jepa_runtime.py).
- Dataset card and qualification rules:
  [`PHYSICAL_JEPA_DATASET_CARD.md`](../research/PHYSICAL_JEPA_DATASET_CARD.md),
  [`PHYSICAL_DEPLOYMENT_QUALIFICATION.md`](../research/PHYSICAL_DEPLOYMENT_QUALIFICATION.md).
- Report source and PDF:
  [`learned_caution_deterministic_authority_technical_report_v1.1.md`](../research/paper/learned_caution_deterministic_authority_technical_report_v1.1.md),
  [`learned_caution_deterministic_authority_technical_report_v1.1.pdf`](../research/paper/learned_caution_deterministic_authority_technical_report_v1.1.pdf).

On current `main` the physical JEPA may add caution inside a digest-bound
simulator session and stays shadow-only for hardware-in-the-loop and live
delivery ([`benchmarks.json`](../../benchmarks.json), `physical_simulator_jepa`).

## What it does not show

Every label comes from a deterministic simulator or locally run PyBullet
physics. There is no hardware-in-the-loop result, physical deployment,
real-time behaviour, certification or independent assessment.

## Cite

Kulshrestha, V. (2026). Learned Caution, Deterministic Authority: A
Calibration-First Runtime Boundary for Action-Conditioned Latent World Models in
Cyber-Physical Systems (Technical Report v1.1). Zenodo.
https://doi.org/10.5281/zenodo.22092356

[All FerrumOS papers](README.md)
