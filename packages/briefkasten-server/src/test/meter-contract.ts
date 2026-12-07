import { describe, expect, it } from "vitest";
import { T0, type StoresUnderTest } from "./store-contract";

/** The meter's part of the store contract: counts by hour, and usage by what was asked. */
export function describeMeter(name: string, open: () => Promise<StoresUnderTest>): void {
  describe(`${name}: meter`, () => {
    const HOUR = 3_600_000;
    async function metered(): Promise<StoresUnderTest> {
      const stores = await open();
      const entry = { tenant: "acme", project: "p1", source: "s1", event: "push", subscriber: "" };
      await stores.events.meter({ ...entry, at: T0, counts: { events: 1, bytes: 10 } });
      await stores.events.meter({
        ...entry,
        at: T0 + 60_000,
        counts: { events: 2 },
      });
      await stores.events.meter({
        ...entry,
        subscriber: "workers",
        at: T0 + 60_000,
        counts: { deliveries: 3, deliveriesDone: 2, redeliveries: 1, deadLetters: 1 },
      });
      await stores.events.meter({
        ...entry,
        project: "p2",
        event: "issues",
        at: T0 + HOUR,
        counts: { events: 1, verificationFailures: 1, deliveryFailures: 1, rateLimited: 2 },
      });
      await stores.events.meter({ ...entry, tenant: "else", at: T0, counts: { events: 9 } });
      return stores;
    }
    const zero = {
      events: 0,
      verificationFailures: 0,
      deliveries: 0,
      deliveryFailures: 0,
      rateLimited: 0,
      bytes: 0,
      deliveriesDone: 0,
      redeliveries: 0,
      deadLetters: 0,
    };
    const outcomes = { deliveries: 3, deliveriesDone: 2, redeliveries: 1, deadLetters: 1 };

    it("sums every counter without a grouping", async () => {
      const { events, close } = await metered();
      expect(await events.usage("acme", { from: T0, to: T0 + 2 * HOUR, by: [] })).toEqual([
        {
          events: 4,
          verificationFailures: 1,
          deliveries: 3,
          deliveryFailures: 1,
          rateLimited: 2,
          bytes: 10,
          deliveriesDone: 2,
          redeliveries: 1,
          deadLetters: 1,
        },
      ]);
      close?.();
    });

    it("groups by hour, day, project, source and event", async () => {
      const { events, close } = await metered();
      const range = { from: T0, to: T0 + 2 * HOUR };
      expect(await events.usage("acme", { ...range, by: ["hour"] })).toEqual([
        { ...zero, ...outcomes, bucket: "2026-12-03T14", events: 3, bytes: 10 },
        {
          ...zero,
          bucket: "2026-12-03T15",
          events: 1,
          verificationFailures: 1,
          deliveryFailures: 1,
          rateLimited: 2,
        },
      ]);
      expect(await events.usage("acme", { ...range, by: ["day", "project"] })).toEqual([
        { ...zero, ...outcomes, bucket: "2026-12-03", project: "p1", events: 3, bytes: 10 },
        {
          ...zero,
          bucket: "2026-12-03",
          project: "p2",
          events: 1,
          verificationFailures: 1,
          deliveryFailures: 1,
          rateLimited: 2,
        },
      ]);
      expect(await events.usage("acme", { ...range, by: ["source", "event"] })).toEqual([
        {
          ...zero,
          source: "s1",
          event: "issues",
          events: 1,
          verificationFailures: 1,
          deliveryFailures: 1,
          rateLimited: 2,
        },
        { ...zero, ...outcomes, source: "s1", event: "push", events: 3, bytes: 10 },
      ]);
      expect(await events.usage("acme", { ...range, by: ["subscriber"] })).toEqual([
        {
          ...zero,
          subscriber: "",
          events: 4,
          verificationFailures: 1,
          deliveryFailures: 1,
          rateLimited: 2,
          bytes: 10,
        },
        { ...zero, ...outcomes, subscriber: "workers" },
      ]);
      close?.();
    });

    it("counts only the hours in range, from the hour `from` falls in", async () => {
      const { events, close } = await metered();
      expect(await events.usage("acme", { from: T0 + 1, to: T0 + HOUR / 2, by: [] })).toEqual([
        { ...zero, ...outcomes, events: 3, bytes: 10 },
      ]);
      expect(
        await events.usage("acme", { from: T0 + 2 * HOUR, to: T0 + 3 * HOUR, by: [] }),
      ).toEqual([]);
      close?.();
    });
  });
}
