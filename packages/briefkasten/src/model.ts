import { z } from "zod";
import type { StoredSecret } from "./secrets";
import { messageOf } from "./messages";
import { parseTemplate } from "./spec/template";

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

/** What a token may do. `admin` is instance-wide and exists in `multi` mode only. */
export const Scope = z.enum(["admin", "manage", "subscribe"]);
export type Scope = z.infer<typeof Scope>;

/** The delivery modes a subscriber can have. */
export const DeliveryMode = z.enum(["all", "one"]);
export type DeliveryMode = z.infer<typeof DeliveryMode>;

/**
 * What a tenant's subscribers may use of delivery: its modes, receipts, and caps. A subscriber's
 * policy outside them is refused when the config is read; the gateway enforces the caps live.
 */
export const DeliveryLimits = z.object({
  /** The modes a subscriber may choose; `all` is always among them. */
  modes: z
    .array(DeliveryMode)
    .min(1)
    .refine((modes) => modes.includes("all"), "every plan has mode all"),
  /** Whether a subscriber may turn on delivery receipts. */
  receipts: z.boolean(),
  /** At most this many connected instances per subscriber; `null` is unlimited. */
  maxInstances: z.number().int().positive().nullable(),
  /** At most this many events in flight per instance (it caps the prefetch); `null` is unlimited. */
  maxInFlight: z.number().int().positive().nullable(),
});
export type DeliveryLimits = z.infer<typeof DeliveryLimits>;

/** Every delivery feature, uncapped: a self-hosted instance's. */
export const ALL_DELIVERY: DeliveryLimits = {
  modes: ["all", "one"],
  receipts: true,
  maxInstances: null,
  maxInFlight: null,
};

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
  delivery: DeliveryLimits,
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
  delivery: ALL_DELIVERY,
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

// ── Delivery: how a subscriber's instances share its events, and what they report back ──

/** The longest sticky key template. */
const KEY_LIMIT = 200;
/** Caps (docs/briefkasten-protocol.md §4): fixed, not plan fields. */
export const MAX_PREFETCH = 1000;
export const MAX_ATTEMPTS = 50;
export const MAX_TIMEOUT_SECONDS = 3600;
const MAX_INITIAL_SECONDS = 3600;
const MAX_BACKOFF_SECONDS = 86_400;

/** How a `one` group picks the instance for an event. */
export const Strategy = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("round-robin") }),
  /** Fewest events in flight; needs receipts (without them nothing is ever in flight). */
  z.object({ kind: z.literal("least-busy") }),
  z.object({ kind: z.literal("random") }),
  /**
   * The same key to the same instance (rendezvous hashing over the live instances). `key` is a
   * template in the engine's grammar, read over the event. With receipts, one key's events are
   * handled strictly in order.
   */
  z.object({
    kind: z.literal("sticky"),
    key: z
      .string()
      .min(1)
      .max(KEY_LIMIT)
      .superRefine((key, context) => {
        try {
          parseTemplate(key, "event");
        } catch (error) {
          context.addIssue({ code: "custom", message: messageOf(error) });
        }
      }),
  }),
]);
export type Strategy = z.infer<typeof Strategy>;

/** The longest list of waits a schedule may give. */
const MAX_SCHEDULE = MAX_ATTEMPTS;

/**
 * How long a failed event waits before its next attempt. `fixed` waits the initial time each
 * time; `exponential` doubles it up to the maximum; `schedule` waits the listed times in turn
 * (the last one again once they are used up), each moved by up to `jitter` of itself either way,
 * so a burst of failures does not come back as a burst.
 */
export const Backoff = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["fixed", "exponential"]),
    /** The wait before the second attempt. */
    initialSeconds: z.number().int().min(0).max(MAX_INITIAL_SECONDS),
    /** The longest wait (exponential doubles up to it). */
    maxSeconds: z.number().int().min(1).max(MAX_BACKOFF_SECONDS),
  }),
  z.object({
    kind: z.literal("schedule"),
    /** The wait after each failed attempt, in order: the first is the wait before attempt 2. */
    seconds: z.array(z.number().int().min(0).max(MAX_BACKOFF_SECONDS)).min(1).max(MAX_SCHEDULE),
    /** The share of a wait it may move by, either way (0.1: ±10%). */
    jitter: z.number().min(0).max(1),
  }),
]);
export type Backoff = z.infer<typeof Backoff>;

/** Delivery receipts: each connection reports each event's outcome. An ack is a `done` receipt. */
export const Receipts = z.object({
  /** How long an instance holds an event before it counts as lost (its lease). */
  timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS),
  /** Attempts in all, the first one included; after the last the event is dead-lettered. */
  attempts: z.number().int().min(1).max(MAX_ATTEMPTS),
  backoff: Backoff,
  /** Keep a failed receipt's error (message, type, stack). Off: outcomes only ("just acks"). */
  errors: z.boolean(),
});
export type Receipts = z.infer<typeof Receipts>;

const NEEDS_RECEIPTS =
  "needs receipts: without them nothing is ever in flight, so there is nothing to count";

