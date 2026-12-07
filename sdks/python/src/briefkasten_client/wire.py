"""Reading JSON from the wire: what ``json.loads`` gives, checked before it is used."""

from __future__ import annotations

import json
import math
from typing import TypeGuard

__all__ = ["field", "is_record", "parse", "positive_int"]


def parse(text: str | bytes) -> object:
    """The JSON value of a text; ``None`` for one that is not JSON."""
    try:
        value: object = json.loads(text)
    except ValueError:
        return None
    return value


def is_record(value: object) -> TypeGuard[dict[str, object]]:
    """Whether a value is a JSON object (whose keys are always strings)."""
    return isinstance(value, dict)


def field(value: object, name: str) -> object:
    """A member of a JSON object; ``None`` for a value that is not one, or lacks it."""
    return value.get(name) if is_record(value) else None


def positive_int(value: object, *, zero: bool = False) -> int | None:
    """A JSON integer above zero (or at least zero); ``None`` for anything else."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    if isinstance(value, float) and not (math.isfinite(value) and value.is_integer()):
        return None
    number = int(value)
    return number if number > 0 or (zero and number == 0) else None
