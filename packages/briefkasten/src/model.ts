import { z } from "zod";

/**
 * The model: a tenant owns projects; a project groups sources (one webhook sender each) and the
 * routes that say which subscribers get which of their events; a token belongs to exactly one
 * tenant and is either a subscriber's (it streams events) or a manager's (it changes the config).
 * The shapes match the control plane's desired config (`docs/briefkasten-protocol.md`), so a
 * tenant read from a file and one pushed by a control plane are the same thing.
 */

/** A tenant, project, source or token name: one URL segment, one address segment. */
export const Name = z
  .string()
  .min(1)
  .max(48)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    "lower-case letters, digits and dashes, starting with a letter or digit",
  );
export type Name = z.infer<typeof Name>;

/**
 * A tenant's id: one URL segment (`/t/<tenant>/hooks/…`), lower-case letters, digits, dashes and
 * underscores. A control plane names its tenants (`t_hyc93ahxacw4`); a single-tenant instance's
 * one is `default`.
 */
export const TenantId = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    "lower-case letters, digits, dashes and underscores, starting with a letter or digit",
  );
export type TenantId = z.infer<typeof TenantId>;

export const Mode = z.enum(["single", "personal", "multi"]);
export type Mode = z.infer<typeof Mode>;

/**
 * The adapters briefkasten knows by id: the ones this repository ships and the ones the hosted
 * service offers. `adapters.list` names those an instance can load.
 */
export const KNOWN_ADAPTERS = [
  "github",
  "linear",
  "nightwatch",
  "posthog",
  "sentry",
  "generic",
] as const;

/** What a token may do. `admin` is instance-wide and exists in `multi` mode only. */
export const Scope = z.enum(["admin", "manage", "subscribe"]);
export type Scope = z.infer<typeof Scope>;

/** A tenant's limits. `null` is unlimited. */
export const Limits = z.object({
  eventsPerMonth: z.number().int().nonnegative().nullable(),
  sources: z.number().int().nonnegative().nullable(),
  subscribers: z.number().int().nonnegative().nullable(),
  /** How long events are kept for `since` catch-up and history. */
  retentionDays: z.number().int().positive(),
  ratePerSourcePerMinute: z.number().int().positive().nullable(),
  /** Over the monthly budget: keep accepting but hold delivery, or refuse with 429. */
  overLimit: z.enum(["hold", "refuse"]),
});
export type Limits = z.infer<typeof Limits>;

export const DEFAULT_RETENTION_DAYS = 3;

/** A self-hosted instance's limits: none, and the default retention. */
export const NO_LIMITS: Limits = {
  eventsPerMonth: null,
  sources: null,
  subscribers: null,
  retentionDays: DEFAULT_RETENTION_DAYS,
  ratePerSourcePerMinute: null,
  overLimit: "refuse",
};

const GLOB_LIMIT = 200;
const ROUTE_TARGETS = 50;

/** Which subscribers get which events of a project. Omitted globs match anything. */
export const Route = z.object({
  match: z.object({
    source: z.string().min(1).max(GLOB_LIMIT).optional(),
    event: z.string().min(1).max(GLOB_LIMIT).optional(),
    target: z.string().min(1).max(GLOB_LIMIT).optional(),
  }),
  /** Subscriber (token) names. */
  to: z.array(Name).max(ROUTE_TARGETS),
});
export type Route = z.infer<typeof Route>;

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in lower-case hex");

/** A token as it is kept: only its hash. */
export const Token = z.object({
  scope: Scope,
  /** The one project it is limited to, or `null` for every project of the tenant. */
  project: Name.nullable(),
  /** Address globs (`<project>:<adapter>:<source>:<target>:<event>`); empty is everything. */
  filters: z.array(z.string().min(1).max(GLOB_LIMIT)),
  tokenSha256: Sha256,
  createdAt: z.string(),
});
export type Token = z.infer<typeof Token>;

/** One webhook sender: an adapter, its options, and the secret it verifies deliveries with. */
export interface SourceShape<S> {
  readonly adapter: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly secret: S;
}

export interface ProjectShape<S> {
  readonly sources: Readonly<Record<string, SourceShape<S>>>;
  readonly routes: readonly Route[];
}

/**
 * The part of a tenant that management changes: its projects and its tokens. Generic over how a
 * secret is held (`S`: the value, or a reference to where it is kept) and how a token is
 * (`T`: its hash, or in a config file possibly the token itself), so one set of mutations edits
 * a config file and a stored tenant alike.
 */
export interface TenantShape<S, T> {
  readonly projects: Readonly<Record<string, ProjectShape<S>>>;
  readonly tokens: Readonly<Record<string, T>>;
}

export const TenantStatus = z.enum(["active", "suspended"]);
export type TenantStatus = z.infer<typeof TenantStatus>;

/** A tenant as the gateway runs it: secrets as values, tokens as hashes. */
export interface Tenant extends TenantShape<string, Token> {
  readonly name: string;
  readonly status: TenantStatus;
  readonly plan: string;
  readonly limits: Limits;
  /** Raised by every change; a control plane's pushes must raise it. */
  readonly version: number;
  /** Who may sign in to manage it by email code. */
  readonly owners: readonly string[];
}

/** The implicit tenant of `single` and `personal` mode. */
export const DEFAULT_TENANT = "default";

/**
 * The project every tenant has: made with the tenant, never deleted, and the one a command acts
 * on when it names no project (`single` mode's only one). Its hook URLs name it like any other
 * project's (`/t/<tenant>/hooks/default/<source>`): one rule, so a source is never read as a
 * project.
 */
export const DEFAULT_PROJECT = "default";

/**
 * A tenant (or the part of it mutations edit) with its default project, made empty when it has
 * none: how an older tenant, a config file and a control plane's config all get it, when read.
 */
export function withDefaultProject<X extends TenantShape<unknown, unknown>>(shape: X): X {
  if (shape.projects[DEFAULT_PROJECT] !== undefined) {
    return shape;
  }
  return {
    ...shape,
    projects: { [DEFAULT_PROJECT]: { sources: {}, routes: [] }, ...shape.projects },
  };
}

/** Whether `name` is a valid {@link Name}. */
export function isName(name: string): boolean {
  return Name.safeParse(name).success;
}
