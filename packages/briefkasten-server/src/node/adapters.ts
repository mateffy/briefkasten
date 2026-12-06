import { ADAPTERS } from "@briefkasten/presets";
import { recordOf, type Adapter, type AdapterRegistry } from "briefkasten";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Finds a source adapter by id on Node: the built-in ones (`@briefkasten/presets`), the definitions
 * a TypeScript config brought, else the installed package `@briefkasten/adapter-<id>`, resolved from the config's directory first (where
 * an installer links the packages) and then from briefkasten's own. The package exports its
 * definition as `adapter`.
 */

function isAdapter(value: unknown): value is Adapter<unknown> {
  const record = recordOf(value);
  return (
    typeof record["id"] === "string" &&
    typeof record["create"] === "function" &&
    typeof record["optionsSchema"] === "object" &&
    typeof record["events"] === "object"
  );
}

export type ModuleImporter = (specifier: string) => Promise<unknown>;

function resolveFrom(directories: readonly string[], name: string): string | undefined {
  for (const directory of directories) {
    try {
      return createRequire(join(directory, "noop.js")).resolve(name);
    } catch {
      // Not installed there; try the next place.
    }
  }
  return undefined;
}

export function nodeAdapterRegistry(options: {
  /** A TypeScript config's own adapters; one with a built-in adapter's id takes its place. */
  readonly known?: readonly Adapter<unknown>[];
  /** Where to resolve adapter packages from, in order. */
  readonly from: readonly string[];
  readonly importer?: ModuleImporter;
}): AdapterRegistry {
  const load: ModuleImporter = options.importer ?? ((specifier) => import(specifier));
  const cache = new Map<string, Adapter<unknown> | undefined>(
    [...ADAPTERS, ...(options.known ?? [])].map((adapter) => [adapter.id, adapter]),
  );
  return {
    list: () =>
      Promise.resolve(
        [...cache.values()].flatMap((adapter) => (adapter === undefined ? [] : [adapter])),
      ),
    async resolve(id) {
      if (cache.has(id)) {
        return cache.get(id);
      }
      const path = resolveFrom(options.from, `@briefkasten/adapter-${id}`);
      const loaded =
        path === undefined ? undefined : recordOf(await load(pathToFileURL(path).href))["adapter"];
      const adapter = isAdapter(loaded) && loaded.id === id ? loaded : undefined;
      cache.set(id, adapter);
      return adapter;
    },
  };
}
