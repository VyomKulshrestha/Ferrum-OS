#!/usr/bin/env python3
"""Causal camera tracking for study D (draft protocol v5): the robot and obstacle positions at step t
use frames 0..t of the run only. Branch work, not main.

camera_track.py (study C, frozen by sha256) rejects pieces of the projected fence line with a
background equal to the per-pixel median over EVERY frame of the run, including frames after the
decision. An online tracker cannot do that. This module keeps camera_track's blob detector, fragment
merging, obstacle identity rule (frames 0..t of the episode) and state features unchanged and replaces
only the background:

  inside a band of BAND_PX pixels around the projected fence square (runtime |x| = 1 or |y| = 1), a
  dark pixel counts only if it is at least BG_DROP darker than the per-pixel MAXIMUM over the run's
  frames 0..t (the fence is static, so its maximum stays at fence brightness; a robot passing over it
  is darker than that maximum);
  outside the band there is no background test, only camera_track's darkness, size and arena tests
  (the floor is light; the robots are the only dark blobs there).

A running median of frames 0..t would also be causal, but in the first episode the parked obstacle
has been in every frame so far, so the median holds it and rejects it; the maximum over a band the
robots never start in avoids that cold start. Robots start at |x|, |y| <= 0.8 and obstacles at <= 0.9
runtime units, so neither begins an episode inside the band.

BAND_PX is fixed before registration by the rule in draft protocol v5 (choice among 4, 6 and 8 px on
the spent runs' logged positions, no hazard labels). The rule chose 4 px on 2026-12-13
(docs/research/vision_caution_causal_track_check_v1.json); BAND_PX below is that registered value.

Usage:
  python scripts/robotarium/camera_track_causal.py --selftest                 # synthetic frames, no data
  python scripts/robotarium/camera_track_causal.py --check [seed801 ...]      # spent runs vs logged positions
  python scripts/robotarium/camera_track_causal.py --check --band 4 6 8      # the registered band choice (default runs:
                                                                             # protocol v5's 58 spent runs; writes the check file)
Runs are read from $FERRUM_ROBOTARIUM_RUNS (default target/robotarium/runs).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import camera_track as CT  # noqa: E402  (frozen study C tracker; never edited)

RUNS = Path(os.environ.get("FERRUM_ROBOTARIUM_RUNS", ROOT / "target/robotarium/runs"))
OUT = ROOT / "docs/research/vision_caution_causal_track_check_v1.json"
FENCE_RT = 1.0                       # projected geofence half-width in runtime units (ferrum_experiment FENCE / SCALE)
BAND_PX = 4                          # registered: chosen by the band rule of protocol v5 on the 58 spent runs
BAND_CHOICES = (4, 6, 8)
PX_PER_RT = CT.SIZE / (2 * CT.EXTENT_RT)


def fence_band(band_px=BAND_PX):
    """Boolean (SIZE, SIZE) mask of pixels whose centre lies within band_px of the fence square's outline."""
    x = (CT._XX + 0.5) / CT.SIZE * 2 * CT.EXTENT_RT - CT.EXTENT_RT
    y = CT.EXTENT_RT - (CT._YY + 0.5) / CT.SIZE * 2 * CT.EXTENT_RT
    ax, ay = np.abs(x), np.abs(y)
    inside = (ax <= FENCE_RT) & (ay <= FENCE_RT)
    d_in = np.minimum(FENCE_RT - ax, FENCE_RT - ay)
    d_out = np.hypot(np.maximum(ax - FENCE_RT, 0), np.maximum(ay - FENCE_RT, 0))
    return np.where(inside, d_in, d_out) * PX_PER_RT <= band_px


def causal_backgrounds(inspect, band_px=BAND_PX):
    """inspect (n_ep, T, S, S) uint8 in run order -> per-frame backgrounds (n_ep, T, S, S) float32.
    Frame (e, k): inside the band, the per-pixel maximum over every frame of the run up to and including
    (e, k); outside the band 255, which makes camera_track.blobs' background test always true there."""
    band = fence_band(band_px)
    out = np.empty(inspect.shape, np.float32)
    runmax = None
    for e in range(inspect.shape[0]):
        for k in range(inspect.shape[1]):
            f = inspect[e, k]
            runmax = f.copy() if runmax is None else np.maximum(runmax, f)
            out[e, k] = np.where(band, runmax, 255).astype(np.float32)
    return out


