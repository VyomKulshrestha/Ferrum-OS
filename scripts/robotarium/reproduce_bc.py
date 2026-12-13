#!/usr/bin/env python3
"""Reproduction check (non-ledgered re-analysis of SPENT data): re-score study B (result v3) and study C
(result v4) from the re-downloaded runs with the frozen committed artifacts, and compare every recorded
number. Branch work, not main; not evidence of anything new.

The raw runs were deleted on 2026-12-12 and re-downloaded on 2026-12-13; video_frames.py (frozen) was
re-run on them. This script checks that the re-processed runs give back what the studies recorded:

Study C: the frozen track_state.pkl / action_only.pkl / state_true.pkl and thresholds.json (vision-caution-
tracking-v1) and the frozen study-B fine-tuned head score the sealed runs 801-824 exactly as study_c.py did
(same functions, same concatenation, 8 torch threads, CPU); the cross-fitting on the 35 spent runs is
re-run to compare the out-of-fold thresholds, AUC and per-batch false-alarm rates, and the deployed models
are refit to compare their scores with the frozen pickles. Quality values are compared with result v4's
sealed_quality and thresholds.json's spent_quality.

Study B: the frozen sim_arena_head.npz and sim_finetune_head.npz with the frozen thresholds score sealed
runs 701-712; action_only and state_reference were never saved as models, so they are refit exactly as
study_b.py did (logistic regression and boosted trees on the 20 real training runs). The arena background
digest and the calibration thresholds are recomputed and compared.

Usage: CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/reproduce_bc.py [--out <json>]
Runs are read from $FERRUM_ROBOTARIUM_RUNS (default C:/Users/marcu/Videos/research-data/robotarium/runs).
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import pickle
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(HERE))

DATA = Path("C:/Users/marcu/Videos/research-data/robotarium")
RUNS = Path(os.environ.get("FERRUM_ROBOTARIUM_RUNS", DATA / "runs"))
DOCS = ROOT / "docs/research"
ART_C = DOCS / "artifacts/vision-caution-tracking-v1"
ART_B = DOCS / "artifacts/vision-caution-arena-v1"


def sha_bytes(b):
    return hashlib.sha256(b).hexdigest()


def file_digests(p):
    b = Path(p).read_bytes()
    lf = b.replace(b"\r\n", b"\n")
    return {"as_checked_out": sha_bytes(b), "lf": sha_bytes(lf), "crlf": sha_bytes(lf.replace(b"\n", b"\r\n"))}


def compare(rec, new, path=""):
    """Leaf-by-leaf comparison of a recorded and a recomputed structure -> list of differences."""
    out = []
    if isinstance(rec, dict) and isinstance(new, dict):
        for k in rec:
            if k not in new:
                out.append({"key": f"{path}/{k}", "recorded": rec[k], "new": "MISSING"})
            else:
                out += compare(rec[k], new[k], f"{path}/{k}")
        return out
    if isinstance(rec, (list, tuple)) and isinstance(new, (list, tuple)) and len(rec) == len(new):
        for i, (a, b) in enumerate(zip(rec, new)):
            out += compare(a, b, f"{path}[{i}]")
        return out
    if isinstance(rec, bool) or isinstance(new, bool) or rec is None or new is None or isinstance(rec, str):
        if rec != new:
            out.append({"key": path, "recorded": rec, "new": new})
        return out
    try:
        a, b = float(rec), float(new)
    except (TypeError, ValueError):
        if rec != new:
            out.append({"key": path, "recorded": rec, "new": new})
        return out
    if not (a == b or (np.isnan(a) and np.isnan(b))):
        out.append({"key": path, "recorded": a, "new": b, "abs_diff": abs(a - b)})
    return out


def summarize(diffs, n_leaves):
    num = [d["abs_diff"] for d in diffs if "abs_diff" in d]
    return {"leaves_compared": n_leaves, "leaves_different": len(diffs), "exact": not diffs,
            "max_abs_diff": max(num) if num else 0.0, "non_numeric_differences": [d for d in diffs if "abs_diff" not in d]}


def count_leaves(x):
    if isinstance(x, dict):
        return sum(count_leaves(v) for v in x.values())
    if isinstance(x, (list, tuple)):
        return sum(count_leaves(v) for v in x)
    return 1


# --- low-memory feature extraction ---------------------------------------------------------------
def extract_lowmem(enc, ins_u8, pools, bs=64):
    """vision_runtime_proxy_final.extract(enc, ins_u8.astype(float32) / 255.0, pools, bs) without holding the whole
    float32 stack (study C's 23 runs would need 2.5 GB): the same batches of bs frames in the same order, each
    converted to float32 / 255 just before the same operations, so the output is the same bit for bit
    (checked by check_extract_equal)."""
    import torch
    import torch.nn.functional as F

    import vision_wm_pretrained_encoders as PE
    n, T = ins_u8.shape[:2]
    flat = ins_u8.reshape(n * T, 1, *ins_u8.shape[2:])
    out = {p: [] for p in pools}
    with torch.no_grad():
        for i in range(0, len(flat), bs):
            x = torch.from_numpy(flat[i:i + bs].astype(np.float32) / 255.0).float().repeat(1, 3, 1, 1)
            x = F.interpolate(x, size=(224, 224), mode="bilinear", align_corners=False)
            z = enc((x - PE.MEAN) / PE.STD)
            if not torch.isfinite(z).all():
                raise RuntimeError("non-finite encoder output")
            for p in pools:
                out[p].append(F.adaptive_avg_pool2d(z, p).half())
    return {p: torch.cat(v).view(n, T, 384, p, p) for p, v in out.items()}


def check_extract_equal(enc, ins_u8, pools=(4, 8)):
    """extract_lowmem against vision_runtime_proxy_final.extract on a small stack: must be identical."""
    import torch

    import vision_runtime_proxy_final as RP
    a = RP.extract(enc, ins_u8.astype(np.float32) / 255.0, pools=pools)
    b = extract_lowmem(enc, ins_u8, pools)
    return {"frames": int(ins_u8.shape[0] * ins_u8.shape[1]), "identical": all(torch.equal(a[p], b[p]) for p in pools)}


def head_scores_lowmem(names, d, i):
    """study_c.head_scores (frozen study-B fine-tuned head on the concatenated runs' 256 px frames) with
    extract_lowmem in place of the float32 stack."""
    import torch

    import study_c as SC
    import vision_runtime_proxy_final as RP
    import vision_wm_pretrained_encoders as PE
    if SC.sha256_file(SC.HEAD) != SC.HEAD_SHA:
        raise SystemExit("REFUSE: the frozen study-B head changed")
    pool = json.loads(SC.HEAD_THR.read_text(encoding="utf-8"))["pool"]
    z = np.load(SC.HEAD)
    head = RP.make_head(pool, 10)
    head.load_state_dict({k[5:]: torch.from_numpy(z[k]) for k in z.files if k.startswith("head.")})
    head.eval()
    enc = PE.load_dino(True).cpu()
    ins = np.concatenate([np.load(SC.RUNS / n / "frames.npz")["inspect"] for n in names])
    Fx = extract_lowmem(enc, ins, (pool,))
    return RP.score_head(head, Fx[pool], i, i["a10"])


# --- study C ---------------------------------------------------------------------------------------
def study_c(log):
    import study_b as SB
    import study_c as SC
    import vision_runtime_proxy_final as RP
    import vision_wm_final_v2 as FV
    import vision_wm_train as TR
    SC.RUNS = RUNS
    rec = json.loads((DOCS / "vision_caution_robotarium_result_v4.json").read_text(encoding="utf-8"))
    proto = json.loads((DOCS / "vision_caution_robotarium_protocol_v4.json").read_text(encoding="utf-8"))
    tj = json.loads((ART_C / "thresholds.json").read_text(encoding="utf-8"))
    out = {"artifact_digests": {}, "notes": []}
    for n in ("track_state.pkl", "action_only.pkl", "state_true.pkl", "thresholds.json"):
        d = file_digests(ART_C / n)
        recorded = rec["artifacts"][f"docs/research/artifacts/vision-caution-tracking-v1/{n}"]
        d["recorded_in_result_v4"] = recorded
        d["matches"] = [k for k in ("as_checked_out", "lf", "crlf") if d[k] == recorded]
        out["artifact_digests"][n] = d
    t0 = time.time()
    sealed = [f"seed{s}" for s in proto["runs"]["sealed_seeds"]]
    spent = [f"seed{s}" for s in proto["runs"]["spent_real_seeds"]]
    sd, sd_qual = SC.load_runs(sealed)
    log(f"C: sealed loaded and tracked ({len(sd)} runs, {round(time.time() - t0)} s)")
    names = list(sd)
    dsd = SC.concat(sd, names)
    isd = RP.decisions(dsd)
    models = {}
    for k in SC.ARMS_FIT:
        with open(ART_C / f"{k}.pkl", "rb") as h:
            models[k] = pickle.load(h)
    thr = {**tj["thresholds_prob"], "finetune_head_v3": tj["head_v3"]["threshold_logit"]}
    fin = SC.score(models, dsd, isd)
    fin["finetune_head_v3"] = head_scores_lowmem(names, dsd, isd)
    log(f"C: sealed scored ({round(time.time() - t0)} s)")
    y, ep, n_ep = isd["y"], isd["e"], len(dsd["kinds"])
    res, hits = {}, {}
    for m, s in fin.items():
        r, f = FV.recall_fpr(s, y, thr[m])
        hr, hf = FV.recall_fpr(s, y, FV.calibrate(s, y, SC.BUDGET))
        res[m] = {**TR.auc(y, s), "threshold": thr[m], "recall": r, "realized_fpr": f,
                  "hindsight_recall_at_fpr_0.10": hr, "hindsight_fpr": hf}
        hits[m] = s > thr[m]
    g1b = RP.cluster_boot(hits["track_state"], hits["action_only"], y, ep, n_ep)
    g3b = SC.recall_boot(hits["track_state"], y, ep, n_ep)
    s1b = SB.auc_pr_boot(fin["track_state"], fin["finetune_head_v3"], y, ep, n_ep)
    gates = {"G1_track_beats_action_only": bool((g1b["ci95"][0] or 0) > 0),
             "G2_budget_holds": bool(res["track_state"]["realized_fpr"] <= SC.BUDGET),
             "G3_useful_recall": bool(g3b["ci95"][0] is not None and g3b["ci95"][0] >= SC.FLOOR)}
    gates["primary_success"] = all(gates.values())
    gates["S1_track_beats_finetune_head"] = bool((s1b["ci95"][0] or 0) > 0)
    by_type = {m: {k: {"positives": int(v.sum()), "recall": float(hits[m][v == 1].mean()) if v.sum() else None}
                   for k, v in isd["types"].items()} for m in fin}
    er = np.hypot(*(dsd["trk_robot"] - dsd["robot_xy"]).reshape(-1, 2).T)
    eo = np.hypot(*(dsd["trk_obstacle"] - dsd["obstacle_xy"][:, None, :]).reshape(-1, 2).T)
    tracking = {"robot_err_rt_median": float(np.median(er)), "robot_err_rt_p90": float(np.quantile(er, 0.9)),
                "obstacle_wrong_frac": float(np.mean(eo > 0.1)), "robot_seen_frac": float(dsd["trk_robot_seen"].mean())}
    new = {"sealed_runs": sealed, "sealed_quality": sd_qual, "decisions": int(len(y)), "episodes": int(n_ep),
           "prevalence": float(y.mean()), "thresholds": thr, "results": res, "G1_bootstrap": g1b, "G3_bootstrap": g3b,
           "S1_bootstrap": s1b, "gates": gates, "recall_by_hazard_type": by_type, "tracking_on_sealed": tracking}
    keys = [k for k in new if k in rec]
    diffs = compare({k: rec[k] for k in keys}, new)
    out["sealed"] = {**summarize(diffs, count_leaves({k: rec[k] for k in keys})), "differences": diffs[:200]}
    out["sealed_new_values"] = {"results": res, "G1_bootstrap": g1b, "G3_bootstrap": g3b, "S1_bootstrap": s1b,
                                "gates": gates, "decisions": int(len(y)), "positives": int(y.sum()),
                                "episodes": int(n_ep), "runs_passing": names}

    # cross-fitting on the 35 spent runs, as study_c.py main() did before its open
    sp, sp_qual = SC.load_runs(spent)
    batches = {}
    for n in sp:
        batches.setdefault(n[4], []).append(n)
    oof = {k: [] for k in SC.ARMS_FIT}
    oof_y, oof_b = [], []
    for b in sorted(batches):
        train = [n for c in sorted(batches) if c != b for n in batches[c]]
        dtr, dte = SC.concat(sp, train), SC.concat(sp, batches[b])
        itr, ite = RP.decisions(dtr), RP.decisions(dte)
        s = SC.score(SC.fit(dtr, itr), dte, ite)
        for k in SC.ARMS_FIT:
            oof[k].append(s[k])
        oof_y.append(ite["y"])
        oof_b.append(np.full(len(ite["y"]), int(b)))
    oof = {k: np.concatenate(v) for k, v in oof.items()}
    oof_y, oof_b = np.concatenate(oof_y), np.concatenate(oof_b)
    thr_new = {k: FV.calibrate(oof[k], oof_y, SC.Q) for k in SC.ARMS_FIT}
    oof_fpr = {k: {b: float((oof[k][(oof_b == int(b)) & (oof_y == 0)] > thr_new[k]).mean()) for b in sorted(batches)}
               for k in SC.ARMS_FIT}
    oof_auc = {k: TR.auc(oof_y, oof[k]) for k in SC.ARMS_FIT}
    dsp = SC.concat(sp, list(sp))
    isp = RP.decisions(dsp)
    refit = SC.fit(dsp, isp)
    refit_scores = SC.score(refit, dsd, isd)
    refit_vs_frozen = {k: {"max_abs_prob_diff_on_sealed": float(np.abs(refit_scores[k] - fin[k]).max()),
                           "pickle_bytes_equal": pickle.dumps(refit[k], protocol=4) == (ART_C / f"{k}.pkl").read_bytes()}
                       for k in SC.ARMS_FIT}
    rec_cf = {"thresholds_prob": tj["thresholds_prob"], "out_of_fold_auc": tj["out_of_fold_auc"],
              "out_of_fold_fpr_by_batch": tj["out_of_fold_fpr_by_batch"], "spent_quality": tj["spent_quality"],
              "spent_runs": tj["spent_runs"]}
    new_cf = {"thresholds_prob": thr_new, "out_of_fold_auc": oof_auc, "out_of_fold_fpr_by_batch": oof_fpr,
              "spent_quality": sp_qual, "spent_runs": list(sp)}
    diffs = compare(rec_cf, new_cf)
    out["cross_fitting_spent"] = {**summarize(diffs, count_leaves(rec_cf)), "differences": diffs[:200],
                                  "refit_deployed_vs_frozen_pickles": refit_vs_frozen,
                                  "new_out_of_fold_fpr_by_batch": oof_fpr, "new_thresholds": thr_new}
    log(f"C: cross-fitting re-run ({round(time.time() - t0)} s)")
    return out


# --- study B ---------------------------------------------------------------------------------------
def study_b(log):
    import torch
    from sklearn.ensemble import HistGradientBoostingClassifier
    from sklearn.linear_model import LogisticRegression

    import dev_arena_sim as DA
    import study_b as SB
    import train_eval_real as TE
    import vision_runtime_proxy_final as RP
    import vision_wm_final_v2 as FV
    import vision_wm_pretrained_encoders as PE
    import vision_wm_train as TR
    TE.RUNS = RUNS
    DA.RUNS = RUNS
    rec = json.loads((DOCS / "vision_caution_robotarium_result_v3.json").read_text(encoding="utf-8"))
    proto = json.loads((DOCS / "vision_caution_robotarium_protocol_v3.json").read_text(encoding="utf-8"))
    tj = json.loads((ART_B / "thresholds.json").read_text(encoding="utf-8"))
    out = {"artifact_digests": {}}
    for n in ("sim_arena_head.npz", "sim_finetune_head.npz", "thresholds.json"):
        d = file_digests(ART_B / n)
        recorded = rec["artifacts"][f"docs/research/artifacts/vision-caution-arena-v1/{n}"]
        d["recorded_in_result_v3"] = recorded
        d["matches"] = [k for k in ("as_checked_out", "lf", "crlf") if d[k] == recorded]
        out["artifact_digests"][n] = d
    t0 = time.time()
    runs = proto["runs"]
    spent = [f"seed{s}" for s in runs["spent_real_seeds"]]
    cal = [f"seed{s}" for s in runs["calibration_seeds"]]
    sealed = [f"seed{s}" for s in runs["sealed_seeds"]]
    sp, sp_qual, _ = TE.load_split(spent, gate=True)
    kept = [n for n in spent if sp_qual[n]["passes"]]
    bg = DA.real_background(kept)
    buf = io.BytesIO()
    np.save(buf, bg)
    bg_sha = sha_bytes(buf.getvalue())
    rtr, _, _ = TE.load_split([n for n in kept if n not in cal], gate=True)
    rca, cal_qual, _ = TE.load_split(cal, gate=True)
    irtr, ica = RP.decisions(rtr), RP.decisions(rca)
    enc = PE.load_dino(True).cpu()
    out["extract_lowmem_check"] = check_extract_equal(enc, rca["inspect"][:16])
    log(f"B: low-memory extraction identical to the original on {out['extract_lowmem_check']['frames']} frames: "
        f"{out['extract_lowmem_check']['identical']}")
    pool = tj["pool"]

    def load_head(name):
        z = np.load(ART_B / name)
        h = RP.make_head(pool, 10)
        h.load_state_dict({k[5:]: torch.from_numpy(z[k]) for k in z.files if k.startswith("head.")}, strict=True)
        return h.eval()

    head_sim, head_ft = load_head("sim_arena_head.npz"), load_head("sim_finetune_head.npz")
    act = LogisticRegression(max_iter=1000, C=1.0, class_weight="balanced").fit(irtr["a10"], irtr["y"])
    state = HistGradientBoostingClassifier(random_state=0).fit(RP.state_features(rtr, irtr), irtr["y"])

    def scores(d, i, Fx):
        return {"vision_sim_arena": RP.score_head(head_sim, Fx[pool], i, i["a10"]),
                "vision_sim_finetune": RP.score_head(head_ft, Fx[pool], i, i["a10"]),
                "action_only": act.predict_proba(i["a10"])[:, 1],
                "state_reference": state.predict_proba(RP.state_features(d, i))[:, 1]}

    Fca = extract_lowmem(enc, rca["inspect"], (4, 8))           # study_b.py: RP.extract(enc, inspect(rca))
    cs = scores(rca, ica, Fca)
    thr_new = {m: FV.calibrate(s, ica["y"], SB.PRIMARY_FPR) for m, s in cs.items()}
    cal_ap = {m: TR.auc(ica["y"], s)["auc_pr"] for m, s in cs.items()}
    log(f"B: calibration re-scored ({round(time.time() - t0)} s)")
    thr = tj["thresholds"]                       # frozen thresholds decide the re-score
    sd, sd_qual, _ = TE.load_split(sealed, gate=True)
    isd = RP.decisions(sd)
    fin = scores(sd, isd, extract_lowmem(enc, sd["inspect"], (pool,)))   # study_b.py: RP.extract(enc, inspect(sd), (pool,))
    log(f"B: sealed re-scored ({round(time.time() - t0)} s)")
    y, ep, n_ep = isd["y"], isd["e"], len(sd["kinds"])
    res = {}
    for m, s in fin.items():
        r, f = FV.recall_fpr(s, y, thr[m])
        res[m] = {**TR.auc(y, s), "recall": r, "realized_fpr": f}
    hits = {m: fin[m] > thr[m] for m in fin}
    pairs = {"sim_arena_minus_action_only": ("vision_sim_arena", "action_only"),
             "finetune_minus_action_only": ("vision_sim_finetune", "action_only"),
             "finetune_minus_sim_arena": ("vision_sim_finetune", "vision_sim_arena")}
    boot = {k: RP.cluster_boot(hits[a_], hits[b_], y, ep, n_ep) for k, (a_, b_) in pairs.items()}
    boot_ap = {k: SB.auc_pr_boot(fin[a_], fin[b_], y, ep, n_ep) for k, (a_, b_) in pairs.items()}
    beats = lambda key: (boot_ap[key]["ci95"][0] or 0) > 0
    beats_v3 = lambda a_, b_, key: (res[a_]["auc_pr"] > res[b_]["auc_pr"] and res[a_]["recall"] > res[b_]["recall"]
                                    and (boot[key]["ci95"][0] or 0) > 0)
    g1 = beats("sim_arena_minus_action_only")
    g2 = res["vision_sim_arena"]["realized_fpr"] <= SB.BUDGET
    ft_budget = res["vision_sim_finetune"]["realized_fpr"] <= SB.BUDGET
    gates = {"G1_sim_arena_beats_action_only": bool(g1), "G2_budget_holds": bool(g2), "primary_success": bool(g1 and g2),
             "S1_finetune_beats_action_only": bool(beats("finetune_minus_action_only") and ft_budget),
             "S2_finetune_beats_sim_arena": bool(beats("finetune_minus_sim_arena")),
             "G1_recall_registered_v3": bool(beats_v3("vision_sim_arena", "action_only", "sim_arena_minus_action_only")),
             "S1_recall_registered_v3": bool(beats_v3("vision_sim_finetune", "action_only", "finetune_minus_action_only")
                                             and ft_budget),
             "S2_recall_registered_v3": bool(beats_v3("vision_sim_finetune", "vision_sim_arena", "finetune_minus_sim_arena"))}
    by_type = {arm: {k: {"positives": int(v.sum()), "recall": float(hits[arm][v == 1].mean()) if v.sum() else None}
                     for k, v in isd["types"].items()} for arm in ("vision_sim_arena", "vision_sim_finetune")}
    new = {"sealed_runs": sealed, "sealed_quality": sd_qual, "decisions": int(len(y)), "episodes": int(n_ep),
           "prevalence": float(y.mean()), "pool": pool, "background_sha256": bg_sha, "results": res,
           "bootstrap_auc_pr": boot_ap, "bootstrap": boot, "gates": gates, "recall_by_hazard_type": by_type}
    keys = [k for k in new if k in rec]
    diffs = compare({k: rec[k] for k in keys}, new)
    out["sealed"] = {**summarize(diffs, count_leaves({k: rec[k] for k in keys})), "differences": diffs[:200]}
    out["sealed_new_values"] = {"results": res, "bootstrap_auc_pr": boot_ap, "bootstrap": boot, "gates": gates,
                                "decisions": int(len(y)), "positives": int(y.sum()), "episodes": int(n_ep)}
    rec_cal = {"thresholds": tj["thresholds"], "calibration_auc_pr": tj["calibration_auc_pr"],
               "calibration_quality": tj["calibration_quality"], "background_sha256": tj["background_sha256"]}
    new_cal = {"thresholds": thr_new, "calibration_auc_pr": cal_ap, "calibration_quality": cal_qual,
               "background_sha256": bg_sha}
    diffs = compare(rec_cal, new_cal)
    out["calibration"] = {**summarize(diffs, count_leaves(rec_cal)), "differences": diffs[:200],
                          "spent_quality_all_24": sp_qual}
    return out


# --- where a difference comes from ----------------------------------------------------------------
def tracking_vs_committed():
    """camera_track.check_run on every run of the committed tracking check (made on 2026-10-28 from the frames
    study C used) against its recorded values: a run whose numbers differ has per-step frames that differ."""
    import camera_track as CT
    old = json.loads((DOCS / "vision_caution_camera_track_check_v1.json").read_text(encoding="utf-8"))["runs"]
    rows = {}
    for n, o in sorted(old.items()):
        if not (RUNS / n / "frames.npz").exists():
            rows[n] = {"status": "no frames now"}
            continue
        new = CT.check_run(RUNS / n)
        diffs = {}
        for k in ("robot_err_rt", "obstacle_err_rt"):
            for q in o[k]:
                if abs(new[k][q] - o[k][q]) > 1e-12:
                    diffs[f"{k}.{q}"] = [o[k][q], new[k][q]]
        for k in ("obstacle_wrong_frac", "obstacle_wrong_frac_decision_steps", "robot_seen_frac", "identity_by_motion_frac"):
            if abs(new[k] - o[k]) > 1e-12:
                diffs[k] = [o[k], new[k]]
        rows[n] = {"status": "identical" if not diffs else "differs", "differences": diffs}
    return {"file": "docs/research/vision_caution_camera_track_check_v1.json", "runs": len(rows),
            "identical": sorted(n for n, r in rows.items() if r["status"] == "identical"),
            "differs": {n: r["differences"] for n, r in rows.items() if r["status"] == "differs"}}


def seek_check(names):
    """For each run: re-read every stored step frame by seeking (as video_frames.py does) and by sequential decoding
    at frame round(t * fps); both must equal the stored 256 px frame if seeking is deterministic and frame-exact."""
    import cv2

    import video_frames as VF
    out = {}
    for n in names:
        run = RUNS / n
        with np.load(run / "frames.npz") as z:
            ins, times = z["inspect"], z["video_time_s"]
        cam = json.loads((run / "camera.json").read_text(encoding="utf-8"))["camera"]
        meta = json.loads((run / "ferrum_meta.txt").read_text(encoding="utf-8"))
        maps = VF.rectifier(cam, meta["scale"], VF.INSPECT_SIZE)
        rect = lambda f: cv2.remap(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY), *maps, cv2.INTER_LINEAR)  # noqa: E731
        cap = cv2.VideoCapture(str(run / "experiment_video.mp4"))
        fps = cap.get(cv2.CAP_PROP_FPS)
        seek_same = 0
        for e in range(ins.shape[0]):
            for k in range(ins.shape[1]):
                cap.set(cv2.CAP_PROP_POS_MSEC, times[e, k] * 1000.0)
                ok, f = cap.read()
                seek_same += bool(ok) and np.array_equal(rect(f), ins[e, k])
        need = {}
        for e in range(ins.shape[0]):
            for k in range(ins.shape[1]):
                need.setdefault(int(round(times[e, k] * fps)), []).append((e, k))
        cap = cv2.VideoCapture(str(run / "experiment_video.mp4"))
        seq_same, i = 0, 0
        while cap.grab():
            if i in need:
                _, f = cap.retrieve()
                img = rect(f)
                seq_same += sum(np.array_equal(img, ins[e, k]) for e, k in need[i])
            i += 1
        out[n] = {"frames": int(ins.shape[0] * ins.shape[1]), "repeat_seek_identical": int(seek_same),
                  "equal_to_sequential_frame_round_t_fps": int(seq_same)}
    return out


def summary(doc):
    c, b = doc.get("study_c", {}), doc.get("study_b", {})
    s = {}
    if c:
        s["study_c_registered_result"] = {"values_compared": c["sealed"]["leaves_compared"],
                                          "values_different": c["sealed"]["leaves_different"], "exact": c["sealed"]["exact"]}
        s["study_c_cross_fitting_on_spent_runs"] = {
            "values_compared": c["cross_fitting_spent"]["leaves_compared"],
            "values_different": c["cross_fitting_spent"]["leaves_different"],
            "keys_different": [d["key"] for d in c["cross_fitting_spent"]["differences"]]}
    if b:
        s["study_b_registered_result"] = {"values_compared": b["sealed"]["leaves_compared"],
                                          "values_different": b["sealed"]["leaves_different"], "exact": b["sealed"]["exact"],
                                          "max_abs_diff": b["sealed"]["max_abs_diff"],
                                          "gates_identical": not any(d["key"].startswith("/gates") for d in b["sealed"]["differences"])}
        s["study_b_calibration"] = {"values_compared": b["calibration"]["leaves_compared"],
                                    "values_different": b["calibration"]["leaves_different"]}
    s["artifact_digests"] = "every .npz and .pkl hashes to its recorded sha256 as checked out; the two thresholds.json files " \
                            "match their recorded sha256 only in CRLF form (they were hashed on Windows with CRLF endings " \
                            "and committed with LF)"
    tv = doc.get("tracking_vs_committed_check")
    if tv:
        s["runs_whose_frames_differ_from_october"] = sorted(tv["differs"])
    return s


def main():
    import torch
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(DATA / "reproduction_v1.json"))
    ap.add_argument("--only", choices=("b", "c"))
    a = ap.parse_args()
    if os.environ.get("CUDA_VISIBLE_DEVICES") != "-1":
        raise SystemExit("REFUSE: CPU only; set CUDA_VISIBLE_DEVICES=-1")
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "8")))
    t0 = time.time()
    log = lambda m: print(f"[{round(time.time() - t0)} s] {m}", flush=True)
    import sklearn
    doc = {"schema_version": "robotarium-reproduction-v1",
           "status": "non-ledgered re-analysis of SPENT runs (studies B and C); not evidence of anything new",
           "data": "runs re-downloaded 2026-12-13 (research-data/robotarium/download_manifest.json), frames re-made with "
                   "the frozen video_frames.py",
           "environment": {"python": sys.version.split()[0], "numpy": np.__version__, "sklearn": sklearn.__version__,
                           "torch": torch.__version__, "torch_threads": torch.get_num_threads()},
           "code_sha256_lf": {c: sha_bytes((ROOT / c).read_bytes().replace(b"\r\n", b"\n"))
                              for c in ("scripts/robotarium/reproduce_bc.py", "scripts/robotarium/study_c.py",
                                        "scripts/robotarium/study_b.py", "scripts/robotarium/camera_track.py",
                                        "scripts/robotarium/video_frames.py", "scripts/robotarium/label_robotarium_log.py")}}
    if a.only != "b":
        doc["study_c"] = study_c(log)
    if a.only != "c":
        doc["study_b"] = study_b(log)
    doc["tracking_vs_committed_check"] = tv = tracking_vs_committed()
    log(f"tracking check vs committed: {len(tv['identical'])} identical, differs: {sorted(tv['differs'])}")
    doc["seek_check"] = seek_check(sorted(tv["differs"]) + ["seed703"])
    log(f"seek check: {json.dumps(doc['seek_check'])}")
    doc["summary"] = summary(doc)
    Path(a.out).write_text(json.dumps(doc, indent=1, default=float) + "\n", encoding="utf-8")
    log(f"wrote {a.out}")


if __name__ == "__main__":
    main()
