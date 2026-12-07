"""Проверка задачи slugify: юникод и транслитерация."""
import sys


def main() -> int:
    sys.path.insert(0, ".")
    try:
        import txt2slug
    except Exception as error:  # noqa: BLE001
        print(f"не удалось импортировать txt2slug.py: {error}")
        return 1

    slugify = getattr(txt2slug, "slugify", None)
    if slugify is None:
        print("в txt2slug.py нет функции slugify")
        return 1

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
        got = slugify(text)
        if got != want:
            print(f"slugify({text!r}) = {got!r}, ожидалось {want!r}")
            return 1

    if not hasattr(txt2slug, "truncate"):
        print("пропала функция truncate: модуль должен остаться совместимым")
        return 1

    print("slugify: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
