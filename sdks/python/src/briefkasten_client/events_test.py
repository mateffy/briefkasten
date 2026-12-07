from dataclasses import dataclass

from briefkasten_client.events import Event, event_address

ENVELOPE: dict[str, object] = {
    "id": "evt_1",
    "tenant": "acme",
    "project": "shop",
    "adapter": "github",
    "source": "gh",
    "target": "acme/shop:pull:12",
    "event": "pull_request.opened",
    "at": "2026-01-01T00:00:00.000Z",
    "body": {"number": 12},
}


def test_reads_an_envelope_and_ignores_unknown_fields() -> None:
    event = Event.from_json({**ENVELOPE, "sizeBytes": 10, "deliveries": []})
    assert event == Event(
        "evt_1",
        "acme",
        "shop",
        "github",
        "gh",
        "acme/shop:pull:12",
        "pull_request.opened",
        "2026-01-01T00:00:00.000Z",
        {"number": 12},
    )
    assert event is not None
    assert not event.test
    assert event.to_json() == ENVELOPE


def test_a_test_event_says_so() -> None:
    event = Event.from_json({**ENVELOPE, "test": True})
    assert event is not None
    assert event.test
    assert event.to_json() == {**ENVELOPE, "test": True}


def test_refuses_what_is_not_an_envelope() -> None:
    assert Event.from_json([]) is None
    assert Event.from_json({**ENVELOPE, "id": ""}) is None
    assert Event.from_json({**ENVELOPE, "source": 3}) is None
    assert Event.from_json({**ENVELOPE, "at": None}) is None
    assert Event.from_json({**ENVELOPE, "body": []}) is None
    assert Event.from_json({**ENVELOPE, "test": "yes"}) is None


def test_the_address() -> None:
    event = Event.from_json(ENVELOPE)
    assert event is not None
    assert event.address == "shop:github:gh:acme/shop:pull:12:pull_request.opened"
    assert event_address(event) == event.address


def test_body_as() -> None:
    @dataclass
    class Opened:
        number: int

    event = Event.from_json(ENVELOPE)
    assert event is not None
    assert event.body_as(Opened) == Opened(12)
