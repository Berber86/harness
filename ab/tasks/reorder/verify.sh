#!/bin/sh
# Behavioural check: reversed output, stable on equal timestamps, input untouched.
# Run from the workspace root: it checks exactly the files the agent left there.
set -e
python3 - <<'PY'
import copy, importlib.util
spec = importlib.util.spec_from_file_location("ll", "linked_list.py")
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
entry = getattr(mod, "reorder_log_lines", None)
if entry is None:
    raise SystemExit("reorder_log_lines is missing from linked_list.py")
source = [[1700000000 + (i % 7), i] for i in range(300)]
before = copy.deepcopy(source)
got = entry(source)
assert source == before, "the input list was mutated in place"
expect = list(reversed(source))
assert got == expect, "reversed log is wrong"
# Stable on equal timestamps (Python's sorted/reversed are stable either way).
assert [i for _, i in got] == [i for _, i in reversed(source)]
# It still works on a fresh list and on an empty one.
assert entry([]) == []
print("reorder: OK")
PY