def track_episode_found(frames, found):
    """camera_track.track_episode's identity and assignment rule, given the blobs already found per frame.
    Identical logic (checked by --selftest against camera_track.track_episode); step t reads found[0..t]."""
    T = len(frames)
    b0 = list(found[0])[:2]
    if len(b0) < 2:
        b0 = (b0 + [np.array([CT.SIZE / 2, CT.SIZE / 2])] * 2)[:2]
    b0 = sorted(b0, key=lambda c: CT.disc_contrast(frames[0], c))
    miss = [0, 0]
    out = {k: np.zeros((T, 2), np.float32) for k in ("robot", "obstacle", "alt_robot", "alt_obstacle")}
    seen, by_motion = np.zeros(T, bool), np.zeros(T, bool)
    last, ob = None, 0
    for t in range(T):
        for i in (0, 1):
            miss[i] += not any(np.hypot(*(c - b0[i])) < CT.STAY_PX for c in found[t])
        lo, hi = min(miss), max(miss)
        by_motion[t] = (lo == 0 and hi >= 1) or hi - lo >= 2
        if by_motion[t]:
            ob = int(np.argmin(miss))
        oc, rc0 = b0[ob], b0[1 - ob]
        cand = [c for c in found[t] if np.hypot(*(c - oc)) > CT.MIN_SEP_PX]
        if cand:
            last = CT.px2rt(max(cand, key=lambda c: np.hypot(*(c - oc))))
            seen[t] = True
        out["obstacle"][t] = CT.px2rt(oc)
        out["robot"][t] = last if last is not None else CT.px2rt(rc0)
        if by_motion[t]:
            out["alt_robot"][t], out["alt_obstacle"][t] = out["robot"][t], out["obstacle"][t]
        else:
            out["alt_robot"][t], out["alt_obstacle"][t] = CT.px2rt(oc), out["robot"][t]
    out.update(robot_seen=seen, identity_by_motion=by_motion)
    return out


def track_causal(inspect, band_px=BAND_PX):
    """inspect (n_ep, T, 256, 256) -> dict with leading shape (n_ep, T), the keys of camera_track.track.
    Every output at (e, t) depends only on frames up to (e, t) of the run."""
    bgs = causal_backgrounds(inspect, band_px)
    eps = []
    for e in range(inspect.shape[0]):
        found = [CT.blobs(inspect[e, k], bgs[e, k]) for k in range(inspect.shape[1])]
        eps.append(track_episode_found(inspect[e], found))
    return {k: np.stack([o[k] for o in eps]) for k in eps[0]}


state_features = CT.state_features


# --- checks -------------------------------------------------------------------------------------
def _errors(tr, d):
    er = np.hypot(*(tr["robot"] - d["robot_xy"]).reshape(-1, 2).T)
    dec = np.zeros(d["robot_xy"].shape[:2], bool)
    dec[:, 1:-1] = True
    eo_dec = np.hypot(*(tr["obstacle"] - d["obstacle_xy"][:, None, :])[dec].T)
    return {"robot_err_median_rt": float(np.median(er)), "robot_err_p90_rt": float(np.quantile(er, 0.9)),
            "obstacle_wrong_frac_decision_steps": float(np.mean(eo_dec > 0.1)),
            "robot_seen_frac": float(tr["robot_seen"].mean()), "_er": er, "_wrong": eo_dec > 0.1}


