import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BriefkastenError } from "briefkasten";
import { envSecrets, fileSecrets } from "./secrets";

describe("envSecrets", () => {
  it("reads variables, and an empty one as missing", async () => {
    const secrets = envSecrets({ A: "1", B: "" });
    expect(await secrets.get("A")).toBe("1");
    expect(await secrets.get("B")).toBeUndefined();
    expect(await secrets.get("C")).toBeUndefined();
  });

  it("refuses to write", async () => {
    const secrets = envSecrets({});
    await expect(secrets.put("A", "1")).rejects.toBeInstanceOf(BriefkastenError);
    await expect(secrets.delete("A")).rejects.toThrow(/environment cannot be written/);
  });

  it("reads the process environment by default", async () => {
    process.env["BRIEFKASTEN_SECRETS_TEST"] = "x";
    expect(await envSecrets().get("BRIEFKASTEN_SECRETS_TEST")).toBe("x");
    delete process.env["BRIEFKASTEN_SECRETS_TEST"];
  });
});

describe("fileSecrets", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "briefkasten-secrets-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the file on the first put, readable by its owner only", async () => {
    const path = join(dir, "secrets.json");
    const secrets = fileSecrets(path);
    expect(await secrets.get("a")).toBeUndefined();
    await secrets.put("a", "1");
    await secrets.put("b", "2");
    expect(await secrets.get("a")).toBe("1");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ a: "1", b: "2" });
    expect((await stat(path)).mode % 0o1000).toBe(0o600);
  });

  it("deletes a key, and leaves the file alone for a key it does not have", async () => {
    const path = join(dir, "secrets.json");
    const secrets = fileSecrets(path);
    await secrets.put("a", "1");
    await secrets.put("b", "2");
    await secrets.delete("a");
    await secrets.delete("missing");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ b: "2" });
  });

  it("refuses when the directory cannot be written", async () => {
    const secrets = fileSecrets(join(dir, "missing", "secrets.json"));
    await expect(secrets.put("a", "1")).rejects.toThrow(/not writable/);
  });

  it("fails on a file it cannot read", async () => {
    await expect(fileSecrets(dir).get("a")).rejects.toThrow();
    const path = join(dir, "bad.json");
    await writeFile(path, "[1]");
    await expect(fileSecrets(path).get("a")).rejects.toThrow();
  });
});
