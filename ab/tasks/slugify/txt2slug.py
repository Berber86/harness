"""Text helpers for the blog pipeline."""


def truncate(text, limit):
    """Truncate text to limit characters, adding an ellipsis."""
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)] + "\u2026"
