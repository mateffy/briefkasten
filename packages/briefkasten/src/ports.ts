import type { Adapter } from "./adapter";
import type { DesiredConfig } from "./desired";
import type { Settings } from "./document";
import type { BriefkastenEvent } from "./events";
import type { Limits, Tenant, TenantStatus } from "./model";
import type { Mutation } from "./mutations";
import type { ReceiptError } from "./protocol";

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

/**
 * What became of one attempt of an event for one subscriber's instance. Without receipts a send
 * is `delivered`; with them it is `pending` until its outcome replaces the status: `done`,
 * `failed`, `timeout` (the lease ran out), `lost` (the connection went and did not come back),
 * `dead` (the attempts are used up), `abandoned` (an `all` instance left for good, or receipts
 * were switched off), `dropped` (a dead letter dropped) or `skipped` (no instance wanted it).
 */
export const DELIVERY_STATUSES = [
  "delivered",
  "pending",
  "done",
  "failed",
  "timeout",
  "lost",
  "dead",
  "abandoned",
  "dropped",
  "skipped",
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export interface Delivery {
  /** The delivery id a receipt names; `null` for a send without receipts. */
  readonly id: string | null;
  readonly subscriber: string;
  /** The connection's instance; `null` for a send without receipts. */
  readonly instance: string | null;
  readonly attempt: number;
  readonly at: string;
  readonly status: DeliveryStatus;
  /** Accepted to sent. */
  readonly latencyMs: number | null;
  /** The instance's own report of how long it took. */
  readonly durationMs: number | null;
  readonly error: ReceiptError | null;
  readonly redelivery: boolean;
}

/** What an outcome changes in a delivery's log row. */
export type DeliveryPatch = Partial<Pick<Delivery, "status" | "durationMs" | "error">>;

/** The counters, in a fixed order: an analytics sink keeps them by position, new ones last. */
export const COUNTERS = [
  "events",
  "verificationFailures",
  "deliveries",
  "deliveryFailures",
  "rateLimited",
  "bytes",
  "deliveriesDone",
  "redeliveries",
  "deadLetters",
] as const;
export type Counter = (typeof COUNTERS)[number];

export interface MeterEntry {
  readonly tenant: string;
  /** Epoch milliseconds; counted in its hour. */
  readonly at: number;
  readonly project: string;
  readonly source: string;
  readonly event: string;
  /** The subscriber a delivery went to; `""` for what is not a delivery (ingest's counts). */
  readonly subscriber: string;
  readonly counts: Readonly<Partial<Record<Counter, number>>>;
}

export const USAGE_DIMENSIONS = [
  "hour",
  "day",
  "project",
  "source",
  "event",
  "subscriber",
] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

export type UsageCounts = Readonly<Record<Counter, number>>;

export interface UsageRow extends UsageCounts {
  /** `2026-12-03T14` by hour, `2026-12-03` by day. */
  readonly bucket?: string;
  readonly project?: string;
  readonly source?: string;
  readonly event?: string;
  readonly subscriber?: string;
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
  /** The id of the newest deliverable event, or nothing when there is none. */
  newest(tenant: string): Promise<string | undefined>;
  /** History, newest first. */
  list(tenant: string, query: EventQuery): Promise<readonly StoredEvent[]>;
  get(tenant: string, id: string): Promise<StoredEvent | undefined>;
  /** Held events, oldest first. */
  held(tenant: string, limit: number): Promise<readonly StoredEvent[]>;
  release(tenant: string, id: string): Promise<void>;
  recordDelivery(tenant: string, eventId: string, delivery: Delivery): Promise<void>;
  /** Changes the log row of one delivery id (an outcome arrived); nothing when it is not kept. */
  updateDelivery(
    tenant: string,
    eventId: string,
    deliveryId: string,
    patch: DeliveryPatch,
  ): Promise<void>;
  deliveries(tenant: string, eventId: string): Promise<readonly Delivery[]>;
  meter(entry: MeterEntry): Promise<void>;
  usage(
    tenant: string,
    query: { readonly from: number; readonly to: number; readonly by: readonly UsageDimension[] },
  ): Promise<readonly UsageRow[]>;
  /**
   * Drops a tenant's events accepted before `before` (epoch ms), except those in `keep` (an open
   * delivery still refers to them); answers how many.
   */
  prune(tenant: string, before: number, keep?: ReadonlySet<string>): Promise<number>;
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
