"""Tiny numeric library."""


def clamp(value, low=0.0, high=1.0):
    """Clamp value into [low, high]."""
    return max(low, min(high, value))
