"""Helpers for the stats report."""


def mean(values):
    """Return the arithmetic mean, or None for an empty list."""
    if not values:
        return None
    return sum(values) / len(values)
