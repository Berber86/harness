#!/bin/sh
# Run from the workspace root: checks exactly the files the agent left there.
set -e
python3 - <<'PY'
import txt2slug
cases = [
    ("Hello, World!", "hello-world"),
    ("  Multiple   spaces  ", "multiple-spaces"),
    ("Already_slug", "already-slug"),
    ("Ünïcodé Café", "unicode-cafe"),
    ("!!!", ""),
    ("", ""),
    ("A--B__C", "a-b-c"),
    ("Trailing-", "trailing"),
]
for text, want in cases:
    got = txt2slug.slugify(text)
    assert got == want, f"slugify({text!r}) = {got!r}, expected {want!r}"
print("slugify: OK")
PY
