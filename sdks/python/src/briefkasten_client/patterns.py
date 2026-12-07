"""Patterns: globs over an event's address, as filters and as handlers' patterns.

A pattern is a glob over ``source:event`` (``github:pull_request.*``) or over the whole address
``project:adapter:source:target:event`` (``acme-shop:github:*:**``). ``*`` matches within one
part, ``**`` across parts.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

from briefkasten_client.events import Event, event_address

__all__ = ["Patterns", "address_pattern", "compile_pattern", "matches_pattern"]


def address_pattern(pattern: str) -> str:
    """The full address glob a pattern means.

    A short pattern (exactly two parts) is the full address with any project, adapter and
    target, ``*:*:<source>:**:<event>``; any other is itself::

        address_pattern("github:push") == "*:*:github:**:push"
    """
    parts = pattern.split(":")
    return f"*:*:{parts[0]}:**:{parts[1]}" if len(parts) == 2 else pattern


def _compile_glob(glob: str) -> re.Pattern[str]:
    """A glob as an anchored regular expression: ``*`` is a run of anything but ``:``, ``**``
    a run of anything, every other character itself."""
    pattern: list[str] = []
    index = 0
    while index < len(glob):
        char = glob[index]
        if glob.startswith("**", index):
            pattern.append(".*")
            index += 2
            continue
        pattern.append("[^:]*" if char == "*" else re.escape(char))
        index += 1
    return re.compile("".join(pattern))


def compile_pattern(pattern: str) -> re.Pattern[str]:
    """A pattern (short or full) compiled against an event's address."""
    return _compile_glob(address_pattern(pattern))


class Patterns:
    """Patterns (short or full), compiled against an event's address."""

    __slots__ = ("_compiled",)

    def __init__(self, patterns: Iterable[str]) -> None:
        self._compiled = [compile_pattern(each) for each in patterns]

    def __bool__(self) -> bool:
        return bool(self._compiled)

    def matches(self, event: Event) -> bool:
        """Whether the event's address matches any of them."""
        address = event_address(event)
        return any(each.fullmatch(address) for each in self._compiled)


def matches_pattern(event: Event, patterns: str | Iterable[str]) -> bool:
    """Whether an event's address matches a pattern, or any of several (short or full)."""
    return Patterns([patterns] if isinstance(patterns, str) else patterns).matches(event)
