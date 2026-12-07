import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadScenarios } from "./scenario";
import {
  PROTOCOL_VERSION,
  claimedVersion,
  compareVersions,
  runsFor,
  sdksIn,
  versionProblems,
} from "./versions";

/** A tree with files, by path. */
function tree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "conformance-versions-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const REPOSITORY = join(import.meta.dirname, "..", "..", "..");

describe("the tree's versions", () => {
  it("has every SDK claim the current protocol, and no scenario newer than it", () => {
    expect(versionProblems(REPOSITORY, [...loadScenarios().values()])).toEqual([]);
  });
});

describe("sdksIn", () => {
  it("finds the SDKs of the monorepo and of the mirror", () => {
    const root = tree({
      "packages/briefkasten-sdk-go/version.go": "",
      "packages/briefkasten/x.ts": "",
      "sdks/rust/Cargo.toml": "",
    });
    expect(sdksIn(root).map((each) => each.lang)).toEqual(["go", "rust"]);
    expect(sdksIn(tree({ "README.md": "" }))).toEqual([]);
  });
});

describe("claimedVersion", () => {
  it("reads each language's constant, not from tests or build output", () => {
    const root = tree({
      "python/src/briefkasten_client/version.py": 'VERSION = "0.1.0"\nPROTOCOL_VERSION = "1.1"\n',
      "python/src/briefkasten_client/version_test.py": 'PROTOCOL_VERSION = "9.9"\n',
      "go/version.go": 'package briefkasten\n\nconst ProtocolVersion = "1.0"\n',
      "rust/src/protocol.rs": 'pub const PROTOCOL_VERSION: &str = "1.2";\n',
      "rust/target/debug/x.rs": 'pub const PROTOCOL_VERSION: &str = "0.1";\n',
      "rust/tests/meta.rs": 'const PROTOCOL_VERSION: &str = "0.2";\n',
      "none/main.go": "package main\n",
      "none/notes.txt": 'PROTOCOL_VERSION = "1.1"',
    });
    expect(claimedVersion(join(root, "python"))).toBe("1.1");
    expect(claimedVersion(join(root, "go"))).toBe("1.0");
    expect(claimedVersion(join(root, "rust"))).toBe("1.2");
    expect(claimedVersion(join(root, "none"))).toBeUndefined();
  });
});

describe("compareVersions and runsFor", () => {
  it("orders by major, then minor", () => {
    expect(compareVersions("1.1", "1.10")).toBe(-1);
    expect(compareVersions("2.0", "1.9")).toBe(1);
    expect(compareVersions("1.1", "1.1")).toBe(0);
    expect(compareVersions("1", "1.0")).toBe(0);
  });

  it("runs a scenario for a client of the same major that is as new or newer", () => {
    expect(runsFor("1.0", "1.1")).toBe(true);
    expect(runsFor("1.1", "1.1")).toBe(true);
    expect(runsFor("1.2", "1.1")).toBe(false);
    expect(runsFor("1.0", "2.0")).toBe(false);
  });
});

describe("versionProblems", () => {
  it("names an SDK that is behind, ahead or silent, and a scenario that is ahead", () => {
    const root = tree({
      "packages/briefkasten-sdk-python/v.py": 'PROTOCOL_VERSION = "1.0"',
      "packages/briefkasten-sdk-rust/src/lib.rs": 'pub const PROTOCOL_VERSION: &str = "1.2";',
      "packages/briefkasten-sdk-go/x.go": "package x",
      "sdks/ok/v.py": 'PROTOCOL_VERSION = "1.1"',
    });
    const scenario = loadScenarios().get("connect/hello");
    if (scenario === undefined) {
      throw new Error("no connect/hello");
    }
    const ahead = { ...scenario, protocol: "1.2" };
    expect(versionProblems(root, [ahead], "1.1")).toEqual([
      expect.stringMatching(/^go: no PROTOCOL_VERSION/),
      expect.stringMatching(/^python claims protocol 1\.0, the current one is 1\.1/),
      "rust claims protocol 1.2, which is newer than 1.1",
      `${ahead.name} is for protocol 1.2, newer than 1.1`,
    ]);
    expect(PROTOCOL_VERSION).toMatch(/^\d+\.\d+$/);
  });
});
