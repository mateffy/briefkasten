import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { echoAdapter } from "../test-kit";
import { nodeAdapterRegistry } from "./adapters";

/** A directory with `node_modules/@briefkasten/adapter-<id>` exporting `source` as its module. */
async function installed(packages: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "briefkasten-adapters-"));
  for (const [id, source] of Object.entries(packages)) {
    const root = join(dir, "node_modules", "@briefkasten", `adapter-${id}`);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: `@briefkasten/adapter-${id}`, type: "module", main: "index.mjs" }),
    );
    await writeFile(join(root, "index.mjs"), source);
  }
  return dir;
}

const ADAPTER = (id: string) =>
  `export const adapter = { id: "${id}", optionsSchema: {}, events: {}, create: () => ({}) };`;

describe("the Node adapter registry", () => {
  it("knows a config's own adapters, then installed packages in the order given, once each", async () => {
    const first = await installed({ fake: ADAPTER("fake") });
    const second = await installed({ fake: ADAPTER("other"), more: ADAPTER("more") });
    const loaded: string[] = [];
    const registry = nodeAdapterRegistry({
      known: [echoAdapter()],
      from: [join(first, "missing"), first, second],
      importer: (specifier) => {
        loaded.push(specifier);
        return import(specifier);
      },
    });
    expect((await registry.resolve("echo"))?.id).toBe("echo");
    expect((await registry.resolve("fake"))?.id).toBe("fake");
    expect((await registry.resolve("fake"))?.id).toBe("fake");
    expect((await registry.resolve("more"))?.id).toBe("more");
    expect(await registry.resolve("none")).toBeUndefined();
    expect(loaded).toHaveLength(2);
    const listed = (await registry.list()).map((adapter) => adapter.id);
    expect(listed).toEqual(expect.arrayContaining(["github", "stripe", "echo", "fake", "more"]));
    expect(listed).not.toContain("none");
  });

  it("refuses a package whose adapter is not one, or is another adapter's", async () => {
    const dir = await installed({
      empty: "export const adapter = 1;",
      mislabeled: ADAPTER("something-else"),
    });
    const registry = nodeAdapterRegistry({ from: [dir] });
    expect(await registry.resolve("empty")).toBeUndefined();
    expect(await registry.resolve("mislabeled")).toBeUndefined();
  });
});
