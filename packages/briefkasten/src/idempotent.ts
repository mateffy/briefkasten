import { AlreadyRunning } from "./receipts";

/**
 * At-least-once delivery means a handler can run twice: a lease that ran out during a network
 * partition, a crash after the work but before the receipt. `idempotent(key, store, run)` makes
 * that harmless: the first run takes the key, a second one while it runs waits (it throws
 * `AlreadyRunning`, which the SDK turns into a retry after the lock's time), and one after it is
 * done returns at once. The lock must hold at least as long as the lease (the subscriber's
 * timeout), or a redelivery after a timeout could take a key the first run still holds.
 *
 *   await idempotent(event.id, redisIdempotency(redis), () => chargeCustomer(event.body));
 */

export { AlreadyRunning };

export type Claim = "claimed" | "running" | "done";

export interface IdempotencyStore {
  /** Takes the key for `ttlMs`; `running` when another holds it, `done` when it finished. */
  claim(
    key: string,
    ttlMs: number,
  ): Promise<{ readonly claim: Claim; readonly remainingMs: number }>;
  /** The key is done: remembered for `ttlMs`. */
  complete(key: string, ttlMs: number): Promise<void>;
  /** The run failed: the key is free again. */
  release(key: string): Promise<void>;
}

export interface IdempotentOptions {
  /** How long a run holds its key: at least the subscriber's timeout. Default 5 minutes. */
  readonly lockMs?: number;
  /** How long a done key is remembered. Default 24 hours. */
  readonly keepMs?: number;
}

const LOCK_MS = 5 * 60 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;

/** Runs `run` once per key across every instance that shares the store; `undefined` when done before. */
export async function idempotent<T>(
  key: string,
  store: IdempotencyStore,
  run: () => Promise<T>,
  options: IdempotentOptions = {},
): Promise<T | undefined> {
  const { claim, remainingMs } = await store.claim(key, options.lockMs ?? LOCK_MS);
  if (claim === "done") {
    return undefined;
  }
  if (claim === "running") {
    throw new AlreadyRunning(key, remainingMs);
  }
  try {
    const result = await run();
    await store.complete(key, options.keepMs ?? KEEP_MS);
    return result;
  } catch (error) {
    await store.release(key);
    throw error;
  }
}

const RUNNING = "running";
const DONE = "done";

/** The store in this process: for one instance, and for tests. */
export function memoryIdempotency(now: () => number = Date.now): IdempotencyStore {
  const keys = new Map<string, { readonly state: Claim; readonly until: number }>();
  return {
    claim: (key, ttlMs) => {
      const held = keys.get(key);
      const at = now();
      if (held !== undefined && held.until > at) {
        return Promise.resolve({ claim: held.state, remainingMs: held.until - at });
      }
      keys.set(key, { state: RUNNING, until: at + ttlMs });
      return Promise.resolve({ claim: "claimed", remainingMs: ttlMs });
    },
    complete: (key, ttlMs) => {
      keys.set(key, { state: DONE, until: now() + ttlMs });
      return Promise.resolve();
    },
    release: (key) => {
      keys.delete(key);
      return Promise.resolve();
    },
  };
}

/**
 * As much of a Redis client as the store uses: `set` with `NX` and `PX`, `get`, `pttl` and `del`.
 * ioredis, node-redis and Upstash fit with a line of glue, and none is a dependency.
 */
export interface RedisLike {
  set(
    key: string,
    value: string,
    options: { readonly NX?: boolean; readonly PX: number },
  ): Promise<unknown>;
  get(key: string): Promise<string | null>;
  pttl(key: string): Promise<number>;
  del(key: string): Promise<unknown>;
}

/** The store in Redis: `SET key running NX PX ttl` takes it, `SET key done PX keep` finishes it. */
export function redisIdempotency(
  redis: RedisLike,
  prefix = "briefkasten:idempotent:",
): IdempotencyStore {
  return {
    claim: async (key, ttlMs) => {
      const name = `${prefix}${key}`;
      const taken = await redis.set(name, RUNNING, { NX: true, PX: ttlMs });
      if (taken !== null && taken !== undefined && taken !== false) {
        return { claim: "claimed", remainingMs: ttlMs };
      }
      const state = await redis.get(name);
      const remainingMs = Math.max(0, await redis.pttl(name));
      return { claim: state === DONE ? "done" : "running", remainingMs };
    },
    complete: async (key, ttlMs) => {
      await redis.set(`${prefix}${key}`, DONE, { PX: ttlMs });
    },
    release: async (key) => {
      await redis.del(`${prefix}${key}`);
    },
  };
}

/** Runs one SQL statement with `$1`-style parameters and answers its rows. */
export type SqlQuery = (
  sql: string,
  params: readonly (string | number)[],
) => Promise<readonly unknown[]>;

/**
 * The store in a SQL database, over `query(sql, params)` (Postgres's `$1` placeholders; SQLite
 * reads them too). It needs one table:
 *
 *   CREATE TABLE briefkasten_idempotency (key TEXT PRIMARY KEY, state TEXT NOT NULL, until_ms BIGINT NOT NULL);
 */
export function sqlIdempotency(
  query: SqlQuery,
  options: { readonly table?: string; readonly now?: () => number } = {},
): IdempotencyStore {
  const table = options.table ?? "briefkasten_idempotency";
  const now = options.now ?? Date.now;
  return {
    claim: async (key, ttlMs) => {
      const at = now();
      await query(`DELETE FROM ${table} WHERE key = $1 AND until_ms <= $2`, [key, at]);
      const inserted = await query(
        `INSERT INTO ${table} (key, state, until_ms) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO NOTHING RETURNING key`,
        [key, RUNNING, at + ttlMs],
      );
      if (inserted.length > 0) {
        return { claim: "claimed", remainingMs: ttlMs };
      }
      const [row] = await query(`SELECT state, until_ms FROM ${table} WHERE key = $1`, [key]);
      const state = typeof row === "object" && row !== null ? Reflect.get(row, "state") : undefined;
      const until =
        typeof row === "object" && row !== null ? Number(Reflect.get(row, "until_ms")) : at;
      return { claim: state === DONE ? "done" : "running", remainingMs: Math.max(0, until - at) };
    },
    complete: async (key, ttlMs) => {
      await query(
        `INSERT INTO ${table} (key, state, until_ms) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET state = excluded.state, until_ms = excluded.until_ms`,
        [key, DONE, now() + ttlMs],
      );
    },
    release: async (key) => {
      await query(`DELETE FROM ${table} WHERE key = $1`, [key]);
    },
  };
}
