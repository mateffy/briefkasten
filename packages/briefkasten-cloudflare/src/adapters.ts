import type { Adapter, AdapterRegistry } from "briefkasten";
import { adapter as generic } from "@briefkasten/adapter-generic";
import { adapter as github } from "@briefkasten/adapter-github";
import { adapter as linear } from "@briefkasten/adapter-linear";
import { adapter as nightwatch } from "@briefkasten/adapter-nightwatch";
import { adapter as posthog } from "@briefkasten/adapter-posthog";
import { adapter as sentry } from "@briefkasten/adapter-sentry";

/**
 * The source adapters a Worker carries. A Worker cannot install a package at run time, so the
 * adapters are bundled: a source names one of these.
 */

export const BUNDLED: readonly Adapter<unknown>[] = [
  github,
  linear,
  nightwatch,
  posthog,
  sentry,
  generic,
];

export function bundledAdapters(adapters: readonly Adapter<unknown>[] = BUNDLED): AdapterRegistry {
  const byId = new Map(adapters.map((each) => [each.id, each]));
  return { resolve: (id) => Promise.resolve(byId.get(id)) };
}
