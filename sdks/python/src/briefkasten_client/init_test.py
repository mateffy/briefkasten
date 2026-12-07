import briefkasten_client


def test_the_package_exports_its_api() -> None:
    for name in briefkasten_client.__all__:
        assert hasattr(briefkasten_client, name), name
    assert briefkasten_client.__version__ == briefkasten_client.VERSION
    assert briefkasten_client.PROTOCOL_VERSION == "1.1"


def test_the_readmes_examples_compile() -> None:
    import re
    from pathlib import Path

    readme = (Path(__file__).resolve().parents[2] / "README.md").read_text()
    blocks = re.findall(r"```python\n(.*?)```", readme, re.DOTALL)
    assert len(blocks) >= 4
    for block in blocks:
        compile(block, "README.md", "exec")
    for name in re.findall(r"from briefkasten_client import ([\w, ]+)", readme):
        for each in name.split(", "):
            assert hasattr(briefkasten_client, each.strip()), each
