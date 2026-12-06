import type { Adapter } from "./adapter";
import type { DesiredConfig } from "./desired";
import type { Settings } from "./document";
import type { BriefkastenEvent } from "./events";
import type { Limits, Tenant, TenantStatus } from "./model";
import type { Mutation } from "./mutations";

/**
 * The gateway's ports. Each is an interface with adapters chosen in config, so the same gateway
 * runs on Node (files, SQLite, `node:http`) and on a Cloudflare Worker (KV/D1, a Durable Object's
 * SQLite, hibernating WebSockets). Every method is async, whatever the adapter, so either runtime
 * can implement it.
 */

// ── Config source ──────────────────────────────────────────────────────────

export interface LoadedConfig {
  readonly settings: Settings;
  readonly tenants: readonly Tenant[];
}

/** The tenant operations of a `multi` instance's store. */
export interface TenantAdmin {
  create(tenant: Tenant): Promise<void>;
  update(
    name: string,
    patch: { readonly status?: TenantStatus; readonly plan?: string; readonly limits?: Limits },
  ): Promise<void>;
  delete(name: string): Promise<void>;
  /** Takes a control plane's desired config; answers the version now in force. */
  replace(config: DesiredConfig): Promise<number>;
}

export interface ConfigSource {
  /** What the source describes now: the settings and every tenant, secrets read. */
  load(): Promise<LoadedConfig>;
  /** Why the source cannot be written, or `undefined` when it can. */
  readOnly(): Promise<string | undefined>;
  /** Applies a change to a tenant; refuses with `read_only` when it cannot write. */
  apply(tenant: string, mutation: Mutation): Promise<void>;
  /** Present in `multi` mode only. */
  readonly tenants?: TenantAdmin;
}

// ── Event store and meter ──────────────────────────────────────────────────

export interface Verification {
  readonly ok: boolean;
  /** How the adapter verified the delivery, e.g. `github`. */
  readonly method: string;
  readonly reason: string | null;
}

/** An event as kept: the envelope and what the gateway knows about its delivery. */
export interface StoredEvent extends BriefkastenEvent {
  readonly verification: Verification;
  /** Accepted over the monthly budget under the `hold` policy: kept, not delivered. */
  readonly held: boolean;
  readonly sizeBytes: number;
  /** The provider's headers, without credentials. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface EventQuery {
  readonly project?: string;
  readonly source?: string;
  readonly event?: string;
  /** Only events after this id. */
  readonly since?: string;
  /** Only events before this id (paging back). */
  readonly before?: string;
  readonly verified?: boolean;
  readonly limit: number;
}

export interface Delivery {
  readonly subscriber: string;
  readonly attempt: number;
  readonly at: string;
  readonly status: "delivered" | "failed";
  readonly latencyMs: number | null;
  readonly error: string | null;
  readonly redelivery: boolean;
}

export const COUNTERS = [
  "events",
  "verificationFailures",
  "deliveries",
  "deliveryFailures",
  "rateLimited",
  "bytes",
] as const;
export type Counter = (typeof COUNTERS)[number];

export interface MeterEntry {
  readonly tenant: string;
  /** Epoch milliseconds; counted in its hour. */
  readonly at: number;
  readonly project: string;
  readonly source: string;
  readonly event: string;
  readonly counts: Readonly<Partial<Record<Counter, number>>>;
}

export const USAGE_DIMENSIONS = ["hour", "day", "project", "source", "event"] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

export type UsageCounts = Readonly<Record<Counter, number>>;

export interface UsageRow extends UsageCounts {
  /** `2026-12-03T14` by hour, `2026-12-03` by day. */
  readonly bucket?: string;
  readonly project?: string;
  readonly source?: string;
  readonly event?: string;
}

export interface EventStore {
  append(event: StoredEvent): Promise<void>;
  /**
   * The deliverable (verified, not held) events after `since`, oldest first. `found` is false
   * when `since` is not (or no longer) kept: the reader may have missed events.
   */
  after(
    tenant: string,
    since: string | undefined,
    limit: number,
  ): Promise<{ readonly events: readonly StoredEvent[]; readonly found: boolean }>;
  /** History, newest first. */
  list(tenant: string, query: EventQuery): Promise<readonly StoredEvent[]>;
  get(tenant: string, id: string): Promise<StoredEvent | undefined>;
  /** Held events, oldest first. */
  held(tenant: string, limit: number): Promise<readonly StoredEvent[]>;
  release(tenant: string, id: string): Promise<void>;
  recordDelivery(tenant: string, eventId: string, delivery: Delivery): Promise<void>;
  deliveries(tenant: string, eventId: string): Promise<readonly Delivery[]>;
  meter(entry: MeterEntry): Promise<void>;
  usage(
    tenant: string,
    query: { readonly from: number; readonly to: number; readonly by: readonly UsageDimension[] },
  ): Promise<readonly UsageRow[]>;
  /** Drops a tenant's events accepted before `before` (epoch ms); answers how many. */
  prune(tenant: string, before: number): Promise<number>;
  /** Drops everything a tenant has: events, deliveries, meters. */
  dropTenant(tenant: string): Promise<void>;
}

// ── Key-value state (sign-in codes, sessions, a `multi` instance's tenants) ──

export interface KeyValueStore {
  get(key: string): Promise<string | undefined>;
  /** `expiresAt` in epoch milliseconds; an expired key reads as missing. */
  put(key: string, value: string, expiresAt?: number): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<readonly { readonly key: string; readonly value: string }[]>;
}

// ── Secrets ────────────────────────────────────────────────────────────────

export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  /** Refuses with `read_only` when the store cannot be written (the environment). */
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

// ── Subscriber and manager auth ─────────────────────────────────────────────

export type Principal =
  | { readonly kind: "admin"; readonly name: string }
  | {
      readonly kind: "tenant";
      readonly tenant: string;
      readonly scope: "manage" | "subscribe";
      readonly name: string;
      readonly project: string | null;
      readonly filters: readonly string[];
    };

/** Turns a bearer token into who presents it: a static token, a session, a signed token. */
export interface TokenVerifier {
  verify(token: string): Promise<Principal | undefined>;
}

// ── Mail ───────────────────────────────────────────────────────────────────

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly from?: string;
}

export interface Mailer {
  readonly name: string;
  send(message: MailMessage): Promise<{ readonly id: string }>;
}

// ── Adapters ───────────────────────────────────────────────────────────────

/** Finds a source adapter by id (`github`): a config's own, or an installed package's. */
export interface AdapterRegistry {
  resolve(id: string): Promise<Adapter<unknown> | undefined>;
  /** Every adapter it can resolve without being asked by id (for `adapters.list`). */
  list(): Promise<readonly Adapter<unknown>[]>;
}

/** The clock and the randomness, so a test and a Worker can give their own. */
export interface Runtime {
  readonly now: () => number;
  readonly random: (size: number) => Uint8Array;
}
