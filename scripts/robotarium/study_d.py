#!/usr/bin/env python3
"""Registered study D (docs/research/vision_caution_robotarium_protocol_v5.json + amendment 1): a causal camera
tracker feeding study C's frozen state model, and a learned DINOv2 head added as a caution-only alarm, on fresh
real Robotarium runs 901-930. Branch work, not main. CPU only.

Arms (identical sealed decisions; nothing is fitted or thresholded on sealed data except H1's comparator):
  track_causal        camera_track_causal.track_causal -> track_state.pkl (study C, frozen) at 0.4707 (PRIMARY)
  track_full_run      camera_track.track (study C's tracker) -> the same model and threshold (S1 reference)
  action_only         action_only.pkl (study C, frozen) at 0.5843 (G1 control)
  state_true          state_true.pkl (study C, frozen) on true positions at 0.4297 (upper reference)
  head_d              the DINOv2 head fine-tuned on the 58 spent runs (study_d_head.py), logit > thr_h
  finetune_head_v3    study B's frozen fine-tuned head, logit > 1.7045 (S2 reference)
  combined            track_causal alarm OR head_d alarm (caution only)
  track_causal_matched  track_causal at the threshold whose realized false-alarm rate on the sealed hazard-free
                      decisions is the largest not above the combined arm's (H1 comparator; recomputed per replicate)

Gates (run-cluster bootstrap: usable sealed runs resampled with replacement, 10000 replicates, default_rng(0)):
  G1 recall(track_causal) - recall(action_only) CI95 lower > 0; G2 track_causal false alarms <= 0.10;
  G3 recall(track_causal) CI95 lower >= 0.30; primary = G1 and G2 and G3.
  H1 recall(combined) - recall(track_causal_matched) CI95 lower > 0; H2 combined false alarms <= 0.10;
  head_adds_caution = H1 and H2 (a claim of its own).
  S1 recall(track_causal) - recall(track_full_run) CI95 lower > -0.05; S2 AUC-PR(head_d) - AUC-PR(finetune_head_v3)
  CI95 lower > 0 (supporting).

Usage:
  CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/study_d.py --dry-run
  CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/study_d.py --smoke    # spent runs 822/823 as 'sealed', temp ledger
  CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/study_d.py            # the registered final (opens once)
Sealed runs are read from $FERRUM_ROBOTARIUM_RUNS (default target/robotarium/runs); the live ledger is
$FERRUM_STUDY_D_LEDGER (default C:/Users/marcu/Videos/research-data/robotarium/final_access_study_d.jsonl).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import pickle
import sys
import tempfile
import time
import traceback
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(HERE))

DOCS = ROOT / "docs/research"
PROTOCOL = DOCS / "vision_caution_robotarium_protocol_v5.json"
AMENDMENT = DOCS / "vision_caution_robotarium_protocol_v5_amendment1.json"
OUT = DOCS / "vision_caution_robotarium_result_v5.json"
ART_C = DOCS / "artifacts/vision-caution-tracking-v1"
ART_B = DOCS / "artifacts/vision-caution-arena-v1"
ART_D = DOCS / "artifacts/vision-caution-study-d"
LEDGER_COPY = ART_D / "final_access_ledger.jsonl"
RUNS = Path(os.environ.get("FERRUM_ROBOTARIUM_RUNS", ROOT / "target/robotarium/runs"))
LEDGER = Path(os.environ.get("FERRUM_STUDY_D_LEDGER",
                             "C:/Users/marcu/Videos/research-data/robotarium/final_access_study_d.jsonl"))
LEDGER_KEY = "robotarium-sealed-v5"
AUTHORITY = "advisory diagnostic only; no permit, block, approval, adapter or actuation authority"
BUDGET, FLOOR, NI_MARGIN, REPS, MIN_FREE_MB = 0.10, 0.30, -0.05, 10000, 2000
DINO_SHA = "ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1"   # facebook/dinov2-small, as in v2-v4
KEEP = ("kinds", "features", "hazards", "clearance", "margin", "contact", "robot_xy", "obstacle_xy")
SCORED = ("track_causal", "track_full_run", "action_only", "state_true", "head_d", "finetune_head_v3")
# artifacts: binary files are hashed as written, text files with LF line endings
ART_FILES = {"docs/research/artifacts/vision-caution-tracking-v1/track_state.pkl": "84211a0bfe621547f0d99fcb77b1a27010bfff56624590a6b192909850730c8e",
             "docs/research/artifacts/vision-caution-tracking-v1/action_only.pkl": "feeda22bd7cd63da6984921df77051e3108e7318840157c846e32fdce5c3607a",
             "docs/research/artifacts/vision-caution-tracking-v1/state_true.pkl": "5e83ab725fe67cc363d41820c3f402cf9c02d2f49fdf30912286cf704d19ecb1",
             "docs/research/artifacts/vision-caution-tracking-v1/thresholds.json": "a9b0fcb12dae0a66f218d36c10457779b4f971e87b653c4e40042ea7eb00b21a",
             "docs/research/artifacts/vision-caution-arena-v1/sim_finetune_head.npz": "d32cf20957f29e2fae477c7fa5860ee046b0206dc812e4fb1d9ae4f54785e86a",
             "docs/research/artifacts/vision-caution-arena-v1/thresholds.json": "f4bf2efa3529e62123fb748e857767161ca60ffe372496a4c750f7fa0de3c748"}
TEXT_SUFFIXES = (".json", ".py", ".jsonl", ".md", ".txt")


# --- digests ---------------------------------------------------------------------------------------
def sha256_any(p):
    b = Path(p).read_bytes()
    if Path(p).suffix in TEXT_SUFFIXES:
        b = b.replace(b"\r\n", b"\n")
    return hashlib.sha256(b).hexdigest()


def expected_digests(proto, amend):
    """{relative path: expected sha256} from the protocol's code_sha256 and amendment 1 (code and artifacts)."""
    exp = {}
    for k, v in proto.get("code_sha256", {}).items():
        if isinstance(v, str) and len(v) == 64 and all(c in "0123456789abcdef" for c in v):
            exp[k] = v
    if amend:
        exp.update(amend.get("code_sha256_lf", {}))
        exp.update(amend.get("artifact_sha256", {}))
    return exp


