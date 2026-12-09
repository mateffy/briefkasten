/**
 * The parts of the Workers runtime briefkasten uses, as narrow interfaces: the bindings, a
 * Durable Object's state, its SQLite and its hibernating WebSockets. The runtime's own objects
 * fit them; a test gives fakes. Nothing here imports `cloudflare:workers`, so every module runs
 * under Node too.
 */

/** A Durable Object namespace binding (`[[durable_objects.bindings]]`). */
export interface ObjectNamespace {
  idFromName(name: string): ObjectId;
  get(id: ObjectId): ObjectStub;
  /** The same namespace, its objects made and kept only in this jurisdiction. */
  jurisdiction(name: Jurisdiction): ObjectNamespace;
}

/** A Durable Object jurisdiction: where an object runs and stores its data. */
export type Jurisdiction = "eu" | "fedramp";

/**
 * Where the Worker makes its objects (`JURISDICTION`): `eu` in production, so a tenant's events,
 * its config and secrets, and the directory are stored in the EU and nowhere else. `none` only
 * where jurisdictions do not exist: workerd under `wrangler dev` refuses them. Unset is refused, so
 * a deploy never makes objects outside the EU by leaving it out.
 */
export function jurisdictionOf(env: Pick<Env, "JURISDICTION">): Jurisdiction | undefined {
  switch (env.JURISDICTION) {
    case "eu":
    case "fedramp":
      return env.JURISDICTION;
    case "none":
      return undefined;
    default:
      throw new Error(
        `JURISDICTION must be eu, fedramp or none (wrangler dev), not ${env.JURISDICTION ?? "unset"}`,
      );
  }
}

/** The object of this name in the namespace, made and kept in the Worker's jurisdiction. */
export function objectNamed(
  namespace: ObjectNamespace,
  name: string,
  env: Pick<Env, "JURISDICTION">,
): ObjectStub {
  const jurisdiction = jurisdictionOf(env);
  const scoped = jurisdiction === undefined ? namespace : namespace.jurisdiction(jurisdiction);
  return scoped.get(scoped.idFromName(name));
}

export interface ObjectId {
  toString(): string;
}

export interface ObjectStub {
  fetch(request: Request): Promise<Response>;
}

/** An Analytics Engine dataset binding (`[[analytics_engine_datasets]]`). */
export interface AnalyticsDataset {
  writeDataPoint(point: {
    readonly indexes?: readonly string[];
    readonly blobs?: readonly string[];
    readonly doubles?: readonly number[];
  }): void;
}

/** A rate limiting binding (`[[ratelimits]]`). */
export interface RateLimitBinding {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

/** The Worker's environment: its bindings, its vars and its secrets. */
export interface Env {
  readonly TENANTS: ObjectNamespace;
  readonly DIRECTORY: ObjectNamespace;
  readonly USAGE?: AnalyticsDataset;
  readonly HOOK_LIMITER?: RateLimitBinding;
  /** Where providers and subscribers reach the Worker, e.g. `https://briefkasten-inbox.example`. */
  readonly PUBLIC_URL?: string;
  /** The admin token (a secret): the control plane's credential. */
  readonly ADMIN_TOKEN?: string;
  /** The control plane's Ed25519 public key (raw, base64url) and its id. */
  readonly CONFIG_VERIFY_KEY?: string;
  readonly CONFIG_VERIFY_KEY_ID?: string;
  /** A second key while the control plane rotates its signing key. */
  readonly CONFIG_VERIFY_KEY_NEXT?: string;
  readonly CONFIG_VERIFY_KEY_NEXT_ID?: string;
  /** The largest hook body, in bytes. */
  readonly MAX_BODY_BYTES?: string;
  /**
   * The gateway's Standard Webhooks secret key (`whsk_…`, a secret): every push is also signed
   * with it (`v2a`), and the management API shows its public key.
   */
  readonly ENDPOINT_SIGNING_KEY?: string;
  readonly VERSION?: string;
  /** Where the objects live: `eu`, or `none` under `wrangler dev` ({@link jurisdictionOf}). */
  readonly JURISDICTION?: string;
}

/** A Durable Object's SQLite (`ctx.storage.sql`). */
export interface SqlStorage {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): unknown[] };
}

/** A WebSocket the object accepted with the Hibernation API. */
export interface HibernatingSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** A Durable Object's state (`ctx`), as much as the objects use. */
export interface ObjectState {
  readonly storage: {
    readonly sql: SqlStorage;
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
  };
  acceptWebSocket(socket: HibernatingSocket): void;
  getWebSockets(): HibernatingSocket[];
  setWebSocketAutoResponse(pair: unknown): void;
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T>;
}

/** What only the Workers runtime makes: WebSocket pairs, the 101 answer, the ping auto-response. */
export interface SocketFactory {
  /** A new pair: the end the client gets, and the end the object accepts. */
  pair(): { readonly client: unknown; readonly server: HibernatingSocket };
  /** The answer that hands the client its end. */
  upgraded(client: unknown, protocol: string | undefined): Response;
  /** The request-response pair the runtime answers without waking the object. */
  autoResponse(request: string, response: string): unknown;
}