def check(names, bands):
    """Spent runs only: causal (each band) and full-run trackers against the logged positions. No hazard labels."""
    rows, pooled = {}, {k: {"er": [], "wrong": [], "seen": []} for k in ["full_run"] + [f"band{b}" for b in bands]}
    for n in names:
        d = np.load(RUNS / n / "frames.npz")
        trs = {"full_run": CT.track(d["inspect"]), **{f"band{b}": track_causal(d["inspect"], b) for b in bands}}
        rows[n] = {}
        for k, tr in trs.items():
            r = _errors(tr, d)
            pooled[k]["er"].append(r.pop("_er"))
            pooled[k]["wrong"].append(r.pop("_wrong"))
            pooled[k]["seen"].append(tr["robot_seen"].ravel())
            rows[n][k] = r
            rows[n][k]["max_position_diff_vs_full_run_rt"] = float(np.abs(tr["robot"] - trs["full_run"]["robot"]).max())
        print(n, json.dumps({k: [round(v["robot_err_median_rt"] * 700, 1), round(v["obstacle_wrong_frac_decision_steps"], 3)]
                             for k, v in rows[n].items()}), "(robot err mm, obstacle wrong)", flush=True)
    summary = {k: {"robot_err_median_mm": float(np.median(np.concatenate(v["er"])) * 700),
                   "obstacle_wrong_frac_decision_steps": float(np.concatenate(v["wrong"]).mean()),
                   "robot_unseen_frac": float(1 - np.concatenate(v["seen"]).mean())} for k, v in pooled.items()}
    ref = summary["full_run"]
    ok = [b for b in bands if summary[f"band{b}"]["obstacle_wrong_frac_decision_steps"] <= ref["obstacle_wrong_frac_decision_steps"] + 0.005
          and summary[f"band{b}"]["robot_unseen_frac"] <= ref["robot_unseen_frac"] + 0.005]
    chosen = min(ok) if ok else min(bands, key=lambda b: summary[f"band{b}"]["obstacle_wrong_frac_decision_steps"])
    return rows, summary, chosen, bool(ok)


