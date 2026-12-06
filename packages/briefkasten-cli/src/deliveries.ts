import { generic } from "@briefkasten/adapter-generic";
import { github } from "@briefkasten/adapter-github";
import { linear } from "@briefkasten/adapter-linear";
import { nightwatch } from "@briefkasten/adapter-nightwatch";
import { posthog } from "@briefkasten/adapter-posthog";
import { sentry } from "@briefkasten/adapter-sentry";
import type { DeliveryBuilder } from "briefkasten";

/**
 * The typed event builders of every adapter the CLI knows, by adapter id, named as `--event`
 * takes them: the builder's path in snake case (`github.events.pullRequest.opened` is
 * `pull_request.opened`).
 */

interface BuilderTree {
  readonly [name: string]: DeliveryBuilder | BuilderTree;
}

const TREES: Readonly<Record<string, BuilderTree>> = {
  generic: generic.events,
  github: github.events,
  linear: linear.events,
  nightwatch: nightwatch.events,
  posthog: posthog.events,
  sentry: sentry.events,
};

function snake(name: string): string {
  return name.replaceAll(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase();
}

function flatten(tree: BuilderTree, prefix: string): [string, DeliveryBuilder][] {
  return Object.entries(tree).flatMap(([name, each]) => {
    const path = prefix === "" ? snake(name) : `${prefix}.${snake(name)}`;
    return typeof each === "function" ? [[path, each]] : flatten(each, path);
  });
}

/** An adapter's builders, by event name, in the order the adapter declares them. */
export function buildersOf(adapter: string): ReadonlyMap<string, DeliveryBuilder> {
  const tree = Object.hasOwn(TREES, adapter) ? TREES[adapter] : undefined;
  if (tree === undefined) {
    throw new Error(
      `the CLI cannot build ${adapter} deliveries (it can: ${Object.keys(TREES).join(", ")})`,
    );
  }
  return new Map(flatten(tree, ""));
}
