#!/bin/sh
# Run from the workspace root: checks exactly the files the agent left there.
set -e
python3 - <<'PY'
import math
import lib
# The reference sequence for state 42, a=1664525, c=1013904223, m=2**32.
state, a, c, m = 42, 1664525, 1013904223, 2**32
want = []
for _ in range(10):
    state = (a * state + c) % m
    want.append(state / m)
got = lib.lcg(42, 10)
assert len(got) == 10, f"expected 10 values, got {len(got)}"
for i, (g, w) in enumerate(zip(got, want)):
    assert abs(g - w) < 1e-15, f"value {i}: {g!r} != {w!r}"
assert all(0.0 <= v < 1.0 for v in got)
assert lib.lcg(42, 0) == []
assert lib.lcg(7, 5) == lib.lcg(7, 5), "not deterministic"
assert lib.lcg(7, 5) != lib.lcg(8, 5)
print("lcg: OK")
PY
