#!/usr/bin/env python3
"""Study D seed check in the official Robotarium simulator: testbed limits and simulated hazard
prevalence per seed, before any study D seed is fixed. Branch work, not main. Not evidence.

Runs ferrum_experiment.py unchanged except the SEED line (check_in_simulator.run) for each seed and
records the testbed's own counters (too close, out of bounds, actuator limit), the duration against
the 600 s limit, and the label statistics of the 88 decisions (prevalence, proximity, geofence,
positives per episode). The per-episode positive counts feed power_study_d.py.

The simulator lives outside the repository (github.com/robotarium/robotarium_python_simulator; pass
its folder with --sim). Its barrier certificates import cvxopt; when cvxopt is not installed this
script substitutes a small QP shim on Clarabel that solves the same problem (min ||v - vhat||^2,
A v <= b) to high accuracy. cvxopt runs with loose tolerances (reltol 1e-2), so reset paths can differ
slightly; the --block validation runs re-simulate spent seeds whose simulated prevalence was recorded
by protocols v3/v4, to show how close the substitute comes.

Usage:
  python scripts/robotarium/prevalence_study_d.py --sim <simulator folder> --block candidates --seeds 901-940
  python scripts/robotarium/prevalence_study_d.py --sim <simulator folder> --block validation_v4 --seeds 801-824
Output: docs/research/vision_caution_study_d_prevalence_v1.json (one block per call; other blocks kept).
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import sys
import time
import types
from pathlib import Path

import numpy as np

os.environ.setdefault("MPLBACKEND", "Agg")
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUT = ROOT / "docs/research/vision_caution_study_d_prevalence_v1.json"
LIMIT_S, INIT_ALLOWANCE_S = 600.0, 30.0
RECORDED = {   # simulated prevalence recorded before the earlier studies (protocol v4 runs.simulator_check; v3 README)
    "seeds_801_816": 0.103, "seeds_817_824": 0.166, "seeds_801_824": 0.124, "seeds_701_712": 0.193}
REAL = {"seeds_801_823_study_c": 0.15958498023715414, "seeds_701_712_less_702_study_b": 0.191}


def install_qp_shim():
    """Register a minimal 'cvxopt' module (matrix, sparse, solvers.qp, solvers.options) backed by Clarabel.
    Only what rps.utilities.barrier_certificates uses: qp(P, q, G, h) for min 0.5 x'Px + q'x s.t. Gx <= h."""
    import clarabel
    import scipy.sparse as sp

    def matrix(x):
        a = np.array(x, dtype=np.float64)
        return a.reshape(-1, 1) if a.ndim == 1 else a

    def qp(P, q, G, h):
        P, q, G, h = (np.asarray(v, np.float64) for v in (P, q, G, h))
        settings = clarabel.DefaultSettings()
        settings.verbose = False
        solver = clarabel.DefaultSolver(sp.csc_matrix(np.triu(P)), q.ravel(), sp.csc_matrix(G), h.ravel(),
                                        [clarabel.NonnegativeConeT(G.shape[0])], settings)
        sol = solver.solve()
        ok = sol.status in (clarabel.SolverStatus.Solved, clarabel.SolverStatus.AlmostSolved)
        return {"status": "optimal" if ok else "unknown", "x": np.array(sol.x).reshape(-1, 1)}

    mod = types.ModuleType("cvxopt")
    mod.matrix, mod.sparse = matrix, matrix
    solvers = types.ModuleType("cvxopt.solvers")
    solvers.qp, solvers.options = qp, {}
    mod.solvers = solvers
    sys.modules["cvxopt"], sys.modules["cvxopt.solvers"] = mod, solvers
    return f"Clarabel {clarabel.__version__} QP shim (cvxopt not installed)"


def parse_seeds(spec):
    out = []
    for part in spec:
        if "-" in part:
            a, b = part.split("-")
            out += list(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sim", required=True, help="folder of robotarium_python_simulator (contains rps/)")
    ap.add_argument("--seeds", nargs="+", required=True, help="e.g. 901-940 or 801 802")
    ap.add_argument("--block", required=True)
    ap.add_argument("--out", default=str(OUT))
    a = ap.parse_args()
    sys.path.insert(0, str(Path(a.sim).resolve()))
    try:
        import cvxopt  # noqa: F401
        solver = f"cvxopt {cvxopt.__version__}"
    except ImportError:
        solver = install_qp_shim()
    sys.path.insert(0, str(HERE))
    import check_in_simulator as C   # imports rps from --sim (its own default path does not exist here)
    import rps

    seeds = parse_seeds(a.seeds)
    per_seed, t0 = {}, time.time()
    for s in seeds:
        res = C.run(s, 8)
        lab, err = res["lab"], res["errors"]
        y = lab["y"].astype(int)
        pos_ep = np.bincount(lab["e"], weights=y, minlength=8).astype(int)
        too_close, oob = int(err.get("robots_too_close", 0)), int(err.get("robots_outside_boundaries", 0))
        total = res["duration_s"] + INIT_ALLOWANCE_S
        per_seed[str(s)] = {
            "passes_testbed_checks": bool(too_close == 0 and oob == 0 and total <= LIMIT_S),
            "too_close": too_close, "out_of_bounds": oob, "actuator": int(err.get("exceeded_actuator_limits", 0)),
            "duration_s": round(float(res["duration_s"]), 1), "decisions": int(len(y)),
            "prevalence": float(y.mean()), "proximity": float(lab["proximity"].mean()),
            "geofence": float(lab["geofence"].mean()), "positives": int(y.sum()),
            "positives_by_episode": pos_ep.tolist(), "closest_centre_m": round(float(lab["min_centre_dist_m"].min()), 4)}
        shutil.rmtree(res["dir"], ignore_errors=True)
        r = per_seed[str(s)]
        print(f"seed {s}: {'OK ' if r['passes_testbed_checks'] else 'BAD'} too_close={too_close} oob={oob} "
              f"actuator={r['actuator']} {r['duration_s']:.0f} s | prevalence {r['prevalence']:.3f} "
              f"(positives {r['positives']}, by episode {r['positives_by_episode']}) | {time.time() - t0:.0f}s", flush=True)

    prev = np.array([v["prevalence"] for v in per_seed.values()])
    block = {"seeds": seeds, "qp_solver": solver, "simulator_version": getattr(rps, "__version__", None),
             "python": platform.python_version(), "numpy": np.__version__,
             "summary": {"runs": len(seeds), "all_pass_testbed_checks": all(v["passes_testbed_checks"] for v in per_seed.values()),
                         "mean_prevalence": float(prev.mean()), "min_prevalence": float(prev.min()),
                         "max_prevalence": float(prev.max()), "positives_total": int(sum(v["positives"] for v in per_seed.values())),
                         "max_duration_s": max(v["duration_s"] for v in per_seed.values())},
             "per_seed": per_seed, "elapsed_s": round(time.time() - t0, 1)}
    out = Path(a.out)
    doc = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {
        "schema_version": "vision-caution-study-d-prevalence-v1",
        "status": "simulated seed check for draft protocol v5 (study D); simulator only, no real data; not evidence",
        "experiment_file": "scripts/robotarium/ferrum_experiment.py unchanged except the SEED line",
        "recorded_simulated_prevalence_earlier": RECORDED, "real_prevalence_earlier": REAL, "blocks": {}}
    doc["blocks"][a.block] = block
    out.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    print(f"{a.block}: mean simulated prevalence {prev.mean():.3f} over {len(seeds)} seeds; wrote {out}")


if __name__ == "__main__":
    main()
