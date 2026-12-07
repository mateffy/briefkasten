from briefkasten_client.wire import field, is_record, parse, positive_int


def test_parse_answers_the_value_or_none() -> None:
    assert parse('{"a": [1, 2]}') == {"a": [1, 2]}
    assert parse(b"3") == 3
    assert parse("{nope") is None


def test_is_record_and_field() -> None:
    assert is_record({"a": 1})
    assert not is_record([1])
    assert field({"a": 1}, "a") == 1
    assert field({"a": 1}, "b") is None
    assert field("text", "a") is None


def test_positive_int() -> None:
    assert positive_int(3) == 3
    assert positive_int(3.0) == 3
    assert positive_int(3.5) is None
    assert positive_int(0) is None
    assert positive_int(0, zero=True) == 0
    assert positive_int(-1, zero=True) is None
    assert positive_int(True) is None
    assert positive_int("3") is None
    assert positive_int(float("inf")) is None
    assert positive_int(float("nan")) is None
