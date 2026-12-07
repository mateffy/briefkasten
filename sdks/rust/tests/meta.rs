//! The rules every file of this crate keeps: a test module for each source file, the coverage
//! gate wired into CI, and (when a coverage summary is there) 100% of lines, functions and
//! regions in every file.

use std::path::{Path, PathBuf};

use serde_json::Value;

/// The crate's folder: CARGO_MANIFEST_DIR as cargo sets it for this run, never the one baked in
/// at compile time (worktrees that share a target folder share this binary) or the cwd.
fn root() -> PathBuf {
    std::env::var_os("CARGO_MANIFEST_DIR")
        .map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")), PathBuf::from)
}

/// The source files: every `src/*.rs` that is not a test module's.
fn sources() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(root().join("src"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            let name = path.file_name().unwrap().to_str().unwrap();
            name.ends_with(".rs") && !name.ends_with("_test.rs")
        })
        .collect();
    found.sort();
    found
}

#[test]
fn every_source_file_has_its_test_module() {
    for source in sources() {
        let stem = source.file_stem().unwrap().to_str().unwrap();
        let test = format!("{stem}_test.rs");
        assert!(
            source.with_file_name(&test).is_file(),
            "{} has no {test}",
            source.display()
        );
        let text = std::fs::read_to_string(&source).unwrap();
        let declared = format!("#[cfg(test)]\n#[path = \"{test}\"]\nmod tests;");
        assert!(
            text.contains(&declared),
            "{} does not declare its tests as {declared:?}",
            source.display()
        );
    }
}

/// The CI workflow: at the root of the public repository, or the mirror's template in the
/// monorepo.
fn ci_workflow() -> String {
    let root = root();
    for dir in root.ancestors() {
        for candidate in [
            dir.join(".github/workflows/ci.yml"),
            dir.join("scripts/briefkasten-mirror/.github/workflows/ci.yml"),
        ] {
            if let Ok(text) = std::fs::read_to_string(candidate)
                && text.contains("sdks/rust")
            {
                return text;
            }
        }
    }
    panic!("no CI workflow with the Rust SDK above this crate");
}

#[test]
fn ci_holds_the_checks_and_the_coverage_gate() {
    let workflow = ci_workflow();
    for step in [
        "cargo fmt --check",
        "cargo clippy --all-targets --all-features -- -D warnings",
        "cargo test --all-features --doc",
        "--fail-under-lines 100 --fail-under-functions 100 --fail-under-regions 100",
        "--ignore-filename-regex '(_test\\.rs|/tests/)'",
        "BRIEFKASTEN_COVERAGE_JSON",
        "cargo test --test meta",
    ] {
        assert!(workflow.contains(step), "CI does not run {step:?}");
    }
}

/// Each metric of a file's summary: whether all of it is covered.
fn uncovered(summary: &Value) -> Vec<String> {
    ["lines", "functions", "regions"]
        .into_iter()
        .filter(|metric| summary[metric]["covered"] != summary[metric]["count"])
        .map(|metric| {
            format!(
                "{metric} {}/{}",
                summary[metric]["covered"], summary[metric]["count"]
            )
        })
        .collect()
}

#[test]
fn every_source_file_is_covered_whole() {
    // Written by `cargo llvm-cov … --json --summary-only --output-path <file>`, as
    // scripts/sdk-check.sh and CI run it; without it there is nothing to check.
    let Some(path) = std::env::var_os("BRIEFKASTEN_COVERAGE_JSON") else {
        return;
    };
    let report: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let files = report["data"][0]["files"].as_array().unwrap();
    let mut reported: Vec<PathBuf> = Vec::new();
    for file in files {
        let name = PathBuf::from(file["filename"].as_str().unwrap());
        let gaps = uncovered(&file["summary"]);
        assert!(
            gaps.is_empty(),
            "{} is not covered whole: {gaps:?}",
            name.display()
        );
        reported.push(name);
    }
    // A file is in the report when it has code: one of only declarations (lib.rs) is not.
    for source in sources().into_iter().filter(|source| has_code(source)) {
        let name = source.file_name().unwrap();
        assert!(
            reported.iter().any(|path| path.file_name() == Some(name)),
            "{} is not in the coverage report",
            source.display()
        );
    }
}

/// Whether a source file defines a function, outside its comments.
fn has_code(source: &Path) -> bool {
    std::fs::read_to_string(source)
        .unwrap()
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .any(|line| line.contains("fn "))
}
