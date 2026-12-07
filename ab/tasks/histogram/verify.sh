#!/bin/sh
# hist.py must read data.txt and print one JSON object on stdout.
# Run from the workspace root.
set -e
python3 - <<'PY'
import json, subprocess
from pathlib import Path

values = [int(x) for x in Path("data.txt").read_text().split()]
expected_hist = [0] * 10
for v in values:
    expected_hist[v // 20] += 1

out = subprocess.run(["python3", "hist.py"], capture_output=True, text=True, timeout=60)
assert out.returncode == 0, f"hist.py exited {out.returncode}: {out.stderr[-2000:]}"
data = json.loads(out.stdout)
assert data["count"] == len(values), data["count"]
assert data["distinct"] == len(set(values)), data["distinct"]
assert data["min"] == min(values) and data["max"] == max(values), (data["min"], data["max"])
assert isinstance(data["hist"], list) and len(data["hist"]) == 10, "hist must be a list of 10 buckets"
assert data["hist"] == expected_hist, (data["hist"], expected_hist)
print("histogram: OK")
PY
