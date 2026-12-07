import re

from briefkasten_client.version import PROTOCOL_VERSION, USER_AGENT, VERSION


def test_the_versions_are_versions() -> None:
    assert re.fullmatch(r"\d+\.\d+\.\d+", VERSION)
    assert re.fullmatch(r"1\.\d+", PROTOCOL_VERSION)


def test_the_user_agent_names_the_library_and_the_protocol() -> None:
    assert f"briefkasten-python/{VERSION} (protocol {PROTOCOL_VERSION})" == USER_AGENT
