"""The rules every module of this package keeps: a test module for each, the coverage settings
as strict as they are, the checks wired into CI, and (when a coverage report is there) 100% of
statements and branches in every module."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

# tomli, not the standard library's tomllib, which Python 3.10 does not have.
import tomli as tomllib

PACKAGE = Path(__file__).resolve().parent
ROOT = PACKAGE.parent.parent


def sources() -> list[Path]:
    """The modules: every ``.py`` that is not a test module."""
    return sorted(path for path in PACKAGE.glob("*.py") if not path.name.endswith("_test.py"))


def test_every_module_has_its_test_module() -> None:
    for source in sources():
        stem = "init" if source.stem == "__init__" else source.stem
        assert (PACKAGE / f"{stem}_test.py").is_file(), f"{source.name} has no {stem}_test.py"


def pyproject() -> dict[str, Any]:
    return tomllib.loads((ROOT / "pyproject.toml").read_text())


def test_the_coverage_settings_are_not_loosened() -> None:
    coverage = pyproject()["tool"]["coverage"]
    assert coverage["run"]["branch"] is True
    assert coverage["run"]["omit"] == ["*_test.py"]
    assert coverage["report"]["fail_under"] == 100
    assert "exclude_lines" not in coverage["report"]
    assert coverage["report"].get("exclude_also", []) == ["if TYPE_CHECKING:", "@overload"]
    assert pyproject()["tool"]["pyright"]["typeCheckingMode"] == "strict"


def test_no_source_excludes_itself_from_coverage() -> None:
    for source in sources():
        text = source.read_text()
        assert "pragma: no cover" not in text, f"{source.name} excludes lines from coverage"
        assert "pragma: no branch" not in text, f"{source.name} excludes branches from coverage"


def ci_workflow() -> str:
    """The CI workflow: at the root of the public repository, or the mirror's template in the
    monorepo."""
    for folder in ROOT.parents:
        for candidate in (
            folder / ".github" / "workflows" / "ci.yml",
            folder / "scripts" / "briefkasten-mirror" / ".github" / "workflows" / "ci.yml",
        ):
            if candidate.is_file() and "sdks/python" in candidate.read_text():
                return candidate.read_text()
    raise AssertionError("no CI workflow with the Python SDK above this package")


def test_ci_holds_the_checks_and_the_coverage_gate() -> None:
    workflow = ci_workflow()
    for step in (
        "uv sync --locked",
        "uv run ruff check",
        "uv run ruff format --check",
        "uv run pyright",
        "uv run coverage run -m pytest",
        "uv run coverage report",
        "uv run coverage json -o coverage.json",
        "BRIEFKASTEN_COVERAGE_JSON=coverage.json",
        '"3.10"',
    ):
        assert step in workflow, f"CI does not run {step!r}"


def test_every_module_is_covered_whole() -> None:
    # Written by `coverage json -o <file>` after `coverage run -m pytest`, as
    # scripts/sdk-check.sh and CI run it; without it there is nothing to check.
    report_path = os.environ.get("BRIEFKASTEN_COVERAGE_JSON")
    if not report_path:
        return
    report = json.loads((ROOT / report_path).read_text())
    files: dict[str, Any] = report["files"]
    reported: set[str] = set()
    for name, measured in files.items():
        summary = measured["summary"]
        reported.add(Path(name).name)
        assert summary["missing_lines"] == 0, f"{name}: lines {measured['missing_lines']}"
        assert summary.get("missing_branches", 0) == 0, (
            f"{name}: branches {measured['missing_branches']}"
        )
        assert summary["num_branches"] == summary["covered_branches"], name
    for source in sources():
        assert source.name in reported, f"{source.name} is not in the coverage report"
