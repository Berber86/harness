"""Проверка задачи reorder: разворот списка без мутации входа."""
import copy
import sys


def main() -> int:
    sys.path.insert(0, ".")
    try:
        import linked_list
    except Exception as error:  # noqa: BLE001
        print(f"не удалось импортировать linked_list.py: {error}")
        return 1

    entry = getattr(linked_list, "reorder_log_lines", None)
    if entry is None:
        print("в linked_list.py нет функции reorder_log_lines")
        return 1

    source = [[1700000000 + (i % 7), i] for i in range(300)]
    before = copy.deepcopy(source)
    try:
        got = entry(source)
    except Exception as error:  # noqa: BLE001
        print(f"reorder_log_lines упала: {error}")
        return 1

    if source != before:
        print("входной список был изменён на месте — так нельзя")
        return 1
    expect = list(reversed(source))
    if got != expect:
        print(f"получено {len(got or [])} строк, ожидалось {len(expect)} в обратном порядке")
        return 1
    if [i for _, i in got] != [i for _, i in reversed(before)]:
        print("порядок строк неверный (проверка по второму полю)")
        return 1
    if entry([]) != []:
        print("reorder_log_lines([]) должен вернуть []")
        return 1

    print("reorder: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
