import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BRIEFKASTEN_CLOUD_URL,
  cloudUrl,
  isUrl,
  localConfig,
  normalizeUrl,
  resolveTarget,
  storedTarget,
  storeTarget,
} from "./targets";
import { harness } from "./test-kit";

describe("urls", () => {
  it("normalizes and refuses what is not http(s)", () => {
    expect(normalizeUrl("https://a.example/")).toBe("https://a.example");
    expect(() => normalizeUrl("ftp://a.example")).toThrow(/local/);
    expect(isUrl("https://a.example")).toBe(true);
    expect(isUrl("me@a.example")).toBe(false);
  });

  it("knows the hosted service, and lets the environment move it", () => {
    expect(cloudUrl({})).toBe(BRIEFKASTEN_CLOUD_URL);
    expect(cloudUrl({ BRIEFKASTEN_CLOUD_URL: "https://staging.example" })).toBe(
      "https://staging.example",
    );
  });
});

describe("targets", () => {
  it("defaults to the hosted service", async () => {
    const { deps } = await harness();
    expect(await storedTarget(deps)).toBeUndefined();
    expect(await resolveTarget(deps)).toEqual({ kind: "remote", url: BRIEFKASTEN_CLOUD_URL });
  });

  it("uses the stored target, which BRIEFKASTEN_URL and --target override", async () => {
    const { deps } = await harness();
    expect(await storeTarget(deps, "https://hooks.example/")).toBe("https://hooks.example");
    expect(await resolveTarget(deps)).toEqual({ kind: "remote", url: "https://hooks.example" });
    expect(
      await resolveTarget({
        ...deps,
        env: { ...deps.env, BRIEFKASTEN_URL: "https://env.example" },
      }),
    ).toEqual({ kind: "remote", url: "https://env.example" });
    expect(
      await resolveTarget({
        ...deps,
        env: { ...deps.env, BRIEFKASTEN_URL: "" },
        flag: "https://flag.example",
      }),
    ).toEqual({ kind: "remote", url: "https://flag.example" });
  });

  it("resolves the local target to its config file", async () => {
    const { deps, dir } = await harness();
    expect(await storeTarget(deps, "local")).toBe("local");
    expect(await resolveTarget({ ...deps, flag: "" })).toEqual({
      kind: "local",
      config: join(dir, "briefkasten.config.json"),
    });
    await writeFile(join(dir, "briefkasten.config.ts"), "");
    expect(await localConfig(dir, undefined)).toBe(join(dir, "briefkasten.config.ts"));
    await writeFile(join(dir, "briefkasten.config.json"), "{}");
    expect(await localConfig(dir, undefined)).toBe(join(dir, "briefkasten.config.json"));
    expect(await localConfig(dir, "other.json")).toBe(join(dir, "other.json"));
    expect(await localConfig(dir, "/abs/x.json")).toBe("/abs/x.json");
    expect(await localConfig(dir, "")).toBe(join(dir, "briefkasten.config.json"));
  });
});
