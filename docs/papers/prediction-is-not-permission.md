# Prediction Is Not Permission: Cross-Domain World Models Under Deterministic Runtime Authority

Technical report v1.4, 13 November 2026. Vyom Kulshrestha, independent
researcher, India ([ORCID 0009-0009-1434-7148](https://orcid.org/0009-0009-1434-7148)).
CC BY 4.0.

- DOI (this version): [10.5281/zenodo.24189826](https://doi.org/10.5281/zenodo.24189826)
- All versions: [10.5281/zenodo.23469362](https://doi.org/10.5281/zenodo.23469362);
  v1.3 [10.5281/zenodo.23473173](https://doi.org/10.5281/zenodo.23473173),
  v1.2 [10.5281/zenodo.23469363](https://doi.org/10.5281/zenodo.23469363)
- Dataset: [FerrumOS Incident-Dynamics and Real-Telemetry Evidence Dataset v1.0.0](https://doi.org/10.5281/zenodo.23473185)
- Frozen release: tag `prediction-is-not-permission-v1.4`

## Abstract

World-model accuracy is not operational safety. This report separates six
evidence objects: dynamics prediction, counterfactual response, warning quality,
effective intervention, realized outcome, and independently enforced authority.
An 18-run matched study in FerrumOS and Physical JEPA shows that model ranking
depends on domain and episode composition. Frozen tests retain zero learned
intervention on delayed hazards, an all-stop PyBullet policy, a
Safety-Gymnasium result for which superiority over the planner was not
established, and an output-value ablation that raises false warnings without
resolving benefit.

Three registered simulator studies follow. Incident-motivated training (v2)
cuts five-step error by 55.4% against OS persistence and 15.4% against
same-data physical retraining. Boosted residual corrections (v3, v4) cut
physical five-step error by 38.0% on the v2 population and 24.1% on held-out
mechanisms, and OS error by 20.8% on held-out mechanisms; the rule still fails
on the v2 OS population (5.7%), the v3 failure is retained, and a
Dream-RSI-inspired curriculum did not help.

Two registered studies then use public recordings. On 58 attacks staged on the
HAI 22.04 testbed, a world model trained only on normal operation flags 44 at
about one false alarm episode per day, against 22 for persistence and 24 for
bound checks. A detector trained on attack patterns from 35 verified incident
sources failed its registered test (17 of 58) because its threshold did not
transfer. A replication on two HAI releases already used by earlier FerrumOS
studies found 50 of 50 and 33 of 52 attacks; its rule passed on one release,
and a calibration fix did not make the incident-trained detector better.
Server-incident results were inconclusive.

Public narratives motivate local perturbations, not telemetry. The
recorded-attack results are offline detection and establish neither controller
benefit, physical safety, independent replication, nor deployment eligibility;
protected artifacts remain unchanged.

Version 1.4 changes no result. It adds statements from an audit of the code and
records behind v1.3, among them that training of the physical and OS models
depends on the number of BLAS threads.

## Where it lives in the code

The report applies one evaluation method to both FerrumOS domains: the OS
action gate in `heliox-daemon` and the physical-operations runtime.

- Matched cross-domain study:
  [`scripts/evaluate_cross_domain_world_models.py`](../../scripts/evaluate_cross_domain_world_models.py),
  [`scripts/cross_domain_world_model_models.py`](../../scripts/cross_domain_world_model_models.py),
  notes in [`CROSS_DOMAIN_WORLD_MODEL_IMPROVEMENT_STUDY.md`](../research/CROSS_DOMAIN_WORLD_MODEL_IMPROVEMENT_STUDY.md).
- Incident-dynamics studies v1 to v4:
  `scripts/incident_dynamics_*.py` and `scripts/incident_dynamics_v3_*.py`, protocols and
  results in [`docs/research/`](../research/INCIDENT_DYNAMICS_DATASET_CARD.md)
  (`incident_dynamics_protocol_v*.json`, `incident_dynamics_result_v*.json`).
- Real-telemetry studies on HAI and SMD recordings:
  [`scripts/fetch_real_telemetry.py`](../../scripts/fetch_real_telemetry.py),
  [`scripts/real_telemetry_calibration_transfer.py`](../../scripts/real_telemetry_calibration_transfer.py).
- Freeze manifest and report:
  [`cross_domain_world_model_paper_freeze_v1_4.json`](../research/cross_domain_world_model_paper_freeze_v1_4.json),
  [`prediction_is_not_permission_technical_report_v1_4.md`](../research/paper/prediction_is_not_permission_technical_report_v1_4.md),
  [`Prediction_Is_Not_Permission_Technical_Report_v1.4.pdf`](../research/paper/Prediction_Is_Not_Permission_Technical_Report_v1.4.pdf).
- The authority side it holds fixed: the deterministic rules in
  [`userland/heliox-daemon/src/cognitive/world_model/`](../../userland/heliox-daemon/src/cognitive/world_model/mod.rs)
  and [`userland/physical-runtime/src/safety.rs`](../../userland/physical-runtime/src/safety.rs).

## Cite

Kulshrestha, V. (2026). Prediction Is Not Permission: Cross-Domain World Models
Under Deterministic Runtime Authority (Technical Report v1.4). Zenodo.
https://doi.org/10.5281/zenodo.24189826

[All FerrumOS papers](README.md)
