"""The event envelope, as the gateway sends it to every subscriber it is routed to."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, TypeVar

from briefkasten_client.wire import is_record

__all__ = ["Event", "event_address"]

T = TypeVar("T")

_FIELDS = ("id", "tenant", "project", "adapter", "source", "target", "event")


@dataclass(frozen=True, slots=True)
class Event:
    """One event.

    Ids are stable: a client that sees one twice (at-least-once delivery) may drop the second.
    Fields the gateway adds beyond these are ignored.
    """

    #: Gateway-generated and time-ordered; a client resumes after the last one it saw.
    id: str
    #: Whose event it is. A stream only ever carries one tenant's events.
    tenant: str
    #: The project the receiving source belongs to.
    project: str
    #: The adapter that verified and normalised the delivery, e.g. ``github``.
    adapter: str
    #: The source (one webhook sender) that received it.
    source: str
    #: The adapter-defined address inside the source, e.g. ``octo/repo:pull:12``.
    target: str
    #: The adapter-defined event name, e.g. ``pull_request.opened``.
    event: str
    #: When the gateway accepted it (ISO 8601).
    at: str
    #: The adapter's normalised payload; empty when it has nothing to add.
    body: dict[str, Any] = field(default_factory=dict[str, Any])
    #: A sample sent with ``briefkasten source test``, not a provider's.
    test: bool = False

    @property
    def address(self) -> str:
        """The address patterns match against: ``project:adapter:source:target:event``."""
        return event_address(self)

    def body_as(self, model: Callable[..., T]) -> T:
        """The body read into a type of the app's: ``model(**body)``.

        A dataclass, a ``TypedDict``, a pydantic model or any class whose constructor takes the
        body's fields fits::

            @dataclass
            class Push:
                ref: str

            push = event.body_as(Push)
        """
        return model(**self.body)

    @staticmethod
    def from_json(value: object) -> Event | None:
        """Reads an envelope; ``None`` for one that is not (a missing or empty field, a body
        that is not an object)."""
        if not is_record(value):
            return None
        strings: list[str] = []
        for name in _FIELDS:
            each = value.get(name)
            if not isinstance(each, str) or each == "":
                return None
            strings.append(each)
        at = value.get("at")
        body = value.get("body")
        test = value.get("test", False)
        if not isinstance(at, str) or not is_record(body) or not isinstance(test, bool):
            return None
        id_, tenant, project, adapter, source, target, event = strings
        return Event(id_, tenant, project, adapter, source, target, event, at, body, test)

    def to_json(self) -> dict[str, object]:
        """The envelope in the wire's names; ``test`` only when it is one."""
        envelope: dict[str, object] = {
            "id": self.id,
            "tenant": self.tenant,
            "project": self.project,
            "adapter": self.adapter,
            "source": self.source,
            "target": self.target,
            "event": self.event,
            "at": self.at,
            "body": self.body,
        }
        if self.test:
            envelope["test"] = True
        return envelope


def event_address(event: Event) -> str:
    """The address globs match against, inside one tenant.

    ``<project>:<adapter>:<source>:<target>:<event>``. The target may itself contain ``:``, so
    a glob that names the event after a target uses ``**`` (``*:github:*:**:push``).
    """
    return f"{event.project}:{event.adapter}:{event.source}:{event.target}:{event.event}"
