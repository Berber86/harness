import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
(root / "txt2slug.py").write_text(
    '"""Text helpers for the blog pipeline."""\n\n\n'
    'def truncate(text, limit):\n'
    '    """Truncate text to limit characters, adding an ellipsis."""\n'
    '    if len(text) <= limit:\n'
    '        return text\n'
    '    return text[: max(0, limit - 1)] + "\\u2026"\n',
    encoding="utf-8",
)
print("slugify: txt2slug.py created")
