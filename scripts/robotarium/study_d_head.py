#!/usr/bin/env python3
"""Study D (protocol v5): fine-tune the learned caution head head_d on the 58 spent Robotarium runs and fix
its threshold from out-of-fold scores. Branch work, not main. CPU only. Uses no study D data.

Recipe (protocol v5, models.head_d):
  - DINOv2 ViT-S/14, frozen (vision_wm_pretrained_encoders.load_dino(True)); 256 px inspect frames scaled
    to [0, 1]; pooling 4; frame stack 2; the 10-dim runtime action; H = 3 (vision_runtime_proxy_final
    make_head / head_forward / score_head, as study B). Features are extracted run by run.
  - Initialised from docs/research/artifacts/vision-caution-arena-v1/sim_arena_head.npz (study B's
    simulation-only arena head) and fine-tuned with train_eval_real.train_head, unchanged: AdamW lr 1e-4,
    weight decay 1e-4, batch 256, at most 60 epochs, early stopping after 8 epochs without a gain in
    selection-set AUC-PR, positive weight = negatives / positives, torch seed 0.
  - Selection set of every fit: 4 runs drawn by numpy.random.default_rng(0).choice(sorted(training runs), 4,
    replace=False); the other training runs train the weights.
  - Cross-fitting: 7 leave-one-batch-out fits (batch = hundreds digit, 2xx..8xx) give out-of-fold logits for
    all 58 runs; threshold thr_h = 0.975 quantile of the pooled out-of-fold logits on hazard-free decisions.
  - Deployed head_d: the same recipe on all 58 runs (54 train, 4 select).
The selection AUC-PR per epoch is recorded by wrapping sklearn.metrics.average_precision_score while
train_eval_real.train_head runs (the function itself is not changed).

Writes docs/research/artifacts/vision-caution-study-d/head_d.npz and head_d_thresholds.json (LF), and the
out-of-fold logits to <data>/study_d_head_oof.npz. DINOv2 features are cached per run under
<data>/features_d/pool4/ (fp16, with their sha256).

Usage: CUDA_VISIBLE_DEVICES=-1 python scripts/robotarium/study_d_head.py [--features-only]
Runs are read from $FERRUM_ROBOTARIUM_RUNS (default target/robotarium/runs).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(HERE))

PROTOCOL = ROOT / "docs/research/vision_caution_robotarium_protocol_v5.json"
RUNS = Path(os.environ.get("FERRUM_ROBOTARIUM_RUNS", ROOT / "target/robotarium/runs"))
DATA = Path(os.environ.get("FERRUM_RESEARCH_DATA", "C:/Users/marcu/Videos/research-data/robotarium"))
FEAT_DIR = DATA / "features_d" / "pool4"
OOF_OUT = DATA / "study_d_head_oof.npz"
ART_D = ROOT / "docs/research/artifacts/vision-caution-study-d"
INIT_HEAD = ROOT / "docs/research/artifacts/vision-caution-arena-v1/sim_arena_head.npz"
INIT_SHA = "9a9566ae7463f25010b69ef1d63955f30986cd22baef49e5023b00c2cdb17580"
DINO_SHA = "ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1"
AUTHORITY = "advisory diagnostic only; no permit, block, approval, adapter or actuation authority"
POOL, EPOCHS, LR, N_SELECT, Q_H = 4, 60, 1e-4, 4, 0.025
KEYS = ("kinds", "features", "hazards", "clearance", "margin", "contact", "robot_xy", "obstacle_xy")


def sha256_file(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def write_lf(path, text):
    Path(path).write_bytes(text.replace("\r\n", "\n").encode("utf-8"))


def encoder():
    import vision_wm_pretrained_encoders as PE
    from huggingface_hub import hf_hub_download
    wsha = sha256_file(hf_hub_download("facebook/dinov2-small", "model.safetensors"))
    if wsha != DINO_SHA:
        raise SystemExit("REFUSE: DINOv2 weights differ from the recorded digest")
    return PE.load_dino(True).cpu()


def run_features(enc, name, runs=RUNS, cache=True):
    """(n_ep, T, 384, 4, 4) fp16 DINOv2 features of one run's 256 px inspect frames (cached when cache=True)."""
    import torch
    import vision_runtime_proxy_final as RP
    f = FEAT_DIR / f"{name}.npy"
    if cache and f.exists():
        return torch.from_numpy(np.load(f))
    ins = np.load(runs / name / "frames.npz")["inspect"].astype(np.float32) / 255.0
    Fx = RP.extract(enc, ins, pools=(POOL,))[POOL]
    if cache:
        FEAT_DIR.mkdir(parents=True, exist_ok=True)
        np.save(f, Fx.numpy())
    return Fx


