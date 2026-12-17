# Citing FerrumOS

FerrumOS publishes software, two report-dataset pairs, a cross-domain report with its dataset, an operator study, and a joint ledger-gate report, each with a different scope.
Cite the artifact you actually used rather than treating the repository,
report, and dataset as interchangeable. A short page per paper, with its
abstract and the code it rests on, is in [docs/papers](papers/README.md).

## Software

Use the repository's [`CITATION.cff`](../CITATION.cff) for FerrumOS software.
The version in that file is the latest tagged software release, `v0.1.1`.
Current `main` contains later source changes and should be identified by its
commit when reproducibility depends on post-release behavior.

## Technical report

**When Agents Control the Kernel: A JEPA World Model Safety Gate with Empirical
False-Negative Decomposition**, Technical Report version 1.3.

- Version DOI: <https://doi.org/10.5281/zenodo.24189855>
- All-versions DOI: <https://doi.org/10.5281/zenodo.21829807>
- Frozen release: <https://github.com/VyomKulshrestha/Ferrum-OS/releases/tag/world-model-study-v1.0.0>

## Dataset

**FerrumOS World-Model Safety Dataset**, version 1.0.0.

- DOI: <https://doi.org/10.5281/zenodo.21829193>
- Scope: 13,697 accounted transitions from 3,639 QEMU episodes

The dataset and report do not establish formal safety, natural-use prevalence,
live-EEG performance, physical-robot safety, or a material JEPA advantage over
the published per-action mean baseline. See the [benchmark boundaries](BENCHMARKS.md)
before reusing a metric.

## Cross-domain technical report

**Prediction Is Not Permission: Cross-Domain World Models Under Deterministic
Runtime Authority**, Technical Report version 1.4.

- Version DOI: <https://doi.org/10.5281/zenodo.24189826>
- All-versions DOI: <https://doi.org/10.5281/zenodo.23469362>
- Frozen release: tag `prediction-is-not-permission-v1.4`
- Scope: everything in v1.3 (which added the registered real-telemetry studies
  rt1 and rt2) plus statements from an audit of the code and records behind it;
  no result changes; failed rules are reported as such
- Earlier versions: v1.3, <https://doi.org/10.5281/zenodo.23473173>; v1.2,
  <https://doi.org/10.5281/zenodo.23469363>

## Incident-dynamics and real-telemetry dataset

**FerrumOS Incident-Dynamics and Real-Telemetry Evidence Dataset**, version 1.0.0.

- DOI: <https://doi.org/10.5281/zenodo.23473185>
- Scope: protocols, selections, results, ledgers, retained catalogs, compact
  models, source catalogs and code for incident-dynamics v1-v4 and real-telemetry
  rt1-rt2; upstream HAI and SMD data are not redistributed

## Physical-runtime technical report

**Learned Caution, Deterministic Authority: A Calibration-First Runtime Boundary
for Action-Conditioned Latent World Models in Cyber-Physical Systems**, version
1.1.

- DOI: <https://doi.org/10.5281/zenodo.22092356>
- License: CC BY 4.0
- Related dataset: <https://doi.org/10.5281/zenodo.22092320>

## Physical JEPA simulation-evidence dataset

**FerrumOS Physical JEPA Safety-Runtime Simulation Evidence Dataset**, version
1.0.0.

- DOI: <https://doi.org/10.5281/zenodo.22092320>
- License: MIT
- Related report: <https://doi.org/10.5281/zenodo.22092356>

The report and dataset are reciprocally linked Zenodo records. They support an
artifact-backed cyber-physical systems and safety-runtime claim based on
deterministic simulation and locally executed PyBullet software physics. They do
not establish HIL, physical deployment, formal safety, certification,
independent execution, or independent assessment. Public publication evidence,
including redownload hashes and the 12/12 dataset-verifier result, is recorded in
[`physical_jepa_zenodo_publication_v1.json`](research/physical_jepa_zenodo_publication_v1.json).

## Operator study

**The Operator in the Loop: LLM Agents Loosen Alarm Settings Under Repeated
True Alarms, Attack or Not, and a Deterministic Gate Holds the Ceiling**,
preprint version 1.0.

- DOI: <https://doi.org/10.5281/zenodo.24405606>
- All-versions DOI: <https://doi.org/10.5281/zenodo.24405605>
- License: CC BY 4.0
- Frozen release: tag `operator-in-the-loop-v1.0`

## Joint ledger-gate report

**Ferrum and RelicTek ledger gate: a joint test of a kernel-held XRPL Testnet
signing key with external signed verdicts**, report version 1.0, by Vyom
Kulshrestha and Yohonis R. Borders Sr.

- DOI: <https://doi.org/10.5281/zenodo.25083194>
- All-versions DOI: <https://doi.org/10.5281/zenodo.25083193>
- License: CC BY 4.0 (report); the record's code is MIT
- Records: branch `records/stage2`
