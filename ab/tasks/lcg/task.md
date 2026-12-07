In lib.py, add a function `lcg(seed, count)` that returns `count` pseudo-random floats in [0, 1).

Use the standard 32-bit linear congruential generator:
    state = (1664525 * state + 1013904223) % 2**32
and return `state / 2**32` for each of `count` steps, starting from `state = seed`.

- `count=0` returns an empty list; the result is deterministic for a given seed.
- Do not use the `random` module (the benchmark checks exact values).
- Keep the existing `clamp` function in lib.py working.
