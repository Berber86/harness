#!/bin/sh
# Run from the workspace root: checks exactly the files the agent left there.
set -e
python3 - <<'PY'
import random, statistics
import solution
rng = random.Random(1)
cases = [([], None), ([5], 5), ([1, 2], 1.5), ([3, 1, 2], 2), ([4, 1, 3, 2], 2.5)]
for values, want in cases:
    got = solution.median(values)
    assert got == want, f"median({values}) = {got!r}, expected {want!r}"
for _ in range(200):
    n = rng.randint(0, 50)
    values = [rng.uniform(-100, 100) for _ in range(n)]
    got = solution.median(values)
    if n == 0:
        assert got is None, f"median([]) = {got!r}, expected None"
        continue
    want = statistics.median(values)
    assert got is not None and abs(got - want) < 1e-9, (values, got, want)
print("median: OK")
PY
