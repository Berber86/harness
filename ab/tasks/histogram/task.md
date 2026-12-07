Write a script `hist.py` in the workspace root that reads the integers in `data.txt` (one per line)
and prints a single JSON object to stdout (nothing else):
{"count": N, "distinct": D, "min": MIN, "max": MAX, "hist": [10 numbers]}

`hist` has 10 buckets: bucket k counts values with `value // 20 == k` (all values are 0..199).
