import pytest

from briefkasten_client.events import Event
from briefkasten_client.patterns import (
    Patterns,
    address_pattern,
    compile_pattern,
    matches_pattern,
)


def event(target: str = "acme/shop:pull:12", name: str = "pull_request.opened") -> Event:
    return Event("evt_1", "acme", "shop", "github", "gh", target, name, "", {})


def test_a_short_pattern_is_source_and_event() -> None:
    assert address_pattern("github:push") == "*:*:github:**:push"
    assert address_pattern("shop:github:*:**") == "shop:github:*:**"
    assert address_pattern("push") == "push"


@pytest.mark.parametrize(
    ("pattern", "matches"),
    [
        ("gh:pull_request.opened", True),
        ("gh:pull_request.*", True),
        ("gh:push", False),
        ("*:pull_request.opened", True),
        ("shop:github:gh:**", True),
        ("shop:github:gh:*", False),
        ("shop:github:gh:acme/shop:pull:12:pull_request.opened", True),
        ("shop:github:*:**:pull_request.opened", True),
        ("*:*:*:**:*", True),
        ("other:**", False),
        ("shop:github:gh:acme/shop:pull:1?:**", False),
    ],
)
def test_globs(pattern: str, matches: bool) -> None:
    assert matches_pattern(event(), pattern) is matches


def test_a_star_never_crosses_a_colon() -> None:
    assert compile_pattern("a:b:*").fullmatch("a:b:c")
    assert not compile_pattern("a:b:*").fullmatch("a:b:c:d")
    assert compile_pattern("a:b:**").fullmatch("a:b:c:d")
    assert compile_pattern("a.b").fullmatch("a.b")
    assert not compile_pattern("a.b").fullmatch("axb")


def test_any_of_several() -> None:
    assert matches_pattern(event(), ["gh:push", "gh:pull_request.*"])
    assert not matches_pattern(event(), [])
    assert not Patterns([])
    assert Patterns(["gh:push"])
    assert Patterns(["gh:push", "gh:*"]).matches(event(name="push"))