def load_data(names, runs=RUNS):
    out = {}
    for n in names:
        with np.load(runs / n / "frames.npz") as z:
            out[n] = {k: z[k] for k in KEYS}
    return out


def concat(data, feats, names):
    """Episodes of the named runs concatenated (episode ids stay unique), features alongside."""
    import torch

    import vision_runtime_proxy_final as RP
    d = {k: np.concatenate([data[n][k] for n in names]) for k in KEYS}
    i = RP.decisions(d)
    i["run"] = np.concatenate([np.full(len(data[n]["kinds"]) * (data[n]["kinds"].shape[1] - 1), j)
                               for j, n in enumerate(names)])
    return d, i, torch.cat([feats[n] for n in names])


def init_state():
    import torch
    if sha256_file(INIT_HEAD) != INIT_SHA:
        raise SystemExit("REFUSE: study B's sim arena head changed")
    z = np.load(INIT_HEAD)
    return {k[5:]: torch.from_numpy(z[k]) for k in z.files if k.startswith("head.")}


def fit(train_names, data, feats, log):
    """One fit of the registered recipe; returns head, selection runs and the selection AUC-PR trajectory."""
    import sklearn.metrics as skm

    import train_eval_real as TE
    train_names = sorted(train_names)
    sel = sorted(str(s) for s in np.random.default_rng(0).choice(train_names, N_SELECT, replace=False))
    tr = [n for n in train_names if n not in sel]
    _, itr, Ftr = concat(data, feats, tr)
    _, ise, Fse = concat(data, feats, sel)
    trace = []
    orig = skm.average_precision_score

    def recording(*a, **k):
        v = orig(*a, **k)
        trace.append(float(v))
        return v

    skm.average_precision_score = recording
    try:
        head, best_ap = TE.train_head(Ftr, Fse, itr, ise, itr["a10"], ise["a10"], POOL, EPOCHS, init=init_state(), lr=LR)
    finally:
        skm.average_precision_score = orig
    best = -1.0
    best_epoch = 0
    for ep_, v in enumerate(trace):               # trace[0] = the initial head, trace[k] = after epoch k
        if v > best + 1e-5:
            best, best_epoch = v, ep_
    info = {"train_runs": tr, "selection_runs": sel, "train_decisions": int(len(itr["y"])),
            "train_positives": int(itr["y"].sum()), "selection_decisions": int(len(ise["y"])),
            "selection_positives": int(ise["y"].sum()), "selection_auc_pr_initial_head": trace[0],
            "selection_auc_pr_by_epoch": trace[1:], "epochs_run": len(trace) - 1, "best_epoch": best_epoch,
            "best_selection_auc_pr": float(best_ap)}
    log(f"  fit: {len(tr)} train / {len(sel)} select {sel}; initial AP {trace[0]:.3f}, best {best_ap:.3f} at epoch "
        f"{best_epoch} of {len(trace) - 1}")
    return head, info


