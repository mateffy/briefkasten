import { adapter as generic } from "@briefkasten/adapter-generic";
import { adapter as github } from "@briefkasten/adapter-github";
import { adapter as linear } from "@briefkasten/adapter-linear";
import { adapter as nightwatch } from "@briefkasten/adapter-nightwatch";
import { adapter as posthog } from "@briefkasten/adapter-posthog";
import { adapter as sentry } from "@briefkasten/adapter-sentry";
import type { Adapter, AdapterRegistry, PresetAdapter } from "briefkasten";
import { PRESETS } from "./presets";

/**
 * Every built-in adapter, the one list a gateway, the CLI and a control plane take them from: the
 * ones with packages of their own (generic, GitHub, Linear, Nightwatch, PostHog, Sentry) and this
 * package's presets.
 */
export const ADAPTERS: readonly PresetAdapter[] = [
  generic,
  github,
  linear,
  nightwatch,
  posthog,
  sentry,
  ...PRESETS,
];

/** A registry of adapters by id (the built-in ones by default), which lists them too. */
export function adapterRegistry(adapters: readonly Adapter<unknown>[] = ADAPTERS): AdapterRegistry {
  const byId = new Map(adapters.map((each) => [each.id, each]));
  return {
    resolve: (id) => Promise.resolve(byId.get(id)),
    list: () => Promise.resolve([...byId.values()]),
  };
}

export * from "./presets";
