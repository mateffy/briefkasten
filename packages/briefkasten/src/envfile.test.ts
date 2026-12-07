import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envFileCandidates, loadEnvFile } from "./envfile";

async function withEnvFile(contents: string, run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp("/tmp/bk-env-");
  const path = join(dir, ".env");
  await writeFile(path, contents, "utf8");
  await run(path);
}

describe("loadEnvFile", () => {
  it("sets KEY=VALUE pairs into process.env", async () => {
    await withEnvFile("FOO=bar\nBAZ=qux\n", async (path) => {
      delete process.env["FOO"];
      delete process.env["BAZ"];
      const count = await loadEnvFile(path);
      expect(count).toBe(2);
      expect(process.env["FOO"]).toBe("bar");
      expect(process.env["BAZ"]).toBe("qux");
    });
  });

  it("strips an export prefix", async () => {
    await withEnvFile("export FOO=bar\n", async (path) => {
      delete process.env["FOO"];
      void (await loadEnvFile(path));
      expect(process.env["FOO"]).toBe("bar");
    });
  });

  it("strips matching surrounding quotes and trims whitespace", async () => {
    await withEnvFile("A=\"hello world\"\nB='single quote'\nC=  spaced  \n", async (path) => {
      for (const key of ["A", "B", "C"]) {
        delete process.env[key];
      }
      void (await loadEnvFile(path));
      expect(process.env["A"]).toBe("hello world");
      expect(process.env["B"]).toBe("single quote");
      expect(process.env["C"]).toBe("spaced");
    });
  });

  it("ignores comments and blank lines", async () => {
    await withEnvFile("# comment\nexport # not a var\n\nFOO=1\n", async (path) => {
      delete process.env["FOO"];
      const count = await loadEnvFile(path);
      expect(count).toBe(1);
      expect(process.env["FOO"]).toBe("1");
    });
  });

  it("skips lines without a valid key", async () => {
    await withEnvFile("=novalue\n1BAD=2\nGOOD=3\n", async (path) => {
      const count = await loadEnvFile(path);
      expect(count).toBe(1);
      expect(process.env["GOOD"]).toBe("3");
    });
  });

  it("never overrides an already-set environment variable", async () => {
    await withEnvFile("FOO=from-file\n", async (path) => {
      process.env["FOO"] = "from-shell";
      void (await loadEnvFile(path));
      expect(process.env["FOO"]).toBe("from-shell");
    });
  });

  it("returns 0 and does not throw when the file is missing", async () => {
    expect(await loadEnvFile("/nonexistent/bk/.env")).toBe(0);
  });

  it("throws any other error reading the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-env-"));
    await expect(loadEnvFile(dir)).rejects.toMatchObject({ code: "EISDIR" });
  });
});

describe("envFileCandidates", () => {
  it("prefers the CWD .env, then the config file's directory", () => {
    const [cwd, nextToConfig] = envFileCandidates("config/briefkasten.config.ts");
    expect(cwd).toBe(join(process.cwd(), ".env"));
    expect(nextToConfig).toBe(join(process.cwd(), "config", ".env"));
  });
});
