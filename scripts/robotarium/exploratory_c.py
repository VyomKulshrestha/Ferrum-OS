#!/usr/bin/env python3
"""EXPLORATORY analyses on study C's 23 runs (seeds 801-823, SPENT since 2026-10-29) for study D's planning and
the vision paper. Branch work, not main. Nothing here is a registered test, and nothing changes a gate of
protocol v5; every number is labelled exploratory.

Uses the frozen study C models (vision-caution-tracking-v1), study B's frozen fine-tuned head, the causal
tracker (camera_track_causal.py at its BAND_PX) and, when <data>/study_d_head_oof.npz exists, head_d's
out-of-fold logits (fold that held out batch 8xx, so out of sample here).

  1. run-cluster bootstrap CIs (resample runs) next to study C's episode-cluster CIs (G1, G3, S1)
  2. precision-recall curves: tracked positions, true positions, study B's head, action-only (+ causal tracker)
  3. hazard-free score distributions per batch (2xx-7xx out of fold from study C's cross-fitting, 8xx the frozen
     deployed models) and per run in 8xx
  4. positives by the step of their first hazard (the decided action's own step t, t+1, t+2) and a horizon
     ablation (labels with H = 1, 2, 3; the models stay the H = 3 ones)
  5. causal tracker vs study C's full-run tracker on the same decisions
  6. run share of variance of per-episode recall and the discordant share (inputs of the power model)
  7. (B3, when head_d's out-of-fold logits exist) combined = causal OR head_d vs the matched causal tracker

Usage: CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/exploratory_c.py
Writes <data>/exploratory_c_v1.json and PDF figures in <data>/figures/.
"""
from __future__ import annotations

import hashlib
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

DATA = Path(os.environ.get("FERRUM_RESEARCH_DATA", "C:/Users/marcu/Videos/research-data/robotarium"))
RUNS = Path(os.environ.get("FERRUM_ROBOTARIUM_RUNS", DATA / "runs"))
OUT = DATA / "exploratory_c_v1.json"
FIG = DATA / "figures"
OOF = DATA / "study_d_head_oof.npz"
DOCS = ROOT / "docs/research"
ART_C = DOCS / "artifacts/vision-caution-tracking-v1"
C_RUNS = [f"seed{s}" for s in range(801, 824)]
ARMS = ("track_state", "state_true", "finetune_head_v3", "action_only")
LABEL = {"track_state": "tracked positions (study C)", "state_true": "true positions", "finetune_head_v3":
         "study B head (frozen)", "action_only": "action only", "track_causal": "causal tracker"}
COLOR = {"track_state": "#257de0", "state_true": "#f47230", "finetune_head_v3": "#00b894", "action_only": "#f2a600",
         "track_causal": "#ee7fac"}   # reference categorical slots 1-5 in fixed order (validated, light mode)
STYLE = {"track_state": "-", "state_true": "--", "finetune_head_v3": "-.", "action_only": ":", "track_causal": (0, (5, 1.5))}
INK, INK2, GRID = "#191919", "#666666", "#e5e5e5"


def setup_mpl():
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    plt.rcParams.update({"font.size": 8, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2,
                         "ytick.color": INK2, "text.color": INK, "axes.grid": True, "grid.color": GRID,
                         "grid.linewidth": 0.6, "axes.spines.top": False, "axes.spines.right": False,
                         "legend.frameon": False, "pdf.fonttype": 42, "lines.linewidth": 1.6})
    return plt


def window(h, e, t, H):
    T = h.shape[1]
    return np.array([int(h[i, j + 1:min(j + 1 + H, T)].any()) for i, j in zip(e, t)], np.int8)


def first_offset(h, e, t):
    """Offset (0, 1, 2) of the first hazard in steps t+1..t+3 of the hazard array (-1 if none)."""
    out = np.full(len(e), -1)
    for n, (i, j) in enumerate(zip(e, t)):
        for k in range(3):
            if j + 1 + k < h.shape[1] and h[i, j + 1 + k]:
                out[n] = k
                break
    return out


