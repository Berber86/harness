import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
(root / "lib.py").write_text(
    '"""Tiny numeric library."""\n\n\n'
    'def clamp(value, low=0.0, high=1.0):\n'
    '    """Clamp value into [low, high]."""\n'
    '    return max(low, min(high, value))\n',
    encoding="utf-8",
)
print("lcg: lib.py created")
