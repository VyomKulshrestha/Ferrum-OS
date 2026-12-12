#!/usr/bin/env python3
"""Write the study D upload files (one per sealed seed) and a manifest. Does not submit anything.
Branch work, not main.

Each copy is scripts/robotarium/ferrum_experiment.py with only the line 'SEED = 101' replaced by the
seed; the script refuses if the base file's sha256 (LF line endings) is not the one every study since
protocol v2 used, if any copy differs from the base in more than that line, or if a seed is spent
(<= 824). Seeds come from protocol v5's runs.sealed_seeds; the script refuses while the protocol is
a DRAFT unless --draft-ok (for checking only; draft copies are marked in the manifest).

Usage:
  python scripts/robotarium/make_submissions_d.py --out <folder outside target/, e.g.
      C:/Users/marcu/Videos/research-data/robotarium/submissions/study_d>
  python scripts/robotarium/make_submissions_d.py --out <scratch> --draft-ok        # check only
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASE = HERE / "ferrum_experiment.py"
BASE_SHA = "d303a9605aa78960c856c28398a4b1b7c0b7b1ebe2374d6e3500b8f4575af614"   # protocols v2-v4
PROTOCOL = ROOT / "docs/research/vision_caution_robotarium_protocol_v5.json"
LAST_SPENT = 824


def lf(b):
    return b.replace(b"\r\n", b"\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--draft-ok", action="store_true", help="allow a DRAFT protocol (checking only)")
    a = ap.parse_args()
    proto = json.loads(PROTOCOL.read_text(encoding="utf-8"))
    draft = proto["status"].startswith("DRAFT")
    if draft and not a.draft_ok:
        raise SystemExit("REFUSE: protocol v5 is a DRAFT, not registered (use --draft-ok only to check the files)")
    seeds = [int(s) for s in proto["runs"]["sealed_seeds"]]
    if any(s <= LAST_SPENT for s in seeds) or len(set(seeds)) != len(seeds):
        raise SystemExit(f"REFUSE: spent or repeated seeds in the protocol: {seeds}")
    base = lf(BASE.read_bytes())
    if hashlib.sha256(base).hexdigest() != BASE_SHA:
        raise SystemExit("REFUSE: ferrum_experiment.py differs from the file used since protocol v2")
    if len(re.findall(rb"^SEED = 101$", base, flags=re.M)) != 1:
        raise SystemExit("REFUSE: expected exactly one 'SEED = 101' line")
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    lines = base.split(b"\n")
    manifest = {}
    for s in seeds:
        copy = re.sub(rb"^SEED = 101$", f"SEED = {s}".encode(), base, count=1, flags=re.M)
        diff = [i for i, (x, y) in enumerate(zip(lines, copy.split(b"\n"))) if x != y]
        if len(diff) != 1 or len(copy.split(b"\n")) != len(lines):
            raise SystemExit(f"REFUSE: seed {s} copy differs in {len(diff)} lines")
        path = out / f"ferrum_seed{s}.py"
        path.write_bytes(copy)
        manifest[str(s)] = {"file": path.name, "sha256_lf": hashlib.sha256(copy).hexdigest()}
    doc = {"schema_version": "vision-caution-study-d-submissions-v1", "protocol": PROTOCOL.name,
           "protocol_status_when_written": proto["status"], "draft_copies": draft,
           "base_file": "scripts/robotarium/ferrum_experiment.py", "base_sha256_lf": BASE_SHA,
           "rule": "identical to the base except the SEED line", "submitted": False, "files": manifest}
    (out / "manifest.json").write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {len(seeds)} files ({seeds[0]}..{seeds[-1]}) and manifest.json to {out}"
          + (" [DRAFT copies, check only]" if draft else ""))


if __name__ == "__main__":
    main()
