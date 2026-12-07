import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  AlreadyRunning,
  idempotent,
  memoryIdempotency,
  redisIdempotency,
  sqlIdempotency,
  type IdempotencyStore,
  type RedisLike,
} from "./idempotent";

/** A Redis-like client in memory, with expiry on a settable clock. */
function fakeRedis(clock: { now: number }): RedisLike {
  const keys = new Map<string, { value: string; until: number }>();
  const live = (key: string): { value: string; until: number } | undefined => {
    const found = keys.get(key);
    return found !== undefined && found.until > clock.now ? found : undefined;
  };
  return {
    set: (key, value, options) => {
      if (options.NX === true && live(key) !== undefined) {
        return Promise.resolve(null);
      }
      keys.set(key, { value, until: clock.now + options.PX });
      return Promise.resolve("OK");
    },
    get: (key) => Promise.resolve(live(key)?.value ?? null),
    pttl: (key) => Promise.resolve((live(key)?.until ?? clock.now - 2) - clock.now),
    del: (key) => {
      keys.delete(key);
      return Promise.resolve(1);
    },
  };
}

function sqlite(clock: { now: number }): IdempotencyStore {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE briefkasten_idempotency (key TEXT PRIMARY KEY, state TEXT NOT NULL, until_ms INTEGER NOT NULL)",
  );
  return sqlIdempotency(
    (sql, params) => Promise.resolve(db.prepare(sql.replaceAll(/\$\d+/g, "?")).all(...params)),
    { now: () => clock.now },
  );
}

const stores: readonly [string, (clock: { now: number }) => IdempotencyStore][] = [
  ["memory", (clock) => memoryIdempotency(() => clock.now)],
  ["redis", (clock) => redisIdempotency(fakeRedis(clock))],
  ["sql", sqlite],
];

/** A release not set yet. */
const NOTHING = (): void => undefined;

describe.each(stores)("idempotent() over the %s store", (_name, make) => {
  it("runs once, refuses a run while one holds the key, and frees a failed run's key", async () => {
    const clock = { now: 1000 };
    const store = make(clock);
    let release: () => void = NOTHING;
    const first = idempotent(
      "e1",
      store,
      () =>
        new Promise<string>((resolve) => {
          release = () => {
            resolve("ran");
          };
        }),
      { lockMs: 60_000 },
    );
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock.now += 10_000;
    const duplicate = await idempotent("e1", store, () => Promise.resolve("twice")).catch(
      (error: unknown) => error,
    );
    expect(duplicate).toBeInstanceOf(AlreadyRunning);
    expect(duplicate instanceof AlreadyRunning ? duplicate.remainingMs : 0).toBe(50_000);
    release();
    expect(await first).toBe("ran");
    expect(await idempotent("e1", store, () => Promise.resolve("again"))).toBeUndefined();

    await expect(idempotent("e2", store, () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(await idempotent("e2", store, () => Promise.resolve("retried"))).toBe("retried");
  });

  it("forgets a lock that ran out, and a done key after its keep time", async () => {
    const clock = { now: 0 };
    const store = make(clock);
    expect((await store.claim("k", 100)).claim).toBe("claimed");
    clock.now = 200;
    expect((await store.claim("k", 100)).claim).toBe("claimed");
    await store.complete("k", 50);
    expect((await store.claim("k", 100)).claim).toBe("done");
    clock.now = 300;
    expect((await store.claim("k", 100)).claim).toBe("claimed");
  });
});

describe("the SQL store", () => {
  it("reads a row it cannot make sense of as running", async () => {
    const answers: unknown[][] = [[], [], [null]];
    const store = sqlIdempotency(() => Promise.resolve(answers.shift() ?? []), {
      table: "t",
      now: () => 5,
    });
    expect(await store.claim("k", 10)).toEqual({ claim: "running", remainingMs: 0 });
  });

  it("uses the clock and the table by default", async () => {
    const seen: string[] = [];
    const store = sqlIdempotency((sql) => {
      seen.push(sql);
      return Promise.resolve([{ key: "k" }]);
    });
    expect((await store.claim("k", 10)).claim).toBe("claimed");
    expect(seen[0]).toContain("briefkasten_idempotency");
  });
});

describe("the memory store", () => {
  it("runs on the system clock by default", async () => {
    expect(await idempotent("x", memoryIdempotency(), () => Promise.resolve(1))).toBe(1);
  });
});
