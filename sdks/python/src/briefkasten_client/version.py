"""This library's version, and the protocol it speaks."""

__all__ = ["PROTOCOL_VERSION", "USER_AGENT", "VERSION"]

#: This library's version.
VERSION = "0.6.0"

#: The briefkasten stream protocol this library speaks, and whose conformance scenarios it passes.
PROTOCOL_VERSION = "1.1"

#: How this library names itself on every request.
USER_AGENT = f"briefkasten-python/{VERSION} (protocol {PROTOCOL_VERSION})"