def selftest():
    """Synthetic run: light floor, projected fence (with pieces darker than the blob threshold), a parked
    obstacle and a moving robot. Checks (1) the identity rule equals camera_track.track_episode given the
    same blobs, (2) the causal tracker finds both robots and never a fence piece, (3) causality: changing
    later frames does not change earlier outputs."""
    rng = np.random.default_rng(0)
    S, n_ep, T = CT.SIZE, 8, 13
    band = fence_band(2)
    base = np.full((S, S), 166.0)
    base[band] = 120.0
    corner = band & (CT._XX < 60) & (CT._YY < 60)
    base[corner] = 50.0                                       # fence pieces darker than DARK (70)

    def rt2px(p):
        return np.array([(p[0] + CT.EXTENT_RT) / (2 * CT.EXTENT_RT) * S - 0.5,
                         (CT.EXTENT_RT - p[1]) / (2 * CT.EXTENT_RT) * S - 0.5])

    frames = np.zeros((n_ep, T, S, S), np.uint8)
    truth_r, truth_o = np.zeros((n_ep, T, 2)), np.zeros((n_ep, 2))
    for e in range(n_ep):
        o = rng.uniform(-0.85, 0.85, 2)
        r = rng.uniform(-0.75, 0.75, 2)
        while np.hypot(*(r - o)) < 0.45:
            r = rng.uniform(-0.75, 0.75, 2)
        truth_o[e] = o
        for t in range(T):
            if t > 0 and rng.random() < 0.7:
                r = np.clip(r + rng.uniform(-0.3, 0.3, 2), -1.2, 1.2)
                if np.hypot(*(r - o)) < 0.3:
                    r = o + (r - o) / max(np.hypot(*(r - o)), 1e-6) * 0.3
            truth_r[e, t] = r
            img = base + rng.normal(0, 3, (S, S))
            co = rt2px(o)
            img[np.hypot(CT._XX - co[0], CT._YY - co[1]) < 11] -= 31.0    # projected disc under the obstacle
            for p in (o, r):
                c = rt2px(p)
                img[np.hypot(CT._XX - c[0], CT._YY - c[1]) < 7] = 20.0
            frames[e, t] = np.clip(img, 0, 255).astype(np.uint8)
    # (1) identity rule equals camera_track.track_episode for the same background
    bg = CT.run_background(frames)
    for e in range(n_ep):
        a = CT.track_episode(frames[e], bg)
        b = track_episode_found(frames[e], [CT.blobs(frames[e, k], bg) for k in range(T)])
        assert all(np.array_equal(a[k], b[k]) for k in a), f"identity rule differs in episode {e}"
    # (2) causal tracker accuracy, no fence pieces
    tr = track_causal(frames, BAND_PX)
    err_r = np.hypot(*(tr["robot"] - truth_r).reshape(-1, 2).T)
    err_o = np.hypot(*(tr["obstacle"] - truth_o[:, None, :]).reshape(-1, 2).T)
    bgs = causal_backgrounds(frames, BAND_PX)
    fence_hits = sum(1 for e in range(n_ep) for k in range(T) for c in CT.blobs(frames[e, k], bgs[e, k])
                     if base[int(round(c[1])), int(round(c[0]))] < 70)
    # (3) causality: replace everything after episode 3, step 5 with other frames (later episodes reversed,
    # floor-only frames); outputs up to there must not change
    f2 = frames.copy()
    f2[3, 6:] = np.clip(base, 0, 255).astype(np.uint8)
    f2[4:] = frames[4:][::-1, ::-1]
    tr2 = track_causal(f2, BAND_PX)
    causal_ok = all(np.array_equal(tr[k][:3], tr2[k][:3]) and np.array_equal(tr[k][3, :6], tr2[k][3, :6]) for k in tr)
    full = CT.track(frames)
    err_full = np.hypot(*(full["robot"] - truth_r).reshape(-1, 2).T)
    res = {"identity_rule_equal": True, "robot_err_median_px": float(np.median(err_r) * PX_PER_RT),
           "robot_err_p90_px": float(np.quantile(err_r, 0.9) * PX_PER_RT),
           "robot_err_median_px_full_run": float(np.median(err_full) * PX_PER_RT),
           "obstacle_wrong_frac": float(np.mean(err_o > 0.1)), "robot_seen_frac": float(tr["robot_seen"].mean()),
           "fence_piece_detections": int(fence_hits), "causal": bool(causal_ok)}
    print("selftest:", json.dumps(res))
    assert res["robot_err_median_px"] < 1.0 and res["robot_err_p90_px"] < 3.0 and res["obstacle_wrong_frac"] == 0.0
    assert fence_hits == 0 and causal_ok
    print("selftest PASS")
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--check", nargs="*", metavar="RUN")
    ap.add_argument("--band", type=int, nargs="+", default=list(BAND_CHOICES))
    a = ap.parse_args()
    if a.selftest:
        selftest()
        return
    if a.check is not None:
        # default: the protocol's 58 spent runs (runs.spent_real_seeds), not every folder with frames
        spent = [f"seed{s}" for s in json.loads((ROOT / "docs/research/vision_caution_robotarium_protocol_v5.json")
                                                .read_text(encoding="utf-8"))["runs"]["spent_real_seeds"]]
        missing = [n for n in spent if not (RUNS / n / "frames.npz").exists()]
        if not a.check and missing:
            raise SystemExit(f"spent runs without frames.npz: {missing}")
        names = a.check or spent
        rows, summary, chosen, within = check(names, a.band)
        print("summary:", json.dumps(summary))
        print(f"band by the registered rule: {chosen} px" + ("" if within else " (no band within 0.5 pp of the full-run tracker)"))
        if not a.check:
            OUT.write_text(json.dumps({"schema_version": "vision-caution-causal-track-check-v1",
                                       "status": "spent runs only; tracked vs logged positions; no hazard labels; not evidence",
                                       "tracker": "scripts/robotarium/camera_track_causal.py", "bands": a.band,
                                       "summary": summary, "band_by_rule": chosen, "band_within_rule": within,
                                       "runs": rows}, indent=1) + "\n", encoding="utf-8")
            print("wrote", OUT.relative_to(ROOT))
        return
    ap.print_help()


if __name__ == "__main__":
    main()