export const DeliveryPolicy = z
  .discriminatedUnion("mode", [
    /** Every open connection gets every event (the default). */
    z.object({ mode: z.literal("all"), receipts: Receipts.nullable() }),
    /** Each event to exactly one live connection. */
    z.object({
      mode: z.literal("one"),
      strategy: Strategy,
      /** At most this many events in flight per instance; needs receipts. */
      prefetch: z.number().int().min(1).max(MAX_PREFETCH).nullable(),
      receipts: Receipts.nullable(),
    }),
  ])
  .superRefine((policy, context) => {
    if (policy.mode !== "one" || policy.receipts !== null) {
      return;
    }
    if (policy.strategy.kind === "least-busy") {
      context.addIssue({
        code: "custom",
        path: ["strategy"],
        message: `least-busy ${NEEDS_RECEIPTS}`,
      });
    }
    if (policy.prefetch !== null) {
      context.addIssue({
        code: "custom",
        path: ["prefetch"],
        message: `prefetch ${NEEDS_RECEIPTS}`,
      });
    }
  });
export type DeliveryPolicy = z.infer<typeof DeliveryPolicy>;

/** A subscriber's policy when none is chosen: every connection gets every event, no receipts. */
export const DEFAULT_DELIVERY: DeliveryPolicy = { mode: "all", receipts: null };

// ── Push endpoints: a subscriber whose events the gateway POSTs to an HTTP endpoint ──

/**
 * An endpoint's id: what its `v2a` signatures are made for (Standard Webhooks), so a signature
 * for one endpoint does not verify at another. 1–64 of `A-Z a-z 0-9 _ -`: never a `.`.
 */
export const EndpointId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "1–64 of A-Z a-z 0-9 _ - (no '.')");

/** One of an endpoint's secrets, as the gateway keeps it. */
export const StoredSecretValue = z.object({
  value: z.string().min(1),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});

/**
 * A push subscriber's endpoint: where the gateway POSTs each of its events, signed per Standard
 * Webhooks with every live secret (`whsec_`, newest first; one being rotated out has an
 * `expiresAt`). Whether it is disabled (it answered 410) is the gateway's state, not config.
 */
export const Endpoint = z.object({
  id: EndpointId,
  url: z.url({ protocol: /^https?$/ }).max(2048),
  secrets: z.array(StoredSecretValue).min(1),
});
export type Endpoint = z.infer<typeof Endpoint>;

/** An endpoint, generic over how a secret is held (its value, or where it is kept). */
export interface EndpointShape<S> {
  readonly id: string;
  readonly url: string;
  readonly secrets: readonly StoredSecret<S>[];
}

/**
 * Why a subscriber's endpoint and delivery policy do not go together; nothing when they do. A
 * push subscriber is a group of one instance, the endpoint, so it is mode `one` (its events wait
 * in the log while the endpoint is away), and the HTTP answer is its receipt, so it has receipts.
 */
export function endpointPolicyRefusal(
  endpoint: unknown,
  delivery: DeliveryPolicy | null,
): string | undefined {
  if (endpoint === null || endpoint === undefined) {
    return undefined;
  }
  if (delivery === null) {
    return "only a subscriber has an endpoint";
  }
  return delivery.mode === "one" && delivery.receipts !== null
    ? undefined
    : "a subscriber with an endpoint has delivery mode one with receipts: the HTTP answer is its receipt";
}

/** A token as it is kept: only its hash. */
export const Token = z
  .object({
    scope: Scope,
    /** The one project it is limited to, or `null` for every project of the tenant. */
    project: Name.nullable(),
    /** Address globs (`<project>:<adapter>:<source>:<target>:<event>`); empty is everything. */
    filters: z.array(z.string().min(1).max(GLOB_LIMIT)),
    tokenSha256: Sha256,
    createdAt: z.string(),
    /** A subscriber's delivery policy; `null` for a manage or admin token. */
    delivery: DeliveryPolicy.nullable(),
    /** A push subscriber's endpoint; `null` for one that connects out, and for every other token. */
    endpoint: Endpoint.nullable(),
  })
  .refine((token) => (token.scope === "subscribe") === (token.delivery !== null), {
    path: ["delivery"],
    message: "a subscribe token has a delivery policy, and only a subscribe token",
  })
  .superRefine((token, context) => {
    const refusal = endpointPolicyRefusal(token.endpoint, token.delivery);
    if (refusal !== undefined) {
      context.addIssue({ code: "custom", path: ["endpoint"], message: refusal });
    }
  });
export type Token = z.infer<typeof Token>;

/**
 * One webhook sender: an adapter, its options, and the secrets it verifies deliveries with,
 * newest first (one being rotated out has an `expiresAt`).
 */
export interface SourceShape<S> {
  readonly adapter: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly secrets: readonly StoredSecret<S>[];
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

/** Why a delivery policy is outside a tenant's delivery limits, naming its field; nothing when inside. */
export function deliveryRefusal(
  policy: DeliveryPolicy,
  limits: DeliveryLimits,
): { readonly field: string; readonly message: string } | undefined {
  if (!limits.modes.includes(policy.mode)) {
    return { field: "delivery.mode", message: `the plan does not allow mode ${policy.mode}` };
  }
  if (policy.receipts !== null && !limits.receipts) {
    return { field: "delivery.receipts", message: "the plan does not allow delivery receipts" };
  }
  if (
    policy.mode === "one" &&
    policy.prefetch !== null &&
    limits.maxInFlight !== null &&
    policy.prefetch > limits.maxInFlight
  ) {
    return {
      field: "delivery.prefetch",
      message: `the plan allows at most ${limits.maxInFlight} events in flight per instance`,
    };
  }
  return undefined;
}
