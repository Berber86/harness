import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
(root / "solution.py").write_text(
    '"""Helpers for the stats report."""\n\n\n'
    'def mean(values):\n'
    '    """Return the arithmetic mean, or None for an empty list."""\n'
    '    if not values:\n'
    '        return None\n'
    '    return sum(values) / len(values)\n',
    encoding="utf-8",
)
(root / "NOTES.md").write_text(
    "# Stats report\n\n"
    "The report needs `solution.median(values)`: the usual median of an arbitrary\n"
    "list of numbers (sort a copy; even length averages the two middle values;\n"
    "an empty list returns None). Do not mutate the caller's list.\n",
    encoding="utf-8",
)
print("median: solution.py created")