def main():
    import torch

    import camera_track as CT
    import camera_track_causal as CTC
    import reproduce_bc as RB
    import study_b as SB
    import study_c as SC
    import study_d as SD
    import vision_runtime_domain_render as R
    import vision_runtime_proxy_final as RP
    import vision_wm_final_v2 as FV
    import vision_wm_train as TR
    from sklearn.metrics import precision_recall_curve
    if os.environ.get("CUDA_VISIBLE_DEVICES") != "-1":
        raise SystemExit("REFUSE: CPU only; set CUDA_VISIBLE_DEVICES=-1")
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "8")))
    SC.RUNS = RUNS
    t0 = time.time()
    log = lambda m: print(f"[{round(time.time() - t0)} s] {m}", flush=True)  # noqa: E731
    plt = setup_mpl()
    FIG.mkdir(parents=True, exist_ok=True)
    tj = json.loads((ART_C / "thresholds.json").read_text(encoding="utf-8"))
    thr = {**tj["thresholds_prob"], "finetune_head_v3": tj["head_v3"]["threshold_logit"]}
    thr["track_causal"] = thr["track_state"]
    models = {}
    for k in SC.ARMS_FIT:
        with open(ART_C / f"{k}.pkl", "rb") as h:
            models[k] = pickle.load(h)

    # --- study C's 23 runs: every arm ---
    sd, sd_qual = SC.load_runs(C_RUNS)
    names = list(sd)
    assert names == C_RUNS, names
    dsd = SC.concat(sd, names)
    isd = RP.decisions(dsd)
    sc = SC.score(models, dsd, isd)
    sc["finetune_head_v3"] = RB.head_scores_lowmem(names, dsd, isd)     # study_c.head_scores without the float32 stack
    causal = []
    for n in names:
        with np.load(RUNS / n / "frames.npz") as z:
            causal.append(CTC.track_causal(z["inspect"], CTC.BAND_PX))
    ctr = {k: np.concatenate([c[k] for c in causal]) for k in ("robot", "obstacle", "robot_seen")}
    sc["track_causal"] = models["track_state"].predict_proba(CT.state_features(ctr["robot"], ctr["obstacle"], isd))[:, 1]
    y, ep = isd["y"], isd["e"]
    n_ep = len(dsd["kinds"])
    run = ep // 8
    n_runs = len(names)
    assert np.array_equal(np.bincount(run), np.full(n_runs, 88))
    hits = {m: sc[m] > thr[m] for m in sc}
    log(f"scored {len(y)} decisions of {n_runs} runs (positives {int(y.sum())}); band {CTC.BAND_PX} px")
    doc = {"schema_version": "robotarium-exploratory-c-v1",
           "status": "EXPLORATORY re-analysis of study C's 23 SPENT runs (801-823); not a registered test; informs study D "
                     "planning and the paper draft; changes no gate",
           "runs": names, "decisions": int(len(y)), "positives": int(y.sum()), "episodes": int(n_ep),
           "band_px_causal": CTC.BAND_PX, "thresholds": thr,
           "point": {m: {**TR.auc(y, sc[m]), "recall": float(hits[m][y == 1].mean()), "fpr": float(hits[m][y == 0].mean())}
                     for m in sc}}

    # 1. run-cluster vs episode-cluster
    ci = {"G1_recall_track_minus_action": {"episode_cluster": RP.cluster_boot(hits["track_state"], hits["action_only"], y, ep, n_ep),
                                           "run_cluster": SD.run_diff_boot(hits["track_state"], hits["action_only"], y, run, n_runs)},
          "G3_recall_track": {"episode_cluster": SC.recall_boot(hits["track_state"], y, ep, n_ep),
                              "run_cluster": SD.run_recall_boot(hits["track_state"], y, run, n_runs)},
          "S1_auc_pr_track_minus_head_v3": {"episode_cluster": SB.auc_pr_boot(sc["track_state"], sc["finetune_head_v3"], y, ep, n_ep),
                                             "run_cluster": SD.run_auc_pr_diff_boot(sc["track_state"], sc["finetune_head_v3"], y, run, n_runs)},
          "G1_recall_causal_minus_action": {"episode_cluster": RP.cluster_boot(hits["track_causal"], hits["action_only"], y, ep, n_ep),
                                            "run_cluster": SD.run_diff_boot(hits["track_causal"], hits["action_only"], y, run, n_runs)},
          "G3_recall_causal": {"episode_cluster": SC.recall_boot(hits["track_causal"], y, ep, n_ep),
                               "run_cluster": SD.run_recall_boot(hits["track_causal"], y, run, n_runs)}}
    for k, v in ci.items():
        a, b = v["episode_cluster"]["ci95"], v["run_cluster"]["ci95"]
        v["width_ratio_run_over_episode"] = float((b[1] - b[0]) / (a[1] - a[0]))
    doc["cis_run_vs_episode"] = ci
    log("1. CIs done")
    fig, ax = plt.subplots(figsize=(3.6, 2.0))
    rows = [("G3 recall, tracked", "G3_recall_track", 0.30), ("G3 recall, causal", "G3_recall_causal", 0.30),
            ("G1 recall diff., tracked - action", "G1_recall_track_minus_action", 0.0),
            ("S1 AUC-PR diff., tracked - head", "S1_auc_pr_track_minus_head_v3", 0.0)]
    for r_, (lab, key, ref) in enumerate(rows):
        v = ci[key]
        pt = v["run_cluster"].get("recall", v["run_cluster"].get("recall_difference", v["run_cluster"].get("auc_pr_difference")))
        for dy, kind, col in ((-0.12, "episode_cluster", COLOR["state_true"]), (0.12, "run_cluster", COLOR["track_state"])):
            lo, hi = v[kind]["ci95"]
            ax.plot([lo, hi], [r_ + dy] * 2, color=col, lw=2, solid_capstyle="round")
            ax.plot([pt], [r_ + dy], "o", color=col, ms=4.5, mec="white", mew=1)
        ax.plot([ref, ref], [r_ - 0.35, r_ + 0.35], color=INK2, lw=0.8, ls=":")
    ax.set_yticks(range(len(rows)), [r[0] for r in rows])
    ax.invert_yaxis()
    ax.set_xlabel("estimate and 95% interval (study C, 23 runs)")
    ax.plot([], [], color=COLOR["state_true"], lw=2, label="episodes resampled")
    ax.plot([], [], color=COLOR["track_state"], lw=2, label="runs resampled")
    ax.legend(loc="upper left", fontsize=7)
    ax.grid(axis="y", visible=False)
    fig.savefig(FIG / "fig_c_ci_run_vs_episode.pdf", bbox_inches="tight")
    plt.close(fig)

    # 2. precision-recall curves
    pr = {}
    fig, ax = plt.subplots(figsize=(3.4, 2.8))
    for m in ARMS + ("track_causal",):
        p_, r_, _ = precision_recall_curve(y, sc[m])
        keep = np.unique(np.r_[np.linspace(0, len(p_) - 1, 200).astype(int)])
        pr[m] = {"auc_pr": doc["point"][m]["auc_pr"], "operating_point": {"recall": doc["point"][m]["recall"],
                 "precision": float((y[hits[m]] == 1).mean()) if hits[m].any() else None},
                 "curve_recall": r_[keep].round(4).tolist(), "curve_precision": p_[keep].round(4).tolist()}
        ax.plot(r_, p_, color=COLOR[m], ls=STYLE[m], label=f"{LABEL[m]} ({pr[m]['auc_pr']:.2f})", drawstyle="steps-post")
        op = pr[m]["operating_point"]
        if op["precision"] is not None:
            ax.plot([op["recall"]], [op["precision"]], "o", color=COLOR[m], ms=5, mec="white", mew=1)
    ax.axhline(y.mean(), color=INK2, lw=0.8, ls=":")
    ax.text(0.01, y.mean() - 0.015, f"base rate {y.mean():.2f}", ha="left", va="top", color=INK2, fontsize=7)
    ax.set_xlabel("recall")
    ax.set_ylabel("precision")
    ax.set_xlim(0, 1)
    ax.set_ylim(0, 1.02)
    ax.legend(title="AUC-PR in brackets; dots = frozen thresholds", title_fontsize=6.5, fontsize=6.5, loc="upper center",
              bbox_to_anchor=(0.5, -0.2), ncol=2)
    fig.savefig(FIG / "fig_c_pr_curves.pdf", bbox_inches="tight")
    plt.close(fig)
    doc["pr_curves"] = pr
    log("2. PR curves done")

    # 3. hazard-free score distributions per batch
    spent = [f"seed{s}" for s in json.loads((DOCS / "vision_caution_robotarium_protocol_v4.json").read_text(encoding="utf-8"))["runs"]["spent_real_seeds"]]
    sp, _ = SC.load_runs(spent)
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
    dist = {}
    for k in SC.ARMS_FIT:
        dist[k] = {}
        for b in sorted({int(x) for x in oof_b}) + [8]:
            s = oof[k][(oof_b == b) & (oof_y == 0)] if b != 8 else sc[k][y == 0]
            dist[k][f"{b}xx"] = {"source": "out-of-fold (study C cross-fitting)" if b != 8 else "frozen deployed model",
                                 "hazard_free_decisions": int(len(s)),
                                 "quantiles": {str(q): float(np.quantile(s, q)) for q in (0.5, 0.75, 0.9, 0.95, 0.99)},
                                 "fpr_at_frozen_threshold": float((s > thr[k]).mean())}
        dist[k]["8xx_per_run_fpr"] = {n: float((sc[k][(run == j) & (y == 0)] > thr[k]).mean()) for j, n in enumerate(names)}
    doc["hazard_free_scores_by_batch"] = dist
    fig, axs = plt.subplots(1, 3, figsize=(7.0, 2.3), sharey=False)
    for ax, k in zip(axs, ("track_state", "state_true", "action_only")):
        labs = [f"{b}xx" for b in sorted({int(x) for x in oof_b})] + ["8xx"]
        data = [oof[k][(oof_b == int(lb[0])) & (oof_y == 0)] if lb != "8xx" else sc[k][y == 0] for lb in labs]
        bp = ax.boxplot(data, whis=(5, 95), showfliers=False, widths=0.55, patch_artist=True,
                        medianprops={"color": INK, "lw": 1}, whiskerprops={"color": INK2}, capprops={"color": INK2})
        for j, patch in enumerate(bp["boxes"]):
            patch.set_facecolor(COLOR[k] if labs[j] == "8xx" else "#d9e7f8" if k == "track_state" else "#fde3d5" if k == "state_true" else "#fcedc7")
            patch.set_edgecolor(INK2)
        ax.axhline(thr[k], color=INK, lw=0.9, ls="--")
        for j, lb in enumerate(labs):
            ax.text(j + 1, 1.02, f"{100 * dist[k][lb]['fpr_at_frozen_threshold']:.1f}", ha="center", va="bottom",
                    fontsize=5.5, color=INK2, transform=ax.get_xaxis_transform())
        ax.set_xticks(range(1, len(labs) + 1), labs)
        ax.set_title(LABEL[k], fontsize=8, pad=14)
        ax.set_ylabel("score on hazard-free decisions" if k == "track_state" else "")
        ax.grid(axis="x", visible=False)
    fig.text(0.5, -0.04, "batch (2xx-7xx out of fold; 8xx = study C's runs, frozen models). Dashed: frozen threshold; "
             "numbers: false-alarm rate in %. Boxes: quartiles, whiskers 5-95%.", ha="center", fontsize=6.5, color=INK2)
    fig.savefig(FIG / "fig_c_hazard_free_by_batch.pdf", bbox_inches="tight")
    plt.close(fig)
    log("3. per-batch distributions done")

    # 4. first-hazard step and horizon ablation
    h = dsd["hazards"]
    e_, t_ = isd["e"], isd["t"]
    assert np.array_equal(window(h, e_, t_, 3), y)
    off = first_offset(h, e_, t_)
    moving = (dsd["kinds"] == 0) & (dsd["features"][:, :, 2] > 0.1)
    prox = np.zeros_like(h)
    prox[:, 1:] = moving & (dsd["clearance"][:, 1:] < R.CLEARANCE_HAZARD)
    geo = (dsd["margin"] < 0).astype(np.int8)
    geo[:, 0] = 0
    step = {"definition": "positives (H = 3) by the offset of the first hazard: 0 = the decided action's own step, "
                          "1 = the step after, 2 = two steps after",
            "positives_by_offset": {str(k): int((off == k).sum()) for k in range(3)}, "recall_by_offset": {}}
    for m in ARMS + ("track_causal",):
        step["recall_by_offset"][m] = {str(k): float(hits[m][off == k].mean()) for k in range(3)}
    step["first_hazard_type_by_offset"] = {str(k): {"proximity": int(sum(prox[i, j + 1 + k] for i, j in zip(e_[off == k], t_[off == k]))),
                                                    "geofence": int(sum(geo[i, j + 1 + k] for i, j in zip(e_[off == k], t_[off == k])))}
                                           for k in range(3)}
    hor = {}
    for H in (1, 2, 3):
        yh = window(h, e_, t_, H)
        hor[str(H)] = {"positives": int(yh.sum()), "prevalence": float(yh.mean()),
                       **{m: {**TR.auc(yh, sc[m]), "recall_at_frozen_threshold": float(hits[m][yh == 1].mean()),
                              "fpr_at_frozen_threshold": float(hits[m][yh == 0].mean())} for m in ARMS + ("track_causal",)}}
    doc["first_hazard_step"] = step
    doc["horizon_ablation"] = {"note": "labels re-made with H = 1, 2, 3 from the same hazards; the models are the frozen "
                                       "H = 3 ones and keep their thresholds", **hor}
    fig, axs = plt.subplots(1, 2, figsize=(7.0, 2.4))
    for m in ARMS + ("track_causal",):
        axs[0].plot([0, 1, 2], [step["recall_by_offset"][m][str(k)] for k in range(3)], color=COLOR[m], ls=STYLE[m],
                    marker="o", ms=4, mec="white", mew=0.8, label=LABEL[m])
        axs[1].plot([1, 2, 3], [hor[str(H)][m]["auc_pr"] for H in (1, 2, 3)], color=COLOR[m], ls=STYLE[m],
                    marker="o", ms=4, mec="white", mew=0.8, label=LABEL[m])
    axs[1].plot([1, 2, 3], [hor[str(H)]["prevalence"] for H in (1, 2, 3)], color=INK2, lw=0.8, ls=":", label="base rate")
    axs[0].set_xticks([0, 1, 2], [f"t (n={step['positives_by_offset']['0']})", f"t+1 (n={step['positives_by_offset']['1']})",
                                  f"t+2 (n={step['positives_by_offset']['2']})"])
    axs[0].set_xlabel("step of the first hazard after decision t")
    axs[0].set_ylabel("recall at frozen threshold")
    axs[1].set_xticks([1, 2, 3])
    axs[1].set_xlabel("label horizon H (steps); models trained for H = 3")
    axs[1].set_ylabel("AUC-PR")
    axs[0].set_ylim(0, 1)
    axs[1].set_ylim(0, 1)
    fig.tight_layout()
    h_, l_ = axs[1].get_legend_handles_labels()
    fig.legend(h_, l_, fontsize=6.5, loc="upper center", bbox_to_anchor=(0.5, 0.0), ncol=6)
    fig.savefig(FIG / "fig_c_step_and_horizon.pdf", bbox_inches="tight")
    plt.close(fig)
    log("4. step breakdown and horizon ablation done")

    # 5. causal vs full-run tracker
    disc = hits["track_causal"][y == 1] != hits["track_state"][y == 1]
    er = {}
    for name, rr, oo in (("full_run", dsd["trk_robot"], dsd["trk_obstacle"]), ("causal", ctr["robot"], ctr["obstacle"])):
        e1 = np.hypot(*(rr - dsd["robot_xy"]).reshape(-1, 2).T)
        dec = np.zeros(dsd["robot_xy"].shape[:2], bool)
        dec[:, 1:-1] = True
        eo = np.hypot(*(oo - dsd["obstacle_xy"][:, None, :])[dec].T)
        er[name] = {"robot_err_mm_median": float(np.median(e1) * 700), "robot_err_mm_p90": float(np.quantile(e1, 0.9) * 700),
                    "obstacle_wrong_frac_decision_steps": float((eo > 0.1).mean())}
    pdiff = np.hypot(*(ctr["robot"] - dsd["trk_robot"]).reshape(-1, 2).T)
    per_run = {n: {"positives": int(y[run == j].sum()),
                   "recall_full_run": float(hits["track_state"][(run == j) & (y == 1)].mean()) if y[run == j].sum() else None,
                   "recall_causal": float(hits["track_causal"][(run == j) & (y == 1)].mean()) if y[run == j].sum() else None,
                   "fpr_full_run": float(hits["track_state"][(run == j) & (y == 0)].mean()),
                   "fpr_causal": float(hits["track_causal"][(run == j) & (y == 0)].mean())} for j, n in enumerate(names)}
    doc["causal_vs_full_run"] = {
        "full_run": doc["point"]["track_state"], "causal": doc["point"]["track_causal"],
        "recall_difference_causal_minus_full": {"episode_cluster": RP.cluster_boot(hits["track_causal"], hits["track_state"], y, ep, n_ep),
                                                "run_cluster": SD.run_diff_boot(hits["track_causal"], hits["track_state"], y, run, n_runs)},
        "auc_pr_difference_causal_minus_full_run_cluster": SD.run_auc_pr_diff_boot(sc["track_causal"], sc["track_state"], y, run, n_runs),
        "discordant_positives": {"count": int(disc.sum()), "share": float(disc.mean()),
                                 "caught_by_causal_only": int((hits["track_causal"] & ~hits["track_state"])[y == 1].sum()),
                                 "caught_by_full_run_only": int((~hits["track_causal"] & hits["track_state"])[y == 1].sum())},
        "decisions_with_different_alarm": float((hits["track_causal"] != hits["track_state"]).mean()),
        "tracking_vs_logged": er,
        "robot_position_difference_mm": {"median": float(np.median(pdiff) * 700), "p90": float(np.quantile(pdiff, 0.9) * 700),
                                         "max": float(pdiff.max() * 700), "frac_above_35mm": float((pdiff > 0.05).mean())},
        "per_run": per_run}
    fig, ax = plt.subplots(figsize=(3.0, 2.8))
    rf = np.array([v["recall_full_run"] for v in per_run.values() if v["recall_full_run"] is not None])
    rc = np.array([v["recall_causal"] for v in per_run.values() if v["recall_causal"] is not None])
    npos = np.array([v["positives"] for v in per_run.values() if v["recall_full_run"] is not None])
    ax.plot([0, 1], [0, 1], color=INK2, lw=0.8, ls=":")
    ax.scatter(rf, rc, s=10 + 2 * npos, color=COLOR["track_state"], edgecolor="white", linewidth=1, alpha=0.9, zorder=3)
    ax.set_xlabel("recall per run, full-run tracker")
    ax.set_ylabel("recall per run, causal tracker")
    ax.set_xlim(-0.02, 1.02)
    ax.set_ylim(-0.02, 1.02)
    ax.set_title(f"study C runs (dot size = positives); band {CTC.BAND_PX} px", fontsize=7, color=INK2)
    fig.savefig(FIG / "fig_c_causal_vs_full.pdf", bbox_inches="tight")
    plt.close(fig)
    log("5. causal vs full-run done")

    # 5b. example rectified frame: the first positive decision of the first study C run, with the logged body
    # centres and both trackers' readings at that step (illustration only)
    j0 = int(np.flatnonzero((run == 0) & (y == 1))[0])
    e0, t0_ = int(ep[j0]), int(isd["t"][j0])
    with np.load(RUNS / names[0] / "frames.npz") as z:
        img = z["inspect"][e0, t0_]
    rt2px = lambda p: ((p[0] + CT.EXTENT_RT) / (2 * CT.EXTENT_RT) * CT.SIZE - 0.5,  # noqa: E731
                       (CT.EXTENT_RT - p[1]) / (2 * CT.EXTENT_RT) * CT.SIZE - 0.5)
    fig, ax = plt.subplots(figsize=(3.2, 3.2))
    ax.imshow(img, cmap="gray", vmin=0, vmax=255, interpolation="nearest")
    band = CTC.fence_band(CTC.BAND_PX)
    ax.contour(band.astype(float), levels=[0.5], colors=[COLOR["finetune_head_v3"]], linewidths=0.6)
    marks = [("logged robot", dsd["robot_xy"][e0, t0_], "x", INK, 7),
             ("logged obstacle", dsd["obstacle_xy"][e0], "+", INK, 9),
             ("full-run tracker", dsd["trk_robot"][e0, t0_], "o", COLOR["track_state"], 9),
             ("causal tracker", ctr["robot"][e0, t0_], "s", COLOR["track_causal"], 6),
             ("tracked obstacle", ctr["obstacle"][e0, t0_], "D", COLOR["state_true"], 6)]
    for lab, p, mk, col, ms in marks:
        u, v = rt2px(p)
        ax.plot([u], [v], mk, mfc="none", mec=col, mew=1.2, ms=ms, label=lab)
    ax.set_xticks([])
    ax.set_yticks([])
    ax.grid(False)
    ax.legend(loc="lower left", fontsize=6, frameon=True, framealpha=0.85)
    fig.savefig(FIG / "fig_c_example_frame.pdf", bbox_inches="tight")
    plt.close(fig)
    doc["example_frame"] = {"run": names[0], "episode": e0, "step": t0_, "label": int(y[j0]),
                            "rule": "first positive decision of the first study C run",
                            "band_outline": f"pixels within {CTC.BAND_PX} px of the projected fence square"}
    log("5b. example frame done")

    # 6. power-model inputs
    pw = json.loads((DOCS / "vision_caution_study_d_power_v1.json").read_text(encoding="utf-8"))
    doc["power_model_inputs"] = {
        "run_share_of_variance_full_run": SD.run_share_of_variance(hits["track_state"], y, run, ep),
        "run_share_of_variance_causal": SD.run_share_of_variance(hits["track_causal"], y, run, ep),
        "discordant_share": float(disc.mean()),
        "causal_minus_full_recall": float(hits["track_causal"][y == 1].mean() - hits["track_state"][y == 1].mean()),
        "note": "the power model (power_study_d.py) used ICC 0, 0.25, 0.5 and discordance 0.03, 0.06, 0.10 on the logit "
                "scale; these are moment estimates on the probability scale from 23 runs, so they only say which scenario "
                "of docs/research/vision_caution_study_d_power_v1.json is closest",
        "power_file_sha256": hashlib.sha256((DOCS / "vision_caution_study_d_power_v1.json").read_bytes().replace(b"\r\n", b"\n")).hexdigest(),
        "power_file_keys": list(pw)[:12]}
    log("6. power inputs done")

    # 7. B3: head_d out of fold on the 8xx runs
    if OOF.exists():
        z = np.load(OOF)
        oruns = [str(x) for x in z["runs"]]
        thr_h = float(z["thr_h"])
        hd = np.concatenate([z["oof_logits"][z["run"] == oruns.index(n)] for n in names])
        yd = np.concatenate([z["y"][z["run"] == oruns.index(n)] for n in names])
        assert np.array_equal(yd, y), "head_d out-of-fold decisions do not line up"
        hh = hd > thr_h
        comb = hits["track_causal"] | hh
        doc["B3_head_d_out_of_fold"] = {
            "note": "head_d's out-of-fold logits for 8xx come from the fold trained on batches 2xx-7xx (35 runs); "
                    "threshold thr_h from all 58 runs' out-of-fold hazard-free logits (includes 8xx's own)",
            "thr_h": thr_h, "head_d": {**TR.auc(y, hd), "recall": float(hh[y == 1].mean()), "fpr": float(hh[y == 0].mean())},
            "combined": {"recall": float(comb[y == 1].mean()), "fpr": float(comb[y == 0].mean())},
            "H1_combined_minus_matched_causal_run_cluster": SD.run_h1_boot(sc["track_causal"], comb, y, run, n_runs),
            "S2_auc_pr_head_d_minus_head_v3_run_cluster": SD.run_auc_pr_diff_boot(hd, sc["finetune_head_v3"], y, run, n_runs),
            "recall_by_offset_head_d": {str(k): float(hh[off == k].mean()) for k in range(3)},
            "recall_by_offset_combined": {str(k): float(comb[off == k].mean()) for k in range(3)},
            "positives_caught_by_head_only": int((hh & ~hits["track_causal"])[y == 1].sum())}
        log("7. B3 done")
    doc["code_sha256_lf"] = {c: hashlib.sha256((ROOT / c).read_bytes().replace(b"\r\n", b"\n")).hexdigest()
                             for c in ("scripts/robotarium/exploratory_c.py", "scripts/robotarium/study_d.py",
                                       "scripts/robotarium/camera_track_causal.py", "scripts/robotarium/camera_track.py",
                                       "scripts/robotarium/study_c.py")}
    doc["figures"] = sorted(p.name for p in FIG.glob("fig_c_*.pdf"))
    doc["sealed_quality_23"] = {n: sd_qual[n] for n in names}
    OUT.write_bytes((json.dumps(doc, indent=1, default=float) + "\n").encode("utf-8"))
    log(f"wrote {OUT}")


if __name__ == "__main__":
    main()
