import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { storedEvent } from "../test/store-contract";
import { sqliteStores } from "./sqlite";

describe("sqliteStores", () => {
  it("keeps events, meters and state in a file across opens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "briefkasten-sqlite-"));
    try {
      const path = join(dir, "briefkasten.db");
      const first = sqliteStores(path);
      await first.events.append(storedEvent({ id: "a" }));
      await first.kv.put("k", "v", Date.now() + 60_000);
      first.close();
      const second = sqliteStores(path);
      expect((await second.events.get("acme", "a"))?.id).toBe("a");
      expect(await second.kv.get("k")).toBe("v");
      second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses an event id it already keeps", async () => {
    const stores = sqliteStores(":memory:");
    await stores.events.append(storedEvent({ id: "a" }));
    await expect(stores.events.append(storedEvent({ id: "a" }))).rejects.toThrow();
    stores.close();
  });
});
