import random
import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
rng = random.Random(7)
rows = [f"{(i * 37 + 11) % 200}" for i in range(200)]
(root / "data.txt").write_text("\n".join(rows) + "\n", encoding="utf-8")
(root / "README.md").write_text(
    "# Data values\n\n`data.txt` holds one integer per line.\n",
    encoding="utf-8",
)
print("histogram: data.txt with 200 rows created")