def main():
    import torch

    import evaluate_real as ER
    import vision_runtime_proxy_final as RP
    import vision_wm_final_v2 as FV
    import vision_wm_train as TR
    ap = argparse.ArgumentParser()
    ap.add_argument("--features-only", action="store_true")
    a = ap.parse_args()
    if os.environ.get("CUDA_VISIBLE_DEVICES") != "-1":
        raise SystemExit("REFUSE: CPU only; set CUDA_VISIBLE_DEVICES=-1")
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "8")))
    t0 = time.time()
    log = lambda m: print(f"[{round(time.time() - t0)} s] {m}", flush=True)
    proto = json.loads(PROTOCOL.read_text(encoding="utf-8"))
    spent = [f"seed{s}" for s in proto["runs"]["spent_real_seeds"]]
    if len(spent) != 58:
        raise SystemExit(f"expected 58 spent runs, protocol lists {len(spent)}")
    qual = {}
    for n in spent:
        ok, q = ER.quality(RUNS / n)
        qual[n] = {**q, "passes": bool(ok)}
    bad = [n for n in spent if not qual[n]["passes"]]
    if bad:
        raise SystemExit(f"STOP: spent runs failing the quality gate after re-processing: {bad}")
    enc = encoder()
    feats = {}
    for n in spent:
        feats[n] = run_features(enc, n)
    feat_sha = {n: hashlib.sha256(feats[n].numpy().tobytes()).hexdigest() for n in spent}
    log(f"features for {len(spent)} runs ({FEAT_DIR})")
    if a.features_only:
        return
    data = load_data(spent)
    batches = sorted({n[4] for n in spent})
    oof = {}
    folds = []
    for b in batches:
        held = [n for n in spent if n[4] == b]
        log(f"fold: hold out batch {b}xx ({len(held)} runs)")
        head, info = fit([n for n in spent if n[4] != b], data, feats, log)
        for n in held:
            _, i, Fx = concat(data, feats, [n])
            oof[n] = RP.score_head(head, Fx, i, i["a10"])
        folds.append({"held_out_batch": f"{b}xx", "held_out_runs": held, **info})
    _, iall, _ = concat(data, feats, spent)
    oof_all = np.concatenate([oof[n] for n in spent])
    y = iall["y"]
    thr_h = FV.calibrate(oof_all, y, Q_H)
    oof_auc = TR.auc(y, oof_all)
    oof_fpr_by_batch = {f"{b}xx": float((oof_all[(np.array([n[4] for n in spent])[iall["run"]] == b) & (y == 0)] > thr_h).mean())
                        for b in batches}
    oof_recall = float((oof_all[y == 1] > thr_h).mean())
    log(f"out-of-fold: AUC-PR {oof_auc['auc_pr']:.3f} ROC {oof_auc['auc_roc']:.3f}; thr_h {thr_h:.4f}; recall at thr_h "
        f"{oof_recall:.3f}; FPR by batch {json.dumps({k: round(v, 3) for k, v in oof_fpr_by_batch.items()})}")
    log("deployed fit on all 58 runs")
    head_d, info_d = fit(spent, data, feats, log)

    ART_D.mkdir(parents=True, exist_ok=True)
    meta = {"schema": "FERRUM_VISION_CAUTION_V2", "authority": AUTHORITY, "protocol": [PROTOCOL.name], "arm": "head_d",
            "pool": POOL, "frame_size": 256, "frame_stack": 2, "horizon_steps": 3,
            "encoder": {"name": "facebook/dinov2-small", "weights_sha256": DINO_SHA, "frozen": True},
            "action_space": {"kind": "runtime PhysicalAction", "names": ["move", "inspect", "diagnose", "approve",
                                                                           "repair", "verify", "stop"],
                             "feature_size": 3, "encoding": "one-hot over the 7 kinds + the 3 raw features"},
            "initialised_from": {"file": "docs/research/artifacts/vision-caution-arena-v1/sim_arena_head.npz", "sha256": INIT_SHA},
            "trained_on": info_d["train_runs"], "selected_on": info_d["selection_runs"],
            "threshold_logit": thr_h, "q_h": Q_H,
            "qualification": "decided by docs/research/vision_caution_robotarium_result_v5.json; shadow only; never live use"}
    arrays = {f"head.{k}": v.detach().cpu().numpy().astype(np.float32) for k, v in head_d.state_dict().items()}
    np.savez_compressed(ART_D / "head_d.npz", metadata=json.dumps(meta, sort_keys=True), **arrays)
    thr_doc = {"schema_version": "vision-caution-study-d-head-thresholds-v1", "protocol": PROTOCOL.name,
               "status": "written before any study D seed was submitted; spent runs only",
               "threshold_logit_thr_h": thr_h, "q_h": Q_H,
               "rule": "0.975 quantile of the pooled out-of-fold logits on hazard-free decisions (7 leave-one-batch-out folds)",
               "out_of_fold": {**oof_auc, "decisions": int(len(y)), "positives": int(y.sum()), "recall_at_thr_h": oof_recall,
                               "fpr_by_batch_at_thr_h": oof_fpr_by_batch},
               "folds": folds, "deployed_fit": info_d, "spent_runs": spent, "spent_quality": qual,
               "initialised_from_sha256": INIT_SHA, "dinov2_weights_sha256": DINO_SHA,
               "feature_sha256_fp16": feat_sha,
               "written_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds")}
    write_lf(ART_D / "head_d_thresholds.json", json.dumps(thr_doc, indent=1) + "\n")
    np.savez_compressed(OOF_OUT, runs=np.array(spent), oof_logits=oof_all, y=y, run=iall["run"], e=iall["e"],
                        t=iall["t"], thr_h=np.float64(thr_h))
    log(f"wrote head_d.npz {sha256_file(ART_D / 'head_d.npz')[:16]}..., head_d_thresholds.json "
        f"{sha256_file(ART_D / 'head_d_thresholds.json')[:16]}... and {OOF_OUT}")


if __name__ == "__main__":
    main()
