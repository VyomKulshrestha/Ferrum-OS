# Study D plan (protocol v5, registered 2026-12-13)

Branch `research/vision-study-d`. The protocol is `vision_caution_robotarium_protocol_v5.json`. The
owner approved registering it after the pre-submission steps, and submitting the 30 runs, on
2026-12-13. It was registered by committing it with the DRAFT status removed, the causal tracker's
band width (4 px) and code digest filled in, before any seed was submitted. Amendment 1 records the
head, its threshold and the digests before the first submission. The text below is the plan as
drafted; the protocol and amendment 1 are the registered record.

## Questions

1. Does a causal tracker keep study C's result on fresh runs? Study C's tracker removed the projected
   fence line with the median of every frame of the run, including frames after the decision, so it
   cannot run online. The causal tracker (`scripts/robotarium/camera_track_causal.py`) uses frames
   0..t only and feeds study C's frozen state model at study C's frozen threshold.
2. Does a learned camera head add caution on top of tracking? The head may add alarms and never
   clears one. It counts as adding caution only if, at the same false-alarm rate, it catches more
   hazards than lowering the tracker's threshold would.

## Arms

| arm | what it is | role |
|---|---|---|
| track_causal | causal tracker, frozen study C model and threshold (0.4707) | primary |
| track_full_run | study C's tracker, same model and threshold | reference (S1) |
| action_only | study C's frozen logistic model, threshold 0.5843 | control (G1) |
| head_d | DINOv2 head fine-tuned from study B's sim head on all 58 spent runs | descriptive alone |
| combined | track_causal alarm OR head_d alarm, head at a 2.5% head-only false-alarm rate | key secondary (H1, H2) |
| finetune_head_v3 | study B's frozen fine-tuned head | descriptive (S2) |
| state_true | frozen model on true positions | upper reference |

The state model is reused, not refit, so the primary changes only the tracker.

## Gates

All intervals come from the run-cluster bootstrap (resample runs, 10,000 replicates, seed 0).

- G1: recall(track_causal) minus recall(action_only), CI95 lower bound above 0.
- G2: track_causal false alarms at most 0.10 on sealed hazard-free decisions.
- G3: track_causal recall, CI95 lower bound at least 0.30.
- Primary success: G1, G2 and G3.
- H1: recall(combined) minus recall(track_causal at the combined arm's realized false-alarm rate),
  CI95 lower bound above 0. H2: combined false alarms at most 0.10. The head claim is H1 and H2.
- S1 (supporting): recall(track_causal) minus recall(track_full_run), CI95 lower bound above -0.05.
- S2 (supporting): AUC-PR(head_d) minus AUC-PR(finetune_head_v3), CI95 lower bound above 0.

## Simulated checks (done 2026-12-13, no real data)

- Simulator: the official Robotarium simulator, with a Clarabel QP shim because cvxopt is not
  installed. It reproduces the simulated rates recorded before studies B and C to within 0.008
  (701-712: 0.190 against 0.193; 801-824: 0.117 against 0.124).
- Seeds 901-930: all 30 pass the testbed checks (410-456 s, closest approach 0.195 m). Simulated
  prevalence is 0.144 with 379 positives; 4 seeds have none. Study C's seeds simulated at 0.122 and
  came in at 0.160 on the real testbed.
- Power of the primary (main scenario: run share of variance 0.25, causal tracker as good as study
  C's): 0.74 at 15 usable runs, 0.85 at 20, 0.92 at 25. If the causal tracker loses 0.02 recall:
  0.63, 0.73, 0.85. Without run-level variance: 0.84, 0.91, 0.97. G1 and G2 pass in about 100% of
  simulated studies, so G3 decides. There is no power estimate for H1 yet; it needs the head.

## Seeds and runs

Submit 30 consecutive seeds, 901-930. Past losses were 6 of 20 (v2), 1 of 12 (B) and 1 of 24 (C).
At a 30-40% loss about 20 runs are usable; at the pooled past rate about 26.

## Before registration (needs the re-downloaded spent runs)

1. Re-process the 58 spent runs with the frozen `video_frames.py` and compare quality values with the
   committed ones.
2. Fix the tracker's band width (4, 6 or 8 px) with `camera_track_causal.py --check` on logged
   positions only. Stop and ask the owner if robot error exceeds 12 mm or obstacle mix-ups exceed 3%.
3. Exploratory on study C's 23 runs: causal against full-run positions, the share of positives they
   disagree on, and study C's G3 with the run-cluster bootstrap. Update the power estimate.
4. Owner's decisions, then the registration commit.

## Before the first submission

1. Write `study_d_head.py` and the harness `study_d.py` (CPU only; check AC power and 2,000 MB free).
2. Fine-tune the head: 7 leave-one-batch-out folds for its threshold, then the deployed fit.
3. Exploratory H1 estimate on study C's runs.
4. `study_d.py --smoke` with spent runs 822 and 823 as "sealed".
5. Amendment 1 records the head's sha256, its threshold and the harness digests.
6. `make_submissions_d.py` writes the 30 upload files (it refuses while the protocol is a DRAFT).
7. The owner's yes, then submit.

## Time on the testbed

The Robotarium runs experiments 9:00-17:00 US Eastern on weekdays (19:30-03:30 IST). 30 runs are
about 4 hours of testbed time; with other users queued, expect one or two weekday evenings IST.
Study C's 24 runs went in on 28 October and were all back on 29 October.
