import { ConfigError } from "./errors";
import type { Mode } from "./model";

/**
 * A mode is a preset, not a code path: every mode runs the same gateway. It picks the defaults
 * that differ between one person's gateway and a hosted one: the shape of a hook URL, whether the
 * tenants come from a file or a store, and whether the management API may create tenants.
 */
export interface ModePreset {
  /** Where providers post: a path template over `:tenant`, `:project` and `:source`. */
  readonly hookPath: string;
  /** `file`: one config file holds the one tenant. `store`: tenants are pushed or pulled. */
  readonly config: "file" | "store";
  /** Whether the management API creates and deletes tenants (admin tokens). */
  readonly tenants: boolean;
  /** Whether a tenant has more than its one implicit project. */
  readonly projects: boolean;
}

export const MODES: Readonly<Record<Mode, ModePreset>> = {
  single: { hookPath: "/hooks/:source", config: "file", tenants: false, projects: false },
  personal: {
    hookPath: "/hooks/:project/:source",
    config: "file",
    tenants: false,
    projects: true,
  },
  multi: {
    hookPath: "/t/:tenant/hooks/:project/:source",
    config: "store",
    tenants: true,
    projects: true,
  },
};

const PARAMETER = /^:(tenant|project|source)$/;

/** The names a hook path fills in. */
export interface HookAddress {
  readonly tenant?: string;
  readonly project?: string;
  readonly source: string;
}

export interface HookPath {
  readonly template: string;
  /** Whether the path names the project: without it, a source name is unique in its tenant. */
  readonly hasProject: boolean;
  readonly hasTenant: boolean;
  /** The address a request path posts to, and what follows it, or nothing. */
  match(path: string): (HookAddress & { readonly rest: string }) | undefined;
  /** The path for an address. */
  render(address: Required<HookAddress>): string;
}

/**
 * Compiles a hook path template. It must name `:source`, may name `:project`, and names
 * `:tenant` exactly when the mode has several tenants. A template that leaves out the project
 * keeps working URLs a provider already posts to (`/webhooks/:source`).
 */
export function hookPath(template: string, mode: Mode): HookPath {
  const segments = template.split("/").filter((segment) => segment.length > 0);
  const names = segments.filter((segment) => segment.startsWith(":"));
  for (const name of names) {
    if (!PARAMETER.test(name)) {
      throw new ConfigError(`hook path ${template}: unknown parameter ${name}`);
    }
  }
  if (new Set(names).size !== names.length) {
    throw new ConfigError(`hook path ${template}: a parameter appears twice`);
  }
  if (!names.includes(":source")) {
    throw new ConfigError(`hook path ${template}: it must name :source`);
  }
  const hasTenant = names.includes(":tenant");
  if (hasTenant !== MODES[mode].tenants) {
    throw new ConfigError(
      `hook path ${template}: ${mode} mode ${MODES[mode].tenants ? "needs" : "has no"} :tenant`,
    );
  }
  return {
    template,
    hasProject: names.includes(":project"),
    hasTenant,
    match(path) {
      const parts = path.split("/").filter((part) => part.length > 0);
      if (parts.length < segments.length) {
        return undefined;
      }
      const found: Record<string, string> = {};
      for (const [index, segment] of segments.entries()) {
        const part = decodeURIComponent(String(parts[index]));
        if (segment.startsWith(":")) {
          found[segment.slice(1)] = part;
        } else if (segment !== part) {
          return undefined;
        }
      }
      const source = String(found["source"]);
      const tenant = found["tenant"];
      const project = found["project"];
      return {
        source,
        ...(tenant === undefined ? {} : { tenant }),
        ...(project === undefined ? {} : { project }),
        rest: parts.slice(segments.length).join("/"),
      };
    },
    render(address) {
      const values: Readonly<Record<string, string>> = address;
      return `/${segments
        .map((segment) =>
          segment.startsWith(":") ? encodeURIComponent(String(values[segment.slice(1)])) : segment,
        )
        .join("/")}`;
    },
  };
}

/** A source's full hook URL: the public base URL and the rendered path. */
export function hookUrl(
  base: string | undefined,
  path: HookPath,
  address: Required<HookAddress>,
): string {
  return `${(base ?? "").replace(/\/+$/, "")}${path.render(address)}`;
}
