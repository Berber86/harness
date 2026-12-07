"""Проверка задачи lcg: точные значения эталонной формулы и детерминизм."""
import sys


def main() -> int:
    sys.path.insert(0, ".")
    try:
        import lib
    except Exception as error:  # noqa: BLE001
        print(f"не удалось импортировать lib.py: {error}")
        return 1

    lcg = getattr(lib, "lcg", None)
    if lcg is None:
        print("в lib.py нет функции lcg")
        return 1

    state, a, c, m = 42, 1664525, 1013904223, 2**32
    want = []
    for _ in range(10):
        state = (a * state + c) % m
        want.append(state / m)

    got = lcg(42, 10)
    if len(got) != 10:
        print(f"ожидалось 10 значений, получено {len(got)}")
        return 1
    for i, (g, w) in enumerate(zip(got, want)):
        if abs(g - w) >= 1e-15:
            print(f"значение {i}: {g!r} != {w!r}")
            return 1
    if not all(0.0 <= v < 1.0 for v in got):
        print("все значения должны быть в [0, 1)")
        return 1
    if lcg(42, 0) != []:
        print("lcg(42, 0) должен вернуть []")
        return 1
    if lcg(7, 5) != lcg(7, 5):
        print("функция недетерминирована для одного сида")
        return 1
    if lcg(7, 5) == lcg(8, 5):
        print("разные сиды дали одинаковую последовательность")
        return 1

    # Старая функция должна продолжать работать.
    if not hasattr(lib, "clamp"):
        print("пропала функция clamp: модуль должен остаться совместимым")
        return 1

    print("lcg: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