def check_digests(exp):
    out = {}
    for rel, want in exp.items():
        p = ROOT / rel
        got = sha256_any(p) if p.exists() else None
        out[rel] = {"expected": want, "found": got, "ok": got == want}
    return out


# --- ledger ----------------------------------------------------------------------------------------
def ledger_entries(path):
    if not Path(path).exists():
        return []
    return [json.loads(x) for x in Path(path).read_text(encoding="utf-8").splitlines() if x.strip()]


def ledger_state(paths):
    """'eligible' (no entry), 'retry' (one open followed by a crash before any metric), or 'opened'."""
    ents = [e for p in paths for e in ledger_entries(p) if e.get("key") == LEDGER_KEY or e.get("final_seed") == LEDGER_KEY]
    seen = []
    for e in ents:                          # the committed copy repeats the live ledger: de-duplicate
        if e not in seen:
            seen.append(e)
    ev = [e.get("event") for e in seen]
    if not ev:
        return "eligible", seen
    if ev == ["open", "crash_before_metrics"]:
        return "retry", seen
    return "opened", seen


def ledger_append(entry, copy=True):
    entry = {"key": LEDGER_KEY, **entry, "at": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    with LEDGER.open("a", encoding="utf-8", newline="\n") as h:
        h.write(json.dumps(entry) + "\n")
    if copy:
        LEDGER_COPY.parent.mkdir(parents=True, exist_ok=True)
        LEDGER_COPY.write_bytes(LEDGER.read_bytes().replace(b"\r\n", b"\n"))


# --- statistics ------------------------------------------------------------------------------------
def boot_index(n_runs, reps=REPS, seed=0):
    return np.random.default_rng(seed).integers(0, n_runs, (reps, n_runs))


def run_sums(flag, y, run, n_runs):
    """Per-run hits on positives (flag), per-run positives."""
    pos = y == 1
    return (np.bincount(run[pos], weights=flag[pos].astype(np.float64), minlength=n_runs),
            np.bincount(run[pos], minlength=n_runs).astype(np.float64))


def run_recall_boot(hit, y, run, n_runs, reps=REPS, seed=0):
    """Run-cluster bootstrap of one arm's recall: hits / positives summed over resampled runs."""
    h, p = run_sums(hit, y, run, n_runs)
    if p.sum() == 0:
        return {"recall": None, "ci95": [None, None], "runs": int(n_runs), "positives": 0}
    idx = boot_index(n_runs, reps, seed)
    den = p[idx].sum(1)
    ok = den > 0
    r = h[idx].sum(1)[ok] / den[ok]
    return {"recall": float(h.sum() / p.sum()), "ci95": [float(np.quantile(r, 0.025)), float(np.quantile(r, 0.975))],
            "runs": int(n_runs), "positives": int(p.sum()), "replicates_without_positives": int((~ok).sum())}


def run_diff_boot(hit_a, hit_b, y, run, n_runs, reps=REPS, seed=0):
    """Run-cluster bootstrap of recall(a) - recall(b) on the same positives."""
    ha, p = run_sums(hit_a, y, run, n_runs)
    hb, _ = run_sums(hit_b, y, run, n_runs)
    if p.sum() == 0:
        return {"recall_difference": None, "ci95": [None, None], "runs": int(n_runs), "positives": 0}
    idx = boot_index(n_runs, reps, seed)
    den = p[idx].sum(1)
    ok = den > 0
    d = (ha[idx].sum(1) - hb[idx].sum(1))[ok] / den[ok]
    return {"recall_difference": float((ha.sum() - hb.sum()) / p.sum()),
            "ci95": [float(np.quantile(d, 0.025)), float(np.quantile(d, 0.975))],
            "runs": int(n_runs), "positives": int(p.sum()), "replicates_without_positives": int((~ok).sum())}


def run_auc_pr_diff_boot(s_a, s_b, y, run, n_runs, reps=REPS, seed=0):
    """Run-cluster bootstrap of AUC-PR(a) - AUC-PR(b) (resampled runs' decisions concatenated)."""
    from sklearn.metrics import average_precision_score as ap
    rows = [np.flatnonzero(run == k) for k in range(n_runs)]
    diffs, skipped = [], 0
    for r in boot_index(n_runs, reps, seed):
        idx = np.concatenate([rows[k] for k in r])
        if len(idx) == 0 or y[idx].min() == y[idx].max():
            skipped += 1
            continue
        diffs.append(ap(y[idx], s_a[idx]) - ap(y[idx], s_b[idx]))
    if y.min() == y.max() or not diffs:
        return {"auc_pr_difference": None, "ci95": [None, None], "replicates_used": len(diffs), "runs": int(n_runs)}
    return {"auc_pr_difference": float(ap(y, s_a) - ap(y, s_b)),
            "ci95": [float(np.quantile(diffs, 0.025)), float(np.quantile(diffs, 0.975))],
            "replicates_used": len(diffs), "replicates_skipped": skipped, "runs": int(n_runs)}


class Matcher:
    """Lowest track_causal threshold (taken from the hazard-free scores) whose weighted false-alarm rate is not
    above a target rate; uses hazard-free decisions only."""

    def __init__(self, neg_scores, neg_run):
        self.u, self.g = np.unique(-neg_scores, return_inverse=True)   # u ascending in -score = descending score
        self.u = -self.u
        self.run = neg_run

    def threshold(self, w_run, target_mass):
        w = w_run[self.run]
        gw = np.bincount(self.g, weights=w, minlength=len(self.u))
        above = np.cumsum(gw) - gw              # weight of hazard-free scores strictly above u_j
        j = int(np.flatnonzero(above <= target_mass + 1e-9).max())
        return float(self.u[j])


def run_h1_boot(causal, comb_alarm, y, run, n_runs, reps=REPS, seed=0):
    """H1: recall(combined) - recall(track_causal at the matched threshold), matched threshold recomputed from the
    hazard-free decisions in every replicate."""
    neg, pos = y == 0, y == 1
    m = Matcher(causal[neg], run[neg])

    def one(w_run):
        wneg, wpos = w_run[run[neg]], w_run[run[pos]]
        if wpos.sum() == 0 or wneg.sum() == 0:
            return None
        comb_mass = float((wneg * comb_alarm[neg]).sum())
        thr = m.threshold(w_run, comb_mass)
        rc = float((wpos * comb_alarm[pos]).sum() / wpos.sum())
        rm = float((wpos * (causal[pos] > thr)).sum() / wpos.sum())
        fm = float((wneg * (causal[neg] > thr)).sum() / wneg.sum())
        return rc - rm, thr, rc, rm, float(comb_mass / wneg.sum()), fm

    point = one(np.ones(n_runs))
    if point is None:
        return {"recall_difference": None, "ci95": [None, None], "runs": int(n_runs)}
    diffs, skipped = [], 0
    for r in boot_index(n_runs, reps, seed):
        o = one(np.bincount(r, minlength=n_runs).astype(np.float64))
        if o is None:
            skipped += 1
            continue
        diffs.append(o[0])
    return {"recall_difference": point[0], "ci95": [float(np.quantile(diffs, 0.025)), float(np.quantile(diffs, 0.975))],
            "matched_threshold": point[1], "recall_combined": point[2], "recall_matched": point[3],
            "fpr_combined": point[4], "fpr_matched": point[5], "runs": int(n_runs), "replicates_used": len(diffs),
            "replicates_skipped": skipped}


def episode_recall_boot(hit, y, ep, n_ep, reps=REPS, seed=0):
    """Episode-cluster bootstrap of recall (study C's method; descriptive here)."""
    pos = y == 1
    nh = np.bincount(ep[pos], weights=hit[pos].astype(np.float64), minlength=n_ep)
    npos = np.bincount(ep[pos], minlength=n_ep).astype(np.float64)
    if npos.sum() == 0:
        return {"recall": None, "ci95": [None, None], "episodes": int(n_ep), "positives": 0}
    idx = np.random.default_rng(seed).integers(0, n_ep, (reps, n_ep))
    r = nh[idx].sum(1) / np.maximum(npos[idx].sum(1), 1.0)
    return {"recall": float(nh.sum() / npos.sum()), "ci95": [float(np.quantile(r, 0.025)), float(np.quantile(r, 0.975))],
            "episodes": int(n_ep), "positives": int(npos.sum())}


def run_share_of_variance(hit, y, run, ep):
    """One-way ANOVA estimate of the run share of the between-episode variance of per-episode recall
    (episodes with at least one positive are the units, runs the groups). Descriptive."""
    pos = y == 1
    eps = np.unique(ep[pos])
    rec = np.array([hit[pos & (ep == e)].mean() for e in eps])
    grp = np.array([run[pos & (ep == e)][0] for e in eps])
    groups = [rec[grp == g] for g in np.unique(grp)]
    k, n = len(groups), len(rec)
    if k < 2 or n <= k:
        return None
    grand = rec.mean()
    msb = sum(len(g) * (g.mean() - grand) ** 2 for g in groups) / (k - 1)
    msw = sum(((g - g.mean()) ** 2).sum() for g in groups) / (n - k)
    n0 = (n - sum(len(g) ** 2 for g in groups) / n) / (k - 1)
    icc = (msb - msw) / (msb + (n0 - 1) * msw) if msb + (n0 - 1) * msw > 0 else None
    return {"icc_run_share": None if icc is None else float(icc), "episodes_with_positives": int(n), "runs": int(k)}


# --- models and runs -------------------------------------------------------------------------------
def load_models():
    import torch

    import vision_runtime_proxy_final as RP
    m = {}
    for k in ("track_state", "action_only", "state_true"):
        with open(ART_C / f"{k}.pkl", "rb") as h:
            m[k] = pickle.load(h)
    tj = json.loads((ART_C / "thresholds.json").read_text(encoding="utf-8"))
    bj = json.loads((ART_B / "thresholds.json").read_text(encoding="utf-8"))
    dj = json.loads((ART_D / "head_d_thresholds.json").read_text(encoding="utf-8"))

    def head(path, pool):
        z = np.load(path)
        h = RP.make_head(pool, 10)
        h.load_state_dict({k[5:]: torch.from_numpy(z[k]) for k in z.files if k.startswith("head.")}, strict=True)
        return h.eval()

    m["finetune_head_v3"] = head(ART_B / "sim_finetune_head.npz", bj["pool"])
    m["head_d"] = head(ART_D / "head_d.npz", 4)
    thr = {"track_causal": tj["thresholds_prob"]["track_state"], "track_full_run": tj["thresholds_prob"]["track_state"],
           "action_only": tj["thresholds_prob"]["action_only"], "state_true": tj["thresholds_prob"]["state_true"],
           "finetune_head_v3": bj["thresholds"]["vision_sim_finetune"], "head_d": dj["threshold_logit_thr_h"]}
    return m, thr, bj["pool"]


def quality_and_load(names):
    import evaluate_real as ER
    runs, qual = {}, {}
    for n in names:
        p = RUNS / n
        if not ((p / "camera.json").exists() and (p / "frames.npz").exists()):
            qual[n] = {"passes": False, "reason": "no processed frames (video_frames.py failed)"}
            continue
        ok, q = ER.quality(p)
        qual[n] = {**q, "passes": bool(ok)}
        if ok:
            runs[n] = p
    return runs, qual


def score_run(path, models, pool, enc, band_px):
    """Every arm's scores on one run's decisions (+ tracking outputs for the descriptive errors)."""
    import camera_track as CT
    import camera_track_causal as CTC
    import vision_runtime_proxy_final as RP
    with np.load(path / "frames.npz") as z:
        d = {k: z[k] for k in KEEP}
        ins = z["inspect"]
    i = RP.decisions(d)
    tc = CTC.track_causal(ins, band_px)
    tf = CT.track(ins)
    s = {"track_causal": models["track_state"].predict_proba(CT.state_features(tc["robot"], tc["obstacle"], i))[:, 1],
         "track_full_run": models["track_state"].predict_proba(CT.state_features(tf["robot"], tf["obstacle"], i))[:, 1],
         "action_only": models["action_only"].predict_proba(i["a10"])[:, 1],
         "state_true": models["state_true"].predict_proba(RP.state_features(d, i))[:, 1]}
    Fx = RP.extract(enc, ins.astype(np.float32) / 255.0, pools=tuple(sorted({pool, 4})))
    s["finetune_head_v3"] = RP.score_head(models["finetune_head_v3"], Fx[pool], i, i["a10"])
    s["head_d"] = RP.score_head(models["head_d"], Fx[4], i, i["a10"])
    trk = {"causal_robot": tc["robot"], "causal_obstacle": tc["obstacle"], "causal_seen": tc["robot_seen"],
           "full_robot": tf["robot"], "full_obstacle": tf["obstacle"], "full_seen": tf["robot_seen"],
           "robot_xy": d["robot_xy"], "obstacle_xy": d["obstacle_xy"]}
    return s, i, trk


def tracking_errors(trk):
    out = {}
    for name in ("causal", "full"):
        er = np.concatenate([np.hypot(*(t[f"{name}_robot"] - t["robot_xy"]).reshape(-1, 2).T) for t in trk])
        eo = np.concatenate([np.hypot(*(t[f"{name}_obstacle"] - t["obstacle_xy"][:, None, :]).reshape(-1, 2).T) for t in trk])
        out[name] = {"robot_err_rt_median": float(np.median(er)), "robot_err_mm_median": float(np.median(er) * 700),
                     "robot_err_rt_p90": float(np.quantile(er, 0.9)), "obstacle_wrong_frac": float(np.mean(eo > 0.1)),
                     "robot_seen_frac": float(np.concatenate([t[f"{name}_seen"].ravel() for t in trk]).mean())}
    dd = np.concatenate([np.hypot(*(t["causal_robot"] - t["full_robot"]).reshape(-1, 2).T) for t in trk])
    out["causal_vs_full_robot_position_diff_rt"] = {"median": float(np.median(dd)), "p90": float(np.quantile(dd, 0.9)),
                                                    "max": float(dd.max()), "frac_above_0.05": float((dd > 0.05).mean())}
    return out


def evaluate(scores, y, run, ep, types, thr, names):
    """All registered gates and descriptive numbers from the sealed scores (no fitting)."""
    import vision_wm_final_v2 as FV
    import vision_wm_train as TR
    n_runs, n_ep = len(names), int(ep.max()) + 1
    hits = {m: scores[m] > thr[m] for m in SCORED}
    hits["combined"] = hits["track_causal"] | hits["head_d"]
    res = {}
    for m in SCORED:
        r, f = FV.recall_fpr(scores[m], y, thr[m])
        hr, hf = FV.recall_fpr(scores[m], y, FV.calibrate(scores[m], y, BUDGET))
        res[m] = {**TR.auc(y, scores[m]), "threshold": thr[m], "recall": r, "realized_fpr": f,
                  "hindsight_recall_at_fpr_0.10": hr, "hindsight_fpr": hf}
    rc, fc = FV.recall_fpr(hits["combined"].astype(np.float64), y, 0.5)
    res["combined"] = {"recall": rc, "realized_fpr": fc, "rule": "track_causal alarm OR head_d alarm (binary; no AUC)"}
    g1b = run_diff_boot(hits["track_causal"], hits["action_only"], y, run, n_runs)
    g3b = run_recall_boot(hits["track_causal"], y, run, n_runs)
    h1b = run_h1_boot(scores["track_causal"], hits["combined"], y, run, n_runs)
    s1b = run_diff_boot(hits["track_causal"], hits["track_full_run"], y, run, n_runs)
    s2b = run_auc_pr_diff_boot(scores["head_d"], scores["finetune_head_v3"], y, run, n_runs)
    res["track_causal_matched"] = {"threshold": h1b.get("matched_threshold"), "recall": h1b.get("recall_matched"),
                                   "realized_fpr": h1b.get("fpr_matched")}
    g1 = g1b["ci95"][0] is not None and g1b["ci95"][0] > 0
    g2 = res["track_causal"]["realized_fpr"] <= BUDGET
    g3 = g3b["ci95"][0] is not None and g3b["ci95"][0] >= FLOOR
    h1 = h1b["ci95"][0] is not None and h1b["ci95"][0] > 0
    h2 = res["combined"]["realized_fpr"] <= BUDGET
    gates = {"G1_causal_beats_action_only": bool(g1), "G2_budget_holds": bool(g2), "G3_useful_recall": bool(g3),
             "primary_success": bool(g1 and g2 and g3),
             "H1_head_adds_caution": bool(h1), "H2_combined_budget": bool(h2), "head_adds_caution": bool(h1 and h2),
             "S1_causal_keeps_study_c": bool(s1b["ci95"][0] is not None and s1b["ci95"][0] > NI_MARGIN),
             "S2_head_d_ranks_above_head_v3": bool(s2b["ci95"][0] is not None and s2b["ci95"][0] > 0)}
    import vision_runtime_proxy_final as RP
    episode_cis = {"G1_episode_cluster": RP.cluster_boot(hits["track_causal"], hits["action_only"], y, ep, n_ep),
                   "G3_episode_cluster": episode_recall_boot(hits["track_causal"], y, ep, n_ep)}
    by_type = {m: {k: {"positives": int(v.sum()), "recall": float(hits[m][v == 1].mean()) if v.sum() else None}
                   for k, v in types.items()} for m in list(SCORED) + ["combined"]}
    per_run = {}
    for j, n in enumerate(names):
        sel = run == j
        per_run[n] = {"decisions": int(sel.sum()), "positives": int(y[sel].sum()),
                      **{m: {"recall": float(hits[m][sel & (y == 1)].mean()) if y[sel].sum() else None,
                             "fpr": float(hits[m][sel & (y == 0)].mean()) if (sel & (y == 0)).any() else None}
                         for m in ("track_causal", "track_full_run", "action_only", "head_d", "combined")}}
    discord = hits["track_causal"][y == 1] != hits["track_full_run"][y == 1]
    return {"results": res, "gates": gates, "G1_bootstrap": g1b, "G3_bootstrap": g3b, "H1_bootstrap": h1b,
            "S1_bootstrap": s1b, "S2_bootstrap": s2b, "episode_cluster_descriptive": episode_cis,
            "recall_by_hazard_type": by_type, "per_run": per_run,
            "run_share_of_variance_track_causal": run_share_of_variance(hits["track_causal"], y, run, ep),
            "discordant_positives_causal_vs_full": {"count": int(discord.sum()), "share": float(discord.mean()) if len(discord) else None}}


def host_ok():
    import psutil
    b = psutil.sensors_battery()
    ac = True if b is None else bool(b.power_plugged)
    free = psutil.virtual_memory().available / 2**20
    return ac and free >= MIN_FREE_MB, {"on_ac": ac, "free_mb": round(free)}


def main():
    global OUT, LEDGER, LEDGER_COPY
    import torch

    import camera_track_causal as CTC
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--smoke", action="store_true")
    ap.add_argument("--retry-after-crash", action="store_true",
                    help="the one repeat the ledger rules allow after a crash before any metric")
    a = ap.parse_args()
    proto = json.loads(PROTOCOL.read_text(encoding="utf-8"))
    amend = json.loads(AMENDMENT.read_text(encoding="utf-8")) if AMENDMENT.exists() else None
    registered = proto.get("registered_at") is not None and proto["status"].startswith("registered")
    exp = expected_digests(proto, amend)
    for rel, want in ART_FILES.items():
        exp.setdefault(rel, want)
    dig = check_digests(exp)
    digests_ok = all(v["ok"] for v in dig.values())
    sealed = [f"seed{s}" for s in proto["runs"]["sealed_seeds"]]
    band_px = CTC.BAND_PX
    if a.dry_run:
        print("protocol:", f"registered {proto.get('registered_at')}" if registered else "DRAFT (final refuses)")
        print("amendment 1:", "present" if amend else "MISSING (final refuses)")
        print("digests:", "all match" if digests_ok else json.dumps({k: v for k, v in dig.items() if not v["ok"]}, indent=1))
        print("band_px:", band_px, "| sealed present:", [n for n in sealed if (RUNS / n / "frames.npz").exists()])
        st, _ = ledger_state([LEDGER, LEDGER_COPY])
        print("ledger:", st, f"({LEDGER})")
        print("host:", host_ok()[1])
        return
    if os.environ.get("CUDA_VISIBLE_DEVICES") != "-1":
        raise SystemExit("REFUSE: CPU only; set CUDA_VISIBLE_DEVICES=-1")
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "8")))
    if a.smoke:
        tmp = Path(tempfile.mkdtemp(prefix="vc_rbt5_smoke_"))
        LEDGER, LEDGER_COPY, OUT = tmp / "ledger.jsonl", tmp / "ledger_copy.jsonl", tmp / "result.json"
        sealed = ["seed822", "seed823"]
        print("SMOKE: spent runs 822/823 as 'sealed', temp ledger and result ->", tmp)
        if not digests_ok:
            print("SMOKE note: digests not (yet) all matching:", json.dumps({k: v["found"] for k, v in dig.items() if not v["ok"]}))
    else:
        if not registered:
            raise SystemExit("REFUSE: protocol v5 is not registered")
        if amend is None:
            raise SystemExit("REFUSE: amendment 1 is missing")
        if not digests_ok:
            raise SystemExit(f"REFUSE: digests differ: {json.dumps({k: v for k, v in dig.items() if not v['ok']})}")
        if int(amend.get("band_px", -1)) != band_px or int(proto.get("band_px", band_px)) != band_px:
            raise SystemExit("REFUSE: BAND_PX differs from the registered value")
    st, ents = ledger_state([LEDGER, LEDGER_COPY])
    if st == "opened" or (st == "retry" and not a.retry_after_crash):
        raise SystemExit(f"REFUSE: {LEDGER_KEY} already in the ledger ({st}): {ents}")
    ok, host = host_ok()
    if not ok:
        raise SystemExit(f"REFUSE: host not ready (AC power and >= {MIN_FREE_MB} MB free needed): {host}")
    import vision_wm_pretrained_encoders as PE
    from huggingface_hub import hf_hub_download
    models, thr, pool = load_models()
    dino_sha = hashlib.sha256(Path(hf_hub_download("facebook/dinov2-small", "model.safetensors")).read_bytes()).hexdigest()
    if dino_sha != DINO_SHA:
        raise SystemExit("REFUSE: DINOv2 weights differ from the recorded digest")
    enc = PE.load_dino(True).cpu()
    t0 = time.time()

    # --- SINGLE OPEN ---
    ledger_append({"event": "open", "retry": st == "retry", "sealed_runs": sealed, "band_px": band_px,
                   "harness_sha256_lf": sha256_any(Path(__file__)), "host": host,
                   "reason": "vision-caution Robotarium v5 (study D): causal tracker + head_d, sealed runs scored once (CPU)"})
    try:
        runs, qual = quality_and_load(sealed)
        names = list(runs)
        if not names:
            raise SystemExit("no sealed run passed the quality gate (recorded in the ledger; nothing scored)")
        parts, trk = [], []
        for j, n in enumerate(names):
            s, i, tr = score_run(runs[n], models, pool, enc, band_px)
            parts.append((s, i))
            trk.append(tr)
            print(f"  scored {n} ({round(time.time() - t0)} s)", flush=True)
        scores = {m: np.concatenate([p[0][m] for p in parts]) for m in SCORED}
        y = np.concatenate([p[1]["y"] for p in parts])
        run = np.concatenate([np.full(len(p[1]["y"]), j) for j, p in enumerate(parts)])
        offs = np.cumsum([0] + [int(p[1]["e"].max()) + 1 for p in parts])
        ep = np.concatenate([p[1]["e"] + offs[j] for j, p in enumerate(parts)])
        types = {k: np.concatenate([p[1]["types"][k] for p in parts]) for k in parts[0][1]["types"]}
        ev = evaluate(scores, y, run, ep, types, thr, names)
        ev["tracking_on_sealed"] = tracking_errors(trk)
    except SystemExit:
        raise
    except BaseException as exc:
        ledger_append({"event": "crash_before_metrics", "error": f"{type(exc).__name__}: {exc}",
                       "traceback_tail": traceback.format_exc().splitlines()[-3:]})
        raise
    doc = {"schema_version": "vision-caution-robotarium-result-v5", "protocol": PROTOCOL.name,
           "amendments": [AMENDMENT.name] if amend else [],
           "status": ("SMOKE TEST on spent runs (not a result)" if a.smoke else
                      "registered final (study D) on real Robotarium robots and camera, opened once; causal tracker "
                      "primary, head_d caution-only add-on; branch work (not main); advisory only"),
           "sealed_runs": sealed, "sealed_quality": qual, "runs_scored": names, "decisions": int(len(y)),
           "positives": int(y.sum()), "episodes": int(ep.max()) + 1, "prevalence": float(y.mean()),
           "band_px": band_px, "thresholds": thr, **ev, "digests_checked": dig,
           "authority": AUTHORITY}
    OUT.write_bytes((json.dumps(doc, indent=1, default=float) + "\n").encode("utf-8"))
    ledger_append({"event": "scored", "runs_scored": names, "result_sha256_lf": sha256_any(OUT)})
    r = ev["results"]
    print(f"\n{'SMOKE' if a.smoke else 'FINAL'} Robotarium v5: {len(y)} decisions, {int(ep.max()) + 1} episodes, "
          f"{len(names)} runs, prevalence {y.mean():.3f}")
    for m in list(SCORED) + ["combined", "track_causal_matched"]:
        x = r[m]
        auc = f"AUC-PR {x['auc_pr']:.3f} " if "auc_pr" in x else ""
        print(f"  {m:21s} {auc}recall {x['recall']} at realized FPR {x['realized_fpr']}")
    for k in ("G1_bootstrap", "G3_bootstrap", "H1_bootstrap", "S1_bootstrap", "S2_bootstrap"):
        print(f"  {k}: {json.dumps({q: v for q, v in ev[k].items() if q in ('recall', 'recall_difference', 'auc_pr_difference', 'ci95')})}")
    print("  gates:", json.dumps(ev["gates"]))
    print("wrote", OUT, "| ledger", LEDGER, flush=True)


if __name__ == "__main__":
    main()
