import { describe, expect, it } from "vitest";
import { tenant } from "../test-kit";
import {
  ALL_RECEIPTS,
  coreOf,
  harness,
  liveOf,
  ONE,
  ONE_RECEIPTS,
  openRow,
  subscriber,
} from "../test/dispatch-kit";
import { groupKey, Run, SENT_MEMORY } from "./run";
import { createSending } from "./sending";
import { T0 } from "../test/store-contract";

describe("sending", () => {
  it("remembers only the newest event ids a connection was sent", async () => {
    const h = harness({ mode: "all", receipts: null });
    const sending = createSending(coreOf(h));
    const connection = liveOf("c1", "a");
    for (let index = 0; index < SENT_MEMORY; index += 1) {
      connection.sent.add(`old${index}`);
    }
    const event = await h.add();
    await sending.sendTo(new Run(T0), { mode: "all", receipts: null }, connection, event);
    expect(connection.sent.size).toBe(SENT_MEMORY);
    expect(connection.sent.has("old0")).toBe(false);
    expect(connection.sent.has(event.id)).toBe(true);
  });

  it("pumps nothing for a group without instances, or a tenant that is not active", async () => {
    const h = harness(ONE);
    await h.add();
    const run = new Run(T0);
    run.pumps.add(groupKey("acme", "workers"));
    expect(await createSending(coreOf(h)).finish(run)).toEqual([]);
    h.state.tenant = tenant("acme", { status: "suspended", tokens: { workers: subscriber(ONE) } });
    const core = coreOf(h);
    core.connections.add(liveOf("c1", "a"));
    expect(await createSending(core).finish(run)).toEqual([]);
  });

  it("drops a due retry in mode all whose event was pruned", async () => {
    const h = harness(ALL_RECEIPTS);
    const core = coreOf(h);
    core.connections.add(liveOf("c1", "a"));
    await h.stores.delivery.put(openRow({ state: "retry", eventId: "gone", notBefore: T0 }));
    const run = new Run(T0);
    run.pumps.add(groupKey("acme", "workers"));
    expect(await createSending(core).finish(run)).toEqual([]);
    expect(await h.open()).toEqual([]);
  });

  it("pages through a long log", async () => {
    const long = harness(ONE);
    await long.connect("c1", "a");
    let last = await long.add();
    for (let index = 1; index < 201; index += 1) {
      last = await long.add();
    }
    await long.apply((await long.dispatcher.offer(last)).effects);
    expect(long.ids("c1")).toHaveLength(201);
  });

  it("leaves a retry in mode all that has no instance or no time yet, and pumps nothing for all without receipts", async () => {
    const h = harness(ALL_RECEIPTS);
    const core = coreOf(h);
    core.connections.add(liveOf("c1", "a"));
    await h.add();
    await h.stores.delivery.put(
      openRow({ id: "dl_x", state: "retry", instance: null, notBefore: null }),
    );
    await h.stores.delivery.put(openRow({ id: "dl_y", state: "retry", notBefore: null }));
    const run = new Run(T0);
    run.pumps.add(groupKey("acme", "workers"));
    const effects = await createSending(core).finish(run);
    expect(effects.filter((each) => each.kind === "send")).toHaveLength(1);

    const plain = harness({ mode: "all", receipts: null });
    const bare = coreOf(plain);
    bare.connections.add(liveOf("c1", "a"));
    const quiet = new Run(T0);
    quiet.pumps.add(groupKey("acme", "workers"));
    expect(await createSending(bare).finish(quiet)).toEqual([]);
  });

  it("sends a retry in mode one that has no wait set at once", async () => {
    const h = harness(ONE_RECEIPTS);
    const core = coreOf(h);
    core.connections.add(liveOf("c1", "a"));
    await h.add();
    await h.stores.delivery.put(openRow({ state: "retry", instance: null, notBefore: null }));
    const run = new Run(T0);
    run.pumps.add(groupKey("acme", "workers"));
    const effects = await createSending(core).finish(run);
    expect(effects.filter((each) => each.kind === "send")).toHaveLength(1);
  });
});
