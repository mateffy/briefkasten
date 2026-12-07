import { describe, expect, it } from "vitest";
import { applyEffects, type EffectSink } from "./effects";

describe("applyEffects", () => {
  it("carries every effect out, in order", async () => {
    const done: string[] = [];
    const sink: EffectSink = {
      send: (connection) => done.push(`send ${connection}`),
      wakeAt: (at) => done.push(`wake ${at}`),
      record: (_tenant, eventId) => {
        done.push(`record ${eventId}`);
        return Promise.resolve();
      },
      update: (_tenant, _eventId, deliveryId) => {
        done.push(`update ${deliveryId}`);
        return Promise.resolve();
      },
      meter: () => {
        done.push("meter");
        return Promise.resolve();
      },
    };
    const delivery = {
      id: "dl_1",
      subscriber: "s",
      instance: "a",
      attempt: 1,
      at: "",
      status: "pending",
      latencyMs: null,
      durationMs: null,
      error: null,
      redelivery: false,
    } as const;
    await applyEffects(
      [
        { kind: "send", connection: "c1", item: { kind: "gap", since: "e1" } },
        { kind: "record", tenant: "t", eventId: "e1", delivery },
        {
          kind: "update",
          tenant: "t",
          eventId: "e1",
          deliveryId: "dl_1",
          patch: { status: "done" },
        },
        {
          kind: "meter",
          entry: {
            tenant: "t",
            at: 0,
            project: "",
            source: "",
            event: "",
            subscriber: "s",
            counts: {},
          },
        },
        { kind: "wakeAt", at: 5 },
      ],
      sink,
    );
    expect(done).toEqual(["send c1", "record e1", "update dl_1", "meter", "wake 5"]);
  });
});
