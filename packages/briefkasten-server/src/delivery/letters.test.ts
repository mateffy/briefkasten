import { describe, expect, it } from "vitest";
import { tenant } from "../test-kit";
import { ALL_RECEIPTS, coreOf, harness, openRow, STICKY, subscriber } from "../test/dispatch-kit";
import { createLetters } from "./letters";
import { createOutcomes } from "./outcomes";
import { createSending } from "./sending";

describe("letters and reconciling", () => {
  it("drops the parked events of a subscriber that turns from one to all", async () => {
    const h = harness(STICKY);
    await h.stores.delivery.put(openRow({ state: "parked", instance: null, attempt: 0 }));
    const core = coreOf(h);
    const letters = createLetters(core, createSending(core), createOutcomes(core));
    const before = tenant("acme", { tokens: { workers: subscriber(STICKY) } });
    const after = tenant("acme", {
      tokens: { workers: subscriber({ mode: "all", receipts: STICKY.receipts }) },
    });
    expect(await letters.reconcile(before, after)).toEqual([]);
    expect(await h.open()).toEqual([]);
  });

  it("replays an all letter of a departed instance whose event is gone, and reconciles a tenant that comes or goes", async () => {
    const h = harness(ALL_RECEIPTS);
    await h.stores.delivery.put(openRow({ state: "dead", eventId: "gone" }));
    const core = coreOf(h);
    const letters = createLetters(core, createSending(core), createOutcomes(core));
    expect((await letters.replay("acme", "workers", "all")).count).toBe(1);
    expect(await h.open()).toEqual([]);
    const acme = tenant("acme", { tokens: { workers: subscriber(ALL_RECEIPTS) } });
    expect(await letters.reconcile(undefined, acme)).toEqual([]);
    expect(await letters.reconcile(acme, undefined)).toEqual([]);
  });
});
