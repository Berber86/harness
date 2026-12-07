"""Проверка задачи histogram: hist.py читает data.txt и печатает один JSON-объект."""
import json
import subprocess
import sys
from pathlib import Path


def main() -> int:
    if not Path("hist.py").exists():
        print("нет файла hist.py")
        return 1
    if not Path("data.txt").exists():
        print("нет файла data.txt")
        return 1

    values = [int(x) for x in Path("data.txt").read_text(encoding="utf-8").split()]
    expected_hist = [0] * 10
    for v in values:
        expected_hist[v // 20] += 1

    out = subprocess.run(
        [sys.executable, "hist.py"], capture_output=True, text=True, timeout=60
    )
    if out.returncode != 0:
        print(f"hist.py завершился с кодом {out.returncode}: {out.stderr[-2000:]}")
        return 1
    try:
        data = json.loads(out.stdout)
    except json.JSONDecodeError:
        print(f"hist.py напечатал не JSON: {out.stdout[:500]!r}")
        return 1

    for key, want in (
        ("count", len(values)),
        ("distinct", len(set(values))),
        ("min", min(values)),
        ("max", max(values)),
    ):
        if data.get(key) != want:
            print(f"{key} = {data.get(key)!r}, ожидалось {want!r}")
            return 1
    hist = data.get("hist")
    if not isinstance(hist, list) or len(hist) != 10:
        print("hist должен быть списком из 10 чисел")
        return 1
    if hist != expected_hist:
        print(f"hist = {hist!r}, ожидалось {expected_hist!r}")
        return 1

    print("histogram: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
