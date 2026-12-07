import random
import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
rng = random.Random(20261207)
lines = ["import re", "", "", "def reorder_log_lines(lines):"]
lines += [f"    {rng.choice([f'return {rng.randint(10, 99)}', 'pass', f'x_{rng.randint(1, 99)} = {rng.randint(1, 9)}'])}" for _ in range(227)]
lines += ["", "", "def helper_kept() -> int:", "    return 1", ""]
(root / "linked_list.py").write_text("\n".join(lines), encoding="utf-8")
print("reorder: linked_list.py with a 227-line stub generated")
