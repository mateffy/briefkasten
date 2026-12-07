import { describe, expect, it } from "vitest";
import { tenant } from "../test-kit";
import {
  ALL_RECEIPTS,
  coreOf,
  harness,
  ONE,
  ONE_RECEIPTS,
  openRow,
  subscriber,
} from "../test/dispatch-kit";
import { T0 } from "../test/store-contract";
import { createOutcomes } from "./outcomes";
import { Run } from "./run";

describe("outcomes", () => {
  it("ignores a receipt once the subscriber has no receipts any more", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.stores.delivery.put(openRow());
    h.state.tenant = tenant("acme", { tokens: { workers: subscriber(ONE) } });
    const outcomes = createOutcomes(coreOf(h));
    const sender = { tenant: "acme", subscriber: "workers", instance: "a" };
    expect(
      await outcomes.onReceipt(new Run(T0), sender, {
        delivery: "dl_row",
        outcome: "done",
        durationMs: 1,
      }),
    ).toBe(false);
  });

  it("leaves the rows of a subscriber that is gone to the next reconcile: no timer, no tick", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.stores.delivery.put(openRow({ subscriber: "gone", leaseUntil: T0 - 1 }));
    const outcomes = createOutcomes(coreOf(h));
    const run = new Run(T0);
    await outcomes.arm(run);
    await outcomes.tickNow(run);
    expect(run.effects).toEqual([]);
    expect(await h.stores.delivery.list({ subscriber: "gone" })).toHaveLength(1);
  });

  it("abandons a departed all instance's retry, times out a lease nobody holds, and waits for what is not due", async () => {
    const h = harness(ALL_RECEIPTS);
    await h.add();
    await h.stores.delivery.put(
      openRow({ id: "dl_gone", state: "retry", goneSince: T0 - 60_000, notBefore: T0 + 5_000 }),
    );
    const outcomes = createOutcomes(coreOf(h));
    const run = new Run(T0);
    await outcomes.tickNow(run);
    expect(run.effects).toEqual([
      expect.objectContaining({
        kind: "record",
        delivery: expect.objectContaining({ status: "abandoned" }),
      }),
    ]);

    const one = harness(ONE_RECEIPTS);
    await one.add();
    await one.stores.delivery.put(openRow({ id: "dl_late", leaseUntil: T0 - 1 }));
    await one.stores.delivery.put(
      openRow({
        id: "dl_wait",
        eventId: "e002",
        state: "retry",
        leaseUntil: null,
        notBefore: T0 + 9_000,
      }),
    );
    await one.stores.delivery.put(openRow({ id: "dl_away", eventId: "e003", goneSince: T0 }));
    const parts = createOutcomes(coreOf(one));
    const later = new Run(T0);
    await parts.tickNow(later);
    expect(later.effects.some((each) => each.kind === "send")).toBe(false);
    expect((await one.open(["retry"])).map((row) => row.id).toSorted()).toEqual([
      "dl_late",
      "dl_wait",
    ]);
    const armed = new Run(T0);
    await parts.arm(armed);
    expect(armed.effects).toEqual([{ kind: "wakeAt", at: T0 + 1_000 }]);
  });

  it("settles an earlier attempt that nobody holds now, and treats a missing lease or wait as due", async () => {
    const h = harness(ONE_RECEIPTS);
    await h.add();
    await h.stores.delivery.put(openRow({ id: "dl_2", instance: "b", past: ["dl_1"], attempt: 2 }));
    const outcomes = createOutcomes(coreOf(h));
    const run = new Run(T0);
    const sender = { tenant: "acme", subscriber: "workers", instance: "a" };
    expect(
      await outcomes.onReceipt(run, sender, { delivery: "dl_1", outcome: "done", durationMs: 2 }),
    ).toBe(true);
    expect(run.effects.some((each) => each.kind === "send")).toBe(false);

    await h.stores.delivery.put(openRow({ id: "dl_open", leaseUntil: null }));
    await h.stores.delivery.put(
      openRow({ id: "dl_due", eventId: "e002", state: "retry", leaseUntil: null, notBefore: null }),
    );
    await h.stores.delivery.put(
      openRow({
        id: "dl_lost",
        eventId: "e003",
        state: "retry",
        notBefore: T0 + 1,
        goneSince: T0 - 60_000,
      }),
    );
    const armed = new Run(T0);
    await outcomes.arm(armed);
    expect(armed.effects).toEqual([]);
    const ticked = new Run(T0);
    await outcomes.tickNow(ticked);
    expect(ticked.pumps.size).toBe(1);
    expect((await h.open(["retry"])).map((row) => row.id).toSorted()).toEqual([
      "dl_due",
      "dl_lost",
      "dl_open",
    ]);
  });
});
