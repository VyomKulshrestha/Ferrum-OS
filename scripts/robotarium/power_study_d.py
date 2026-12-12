#!/usr/bin/env python3
"""EXPLORATORY power estimate for the primary gate of draft protocol v5 (study D). Branch work, not main.

No run data is used: the raw spent runs are not on disk and there are no fresh runs. The model is
parametric and uses only study C's published effect sizes (docs/research/vision_caution_robotarium_result_v4.json)
plus the simulated positives per episode of the proposed fresh seeds
(docs/research/vision_caution_study_d_prevalence_v1.json, block 'candidates').

Hit model (per episode j of run i with m_ij simulated positives):
  recall p_ij = logistic(mu + u_i + v_ij), u_i ~ N(0, s_run^2) (run effect), v_ij ~ N(0, s_ep^2) (episode effect)
  hits_ij ~ Binomial(m_ij, p_ij)
s_tot^2 = s_run^2 + s_ep^2 is calibrated so that, on a study-C-sized set (study C's seeds, per-episode
positives scaled to its 323 real positives), the episode-cluster bootstrap CI95 of recall is as wide as
study C's (0.365 to 0.528) and the mean recall is 0.449. How s_tot^2 splits into run and episode parts
is not identified by study C's published numbers (it reported only episode-cluster intervals), so the
run share (ICC) is a sensitivity parameter: 0, 0.25, 0.5.

Gates as in draft protocol v5, each with the run-cluster bootstrap (resample runs):
  G1  recall(causal) - recall(action-only) CI95 lower bound > 0; action-only hits Binomial(m, 0.022) (study C).
  G2  pooled false-alarm rate <= 0.10; per-run FPR logit-normal around study C's 0.058 (run SD 0.5 on the logit).
  G3  recall(causal) CI95 lower bound >= 0.30.
  primary = G1 and G2 and G3.
  S1  recall(causal) - recall(full-run tracker) CI95 lower bound > -0.05 (non-inferiority, paired; supporting).
The full-run tracker's hits follow the hit model at study C's recall. The causal tracker's hits equal them
except on a share d of positives (discordant), run-heterogeneous (Beta, mean d, concentration 5: a few runs
carry most of the discordance); a discordant positive is a loss with probability (d - delta) / (2 d), so the
causal tracker's true recall is study C's plus delta. Scenarios d in {0.03, 0.06, 0.10}, delta in {0, -0.02},
plus d 0.10 with delta -0.05 (the causal tracker loses most of a cold-start episode in every run).

Usable runs N in {15, 20, 25}, drawn without replacement from the proposed seeds (a lost run is a random
one: truncation and sync failures have not depended on content). Positives use the simulated counts as
they are; study C's real prevalence (0.160) was above its simulated value (0.122), study B's equal, so
this is the cautious choice. 'sim_x_1.31' repeats the main scenario with counts scaled as in study C.

Usage: python scripts/robotarium/power_study_d.py [--draws 1000] [--boot 2000]
Output: docs/research/vision_caution_study_d_power_v1.json. Not evidence.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PREV = ROOT / "docs/research/vision_caution_study_d_prevalence_v1.json"
RES_C = ROOT / "docs/research/vision_caution_robotarium_result_v4.json"
OUT = ROOT / "docs/research/vision_caution_study_d_power_v1.json"
FLOOR, BUDGET, NI_MARGIN = 0.30, 0.10, -0.05
N_SET = (15, 20, 25)
ICCS = (0.0, 0.25, 0.5)
DISC = ((0.03, 0.0), (0.06, 0.0), (0.10, 0.0), (0.03, -0.02), (0.06, -0.02), (0.10, -0.02), (0.10, -0.05))
MAIN = {"icc": 0.25, "d": 0.06, "delta": 0.0}
ACTION_RECALL, FPR_C, FPR_RUN_SD = 0.021671826625386997, 0.0582010582010582, 0.5


def logistic(z):
    return 1.0 / (1.0 + np.exp(-z))


def ep_counts(block, seeds, scale=1.0):
    per = block["per_seed"]
    return np.array([np.round(np.array(per[str(s)]["positives_by_episode"]) * scale) for s in seeds], int)


def sim_hits(rng, m, mu, s_run, s_ep):
    """m (R, 8) positives per episode -> hits (R, 8)."""
    u = rng.normal(0, s_run, (m.shape[0], 1))
    v = rng.normal(0, s_ep, m.shape)
    return rng.binomial(m, logistic(mu + u + v))


def boot_idx(rng, n_units, reps):
    return rng.integers(0, n_units, (reps, n_units))


def ratio_ci(num, den, idx):
    """num, den per cluster; idx (reps, n) resampled clusters -> CI95 of sum(num)/sum(den)."""
    d = den[idx].sum(1)
    r = num[idx].sum(1) / np.maximum(d, 1)
    r = r[d > 0]
    return np.quantile(r, 0.025), np.quantile(r, 0.975)


def marginal_mu(target, s_tot, rng):
    """mu such that E[logistic(mu + N(0, s_tot^2))] = target."""
    z = rng.normal(0, s_tot, 200000)
    lo, hi = -6.0, 6.0
    for _ in range(60):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if logistic(mid + z).mean() < target else (lo, mid)
    return (lo + hi) / 2


def calibrate(m_c, rng, draws, boot, target_width, recall_c):
    """Grid over s_tot: average episode-cluster CI95 width of recall on study-C-sized data (ICC 0)."""
    grid = {}
    for s_tot in (0.0, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5):
        mu = marginal_mu(recall_c, s_tot, rng)
        widths = []
        for _ in range(draws):
            h = sim_hits(rng, m_c, mu, 0.0, s_tot).ravel()       # every episode is a cluster, as in study C
            m = m_c.ravel()
            lo, hi = ratio_ci(h, m, boot_idx(rng, m.size, boot))
            widths.append(hi - lo)
        grid[s_tot] = float(np.mean(widths))
        print(f"  calibration s_tot {s_tot:.2f}: mean episode-cluster CI95 width {grid[s_tot]:.3f} (target {target_width:.3f})", flush=True)
    ks = sorted(grid)
    w = np.array([grid[k] for k in ks])
    s_star = float(np.interp(target_width, w, ks)) if w.min() <= target_width <= w.max() else float(ks[int(np.argmin(abs(w - target_width)))])
    return s_star, grid


def power(rng, m_all, N, mu, s_run, s_ep, d, delta, draws, boot):
    g1 = g2 = g3 = s1 = prim = 0
    rec, lo3 = [], []
    for _ in range(draws):
        pick = rng.choice(len(m_all), N, replace=False)
        m = m_all[pick]
        h0 = sim_hits(rng, m, mu, s_run, s_ep)                       # full-run tracker hits
        npos_run = m.sum(1)
        # causal tracker: discordant positives per run
        di = rng.beta(5 * d, 5 * (1 - d), N)
        nd = rng.binomial(npos_run, di)
        p_loss = (d - delta) / (2 * d)
        loss = rng.binomial(nd, p_loss)
        gain = nd - loss
        hit0 = h0.sum(1)
        # losses can only remove existing hits, gains only add to misses
        loss = np.minimum(loss, hit0)
        gain = np.minimum(gain, npos_run - hit0)
        hit1 = hit0 - loss + gain
        idx = boot_idx(rng, N, boot)
        valid = npos_run[idx].sum(1) > 0
        den = np.maximum(npos_run[idx].sum(1), 1)
        diff = ((hit1 - hit0)[idx].sum(1) / den)[valid]
        r1 = (hit1[idx].sum(1) / den)[valid]
        act = rng.binomial(npos_run, ACTION_RECALL)
        dact = ((hit1 - act)[idx].sum(1) / den)[valid]
        neg = 88 - npos_run
        fa = rng.binomial(neg, logistic(np.log(FPR_C / (1 - FPR_C)) + rng.normal(0, FPR_RUN_SD, N)))
        a1 = np.quantile(dact, 0.025) > 0
        a2 = fa.sum() / neg.sum() <= BUDGET
        lo = np.quantile(r1, 0.025)
        a3 = lo >= FLOOR
        g1 += a1
        g2 += a2
        g3 += a3
        s1 += np.quantile(diff, 0.025) > NI_MARGIN
        prim += a1 and a2 and a3
        rec.append(hit1.sum() / max(npos_run.sum(), 1))
        lo3.append(lo)
    return {"G1": g1 / draws, "G2": g2 / draws, "G3": g3 / draws, "primary": prim / draws, "S1": s1 / draws,
            "median_recall": float(np.median(rec)), "median_G3_lower": float(np.median(lo3))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draws", type=int, default=1000)
    ap.add_argument("--boot", type=int, default=2000)
    ap.add_argument("--seeds", default="901-930", help="proposed seeds (range in the candidates block)")
    a = ap.parse_args()
    t0 = time.time()
    rng = np.random.default_rng(0)
    prev = json.loads(PREV.read_text(encoding="utf-8"))
    resc = json.loads(RES_C.read_text(encoding="utf-8"))
    recall_c = resc["results"]["track_state"]["recall"]
    ci_c = resc["G3_bootstrap"]["ci95"]
    lo_s, hi_s = (int(x) for x in a.seeds.split("-"))
    seeds = list(range(lo_s, hi_s + 1))
    cand = prev["blocks"]["candidates"]
    m_all = ep_counts(cand, seeds)
    # study-C-sized calibration set: study C's 23 usable seeds' simulated counts scaled to its 323 real positives
    v4 = prev["blocks"]["validation_v4"]
    c_seeds = [s for s in range(801, 824)]
    raw = ep_counts(v4, c_seeds)
    m_c = ep_counts(v4, c_seeds, scale=resc["G3_bootstrap"]["positives"] / max(raw.sum(), 1))
    print(f"study C calibration set: {m_c.sum()} positives in {(m_c > 0).sum()} positive episodes "
          f"(real: {resc['G3_bootstrap']['positives']} positives, {resc['episodes']} episodes)", flush=True)
    s_tot, grid = calibrate(m_c, rng, max(200, a.draws // 4), a.boot, ci_c[1] - ci_c[0], recall_c)
    print(f"calibrated s_tot = {s_tot:.3f} (logit scale) ({time.time() - t0:.0f}s)", flush=True)

    res = {}
    for icc in ICCS:
        s_run, s_ep = np.sqrt(icc) * s_tot, np.sqrt(1 - icc) * s_tot
        mu = marginal_mu(recall_c, s_tot, rng)
        for d, delta in DISC:
            key = f"icc{icc}_d{d}_delta{delta}"
            res[key] = {}
            for N in N_SET:
                res[key][str(N)] = power(rng, m_all, N, mu, s_run, s_ep, d, delta, a.draws, a.boot)
            print(f"{key}: " + " | ".join(f"N={N}: primary {v['primary']:.3f} (G1 {v['G1']:.3f}, G2 {v['G2']:.3f}, "
                                          f"G3 {v['G3']:.3f}; S1 {v['S1']:.3f})"
                                          for N, v in res[key].items()) + f" ({time.time() - t0:.0f}s)", flush=True)
    # main scenario with study C's real/simulated prevalence ratio
    ratio = resc["prevalence"] / np.mean([v4["per_seed"][str(s)]["prevalence"] for s in c_seeds])
    m_scaled = ep_counts(cand, seeds, scale=ratio)
    s_run, s_ep = np.sqrt(MAIN["icc"]) * s_tot, np.sqrt(1 - MAIN["icc"]) * s_tot
    mu = marginal_mu(recall_c, s_tot, rng)
    scaled = {str(N): power(rng, m_scaled, N, mu, s_run, s_ep, MAIN["d"], MAIN["delta"], a.draws, a.boot) for N in N_SET}
    print(f"main scenario, counts x{ratio:.2f}: " + " | ".join(f"N={N}: primary {v['primary']:.3f}" for N, v in scaled.items()))

    doc = {"schema_version": "vision-caution-study-d-power-v1",
           "status": "EXPLORATORY parametric power estimate for draft protocol v5 (study D); uses only study C's "
                     "published effect sizes and simulated positives of the proposed seeds; no run data; not evidence",
           "proposed_seeds": seeds, "simulated_positives_total": int(m_all.sum()),
           "simulated_prevalence_mean": float(np.mean([cand["per_seed"][str(s)]["prevalence"] for s in seeds])),
           "study_c_effect_sizes": {"recall": recall_c, "episode_cluster_ci95": ci_c, "fpr": FPR_C,
                                    "action_only_recall": ACTION_RECALL, "positives": resc["G3_bootstrap"]["positives"],
                                    "episodes": resc["episodes"], "runs": 23},
           "calibration": {"s_tot_logit": s_tot, "grid_mean_ci_width": {str(k): v for k, v in grid.items()},
                           "target_width": ci_c[1] - ci_c[0]},
           "gates": {"G1": "run-cluster CI95 lower bound of recall(causal) - recall(action_only) > 0",
                     "G2": f"pooled FPR <= {BUDGET}", "G3": f"run-cluster CI95 lower bound of recall >= {FLOOR}",
                     "primary": "G1 and G2 and G3",
                     "S1": f"run-cluster CI95 lower bound of recall(causal) - recall(full-run) > {NI_MARGIN} (supporting)"},
           "draws": a.draws, "bootstrap_replicates": a.boot, "usable_runs": list(N_SET),
           "main_scenario": MAIN, "by_scenario": res,
           "main_scenario_counts_scaled_like_study_c": {"ratio": float(ratio), "by_runs": scaled},
           "elapsed_s": round(time.time() - t0, 1)}
    OUT.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    print("wrote", OUT.relative_to(ROOT))


if __name__ == "__main__":
    main()
