import { describe, expect, it } from "vitest";
import { tenant } from "../test-kit";
import { coreOf, harness, liveOf, ONE, only, openRow, subscriber } from "../test/dispatch-kit";
import { storedEvent, T0 } from "../test/store-contract";
import { Connections, groupKey, Run, subscriberWants } from "./run";

describe("the dispatcher's parts", () => {
  it("keys a group by tenant and subscriber", () => {
    expect(groupKey("acme", "workers")).toBe("acme\u0000workers");
  });

  it("sends a subscriber only events its token is for", () => {
    const acme = tenant("acme", { tokens: { workers: subscriber(ONE) } });
    expect(subscriberWants(acme, "workers", storedEvent())).toBe(true);
    expect(subscriberWants(acme, "nobody", storedEvent())).toBe(false);
  });

  it("knows each instance by its newest connection, and counts its connections", () => {
    const connections = new Connections();
    connections.add(liveOf("c1", "a"));
    connections.add({ ...liveOf("c2", "a"), connectedAt: T0 + 5, lastReceiptAt: T0 + 9 });
    connections.add(liveOf("c3", "b"));
    expect(connections.holderOf(openRow())?.connection).toBe("c2");
    expect(connections.holderOf(openRow({ instance: null }))).toBeUndefined();
    expect(connections.statuses("acme", "workers")).toEqual([
      { instance: "a", connections: 2, connectedAt: T0, lastReceiptAt: T0 + 9 },
      { instance: "b", connections: 1, connectedAt: T0, lastReceiptAt: null },
    ]);
    expect(connections.remove("c3")?.instance).toBe("b");
    expect(connections.remove("c3")).toBeUndefined();
    expect(connections.get("c1")?.instance).toBe("a");
  });

  it("meters an event that is gone with empty labels, and notes an attempt as at least the first", () => {
    const run = new Run(T0);
    run.meter("acme", "workers", undefined, { deadLetters: 1 });
    run.note(openRow({ attempt: 0 }), "dropped");
    expect(run.effects).toEqual([
      {
        kind: "meter",
        entry: {
          tenant: "acme",
          at: T0,
          project: "",
          source: "",
          event: "",
          subscriber: "workers",
          counts: { deadLetters: 1 },
        },
      },
      expect.objectContaining({
        kind: "record",
        delivery: expect.objectContaining({ attempt: 1, status: "dropped", redelivery: false }),
      }),
    ]);
  });

  it("are tested over a kit whose helpers say what they hand out", () => {
    expect(() => only([])).toThrow("no row");
    const h = harness(ONE);
    expect([h.ids("none"), h.deliveryOf("none")]).toEqual([[], ""]);
    const core = coreOf(h);
    expect([core.newId(), core.newId()]).toEqual(["dl_1", "dl_2"]);
    expect(core.runtime.random(2)).toEqual(new Uint8Array(2));
    expect(core.tenant("other")).toBeUndefined();
  });
});
