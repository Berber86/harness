"""Проверка задачи median. Запускается из папки задачи (там, где работала модель).

Проверяет только поведение: точные значения, отсутствие мутации входа и None для [].
"""
import random
import statistics
import sys


def main() -> int:
    sys.path.insert(0, ".")
    try:
        import solution
    except Exception as error:  # noqa: BLE001 - показываем любую ошибку импорта
        print(f"не удалось импортировать solution.py: {error}")
        return 1

    median = getattr(solution, "median", None)
    if median is None:
        print("в solution.py нет функции median")
        return 1

    cases = [([], None), ([5], 5), ([1, 2], 1.5), ([3, 1, 2], 2), ([4, 1, 3, 2], 2.5)]
    for values, want in cases:
        got = median(values)
        if got != want:
            print(f"median({values!r}) = {got!r}, ожидалось {want!r}")
            return 1

    # Входной список не должен меняться.
    original = [3, 1, 2]
    median(original)
    if original != [3, 1, 2]:
        print(f"median изменила входной список: {original!r}")
        return 1

    rng = random.Random(1)
    for _ in range(200):
        n = rng.randint(0, 50)
        values = [rng.uniform(-100, 100) for _ in range(n)]
        got = median(values)
        if n == 0:
            if got is not None:
                print(f"median([]) = {got!r}, ожидалось None")
                return 1
            continue
        want = statistics.median(values)
        if got is None or abs(got - want) >= 1e-9:
            print(f"median({values!r}) = {got!r}, ожидалось {want!r}")
            return 1

    # Старая функция должна продолжать работать.
    if not hasattr(solution, "mean"):
        print("пропала функция mean: модуль должен остаться совместимым")
        return 1

    print("median: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
