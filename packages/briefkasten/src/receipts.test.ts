import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import type { ClientMessage, Hello } from "./protocol";
import {
  AlreadyRunning,
  CONCURRENCY,
  FLUSH_COUNT,
  FLUSH_MS,
  Outbox,
  ReceiptFailure,
  Tracker,
  concurrencyOf,
  eachAtOnce,
  errorOf,
  exitFailure,
  settleBy,
  systemClock,
  type Clock,
} from "./receipts";

/** A clock whose timers run when the test moves it. */
function fakeClock(): Clock & { advance(ms: number): Promise<void>; timers(): number } {
  let now = 0;
  let timers: { at: number; run: () => void; live: boolean }[] = [];
  return {
    now: () => now,
    set: (run, ms) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    advance: async (ms) => {
      const until = now + ms;
      for (;;) {
        const next = timers
          .filter((timer) => timer.live && timer.at <= until)
          .toSorted((a, b) => a.at - b.at)[0];
        if (next === undefined) {
          break;
        }
        now = next.at;
        next.live = false;
        next.run();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      now = until;
      timers = timers.filter((timer) => timer.live);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    timers: () => timers.filter((timer) => timer.live).length,
  };
}

/** A send held until the test opens it: a slow connection. */
function gate(): { wait(): Promise<void>; open(): void } {
  const waiting: (() => void)[] = [];
  return {
    wait: () => new Promise<void>((resolve) => waiting.push(resolve)),
    open: () => {
      for (const each of waiting) {
        each();
      }
    },
  };
}

const HELLO: Hello = {
  instance: "a",
  subscriber: "workers",
  mode: "one",
  receipts: { timeoutMs: 30_000, errors: true, retryMs: 5000 },
  prefetch: 10,
};
const event = { id: "e1" };
const delivery = { id: "dl_1", attempt: 1, leaseMs: 30_000 };

describe("the outbox", () => {
  it("sends receipts a second later in one message, or at 50 at once", async () => {
    const clock = fakeClock();
    const outbox = new Outbox(clock);
    const sent: ClientMessage[] = [];
    await outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    await outbox.receipt({ delivery: "dl_1", outcome: "done", durationMs: 1 });
    await outbox.receipt({ delivery: "dl_2", outcome: "done", durationMs: 1 });
    expect(sent).toEqual([]);
    expect(outbox.pending()).toBe(2);
    await clock.advance(FLUSH_MS);
    expect(sent).toEqual([
      {
        type: "receipts",
        receipts: [
          { delivery: "dl_1", outcome: "done", durationMs: 1 },
          { delivery: "dl_2", outcome: "done", durationMs: 1 },
        ],
      },
    ]);
    for (let index = 0; index < FLUSH_COUNT; index += 1) {
      await outbox.receipt({ delivery: `dl_${index}`, outcome: "done", durationMs: 1 });
    }
    expect(sent.length).toBe(2);
    expect(outbox.sent).toBe(2);
  });

  it("keeps what it owes while no connection is open, at most 1000, and sends extends", async () => {
    const clock = fakeClock();
    const outbox = new Outbox(clock);
    for (let index = 0; index < 1001; index += 1) {
      await outbox.receipt({ delivery: `dl_${index}`, outcome: "done", durationMs: 1 }, true);
    }
    await outbox.extend({ delivery: "dl_x" });
    await outbox.extend({ delivery: "dl_x", leaseMs: 5 });
    await clock.advance(FLUSH_MS);
    expect(outbox.pending()).toBe(1000);
    const sent: ClientMessage[] = [];
    await outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    expect(sent.map((message) => message.type)).toEqual([
      ...Array.from({ length: 10 }, () => "receipts"),
      "extend",
    ]);
    expect(sent.at(-1)).toEqual({ type: "extend", deliveries: [{ delivery: "dl_x", leaseMs: 5 }] });
  });

  it("keeps a batch whose send failed for the next connection", async () => {
    const told: unknown[] = [];
    const outbox = new Outbox(fakeClock(), (error) => told.push(error));
    await outbox.attach(() => Promise.reject(new Error("closed")));
    await outbox.receipt({ delivery: "dl_1", outcome: "done", durationMs: 1 }, true);
    expect(outbox.pending()).toBe(1);
    expect(told).toEqual([new Error("closed")]);
    await outbox.extend({ delivery: "dl_1" });
    await outbox.attach((message) =>
      message.type === "extend" ? Promise.reject(new Error("closed")) : Promise.resolve(),
    );
    expect(outbox.pending()).toBe(0);
    outbox.detach();
    await outbox.flush();
    const untold = new Outbox(fakeClock());
    await untold.attach(() => Promise.reject(new Error("closed")));
    await untold.receipt({ delivery: "dl_2", outcome: "done", durationMs: 1 }, true);
    expect(untold.pending()).toBe(1);
  });

  it("sends what was owed when a flush started; what comes meanwhile waits for its own flush", async () => {
    const clock = fakeClock();
    const outbox = new Outbox(clock);
    const sent: ClientMessage[] = [];
    const answer = gate();
    await outbox.attach((message) => {
      sent.push(message);
      return message.type === "receipts" && sent.length === 1 ? answer.wait() : Promise.resolve();
    });
    const first = outbox.receipt({ delivery: "dl_1", outcome: "done", durationMs: 1 }, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // While the first send is on its way (a slow POST), a receipt comes.
    await outbox.receipt({ delivery: "dl_2", outcome: "done", durationMs: 1 });
    answer.open();
    await first;
    expect(sent).toHaveLength(1);
    expect(outbox.pending()).toBe(1);
    await clock.advance(FLUSH_MS);
    expect(
      sent.map((each) => (each.type === "receipts" ? each.receipts[0]?.delivery : "")),
    ).toEqual(["dl_1", "dl_2"]);
    expect(outbox.pending()).toBe(0);
  });

  it("removes what it sent by identity, though the cap dropped the oldest meanwhile", async () => {
    const outbox = new Outbox(fakeClock());
    const answer = gate();
    const sent: string[] = [];
    await outbox.attach((message) => {
      sent.push(
        ...(message.type === "receipts" ? message.receipts.map((each) => each.delivery) : []),
      );
      return sent.length === 1 ? answer.wait() : Promise.resolve();
    });
    const first = outbox.receipt({ delivery: "dl_0", outcome: "done", durationMs: 1 }, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let index = 1; index <= 1000; index += 1) {
      void outbox.receipt({ delivery: `dl_${index}`, outcome: "done", durationMs: 1 });
    }
    answer.open();
    await first;
    await outbox.flush();
    // dl_0 was sent while the cap dropped it from the queue: every other one went too, once.
    expect(outbox.pending()).toBe(0);
    expect(sent).toHaveLength(1001);
    expect(new Set(sent).size).toBe(1001);
  });

  it("runs on the system clock", async () => {
    const outbox = new Outbox();
    let sent = 0;
    await outbox.attach(() => {
      sent += 1;
      return Promise.resolve();
    });
    await outbox.receipt({ delivery: "dl_1", outcome: "done", durationMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, FLUSH_MS + 50));
    expect(sent).toBe(1);
    systemClock.set(() => undefined, 1)();
    expect(systemClock.now()).toBeGreaterThan(0);
  });
});

describe("the tracker", () => {
  it("hands an event without a delivery on as it is", () => {
    const tracker = new Tracker();
    const delivered = tracker.track(event, undefined, new AbortController().signal);
    delivered?.ack();
    delivered?.nack();
    expect(delivered?.delivery).toBeNull();
    expect(delivered?.settled()).toBe(false);
  });

  it("adds no listener to the closing signal for an event without a delivery", () => {
    const tracker = new Tracker();
    const closing = new AbortController();
    for (let index = 0; index < 10_000; index += 1) {
      expect(tracker.track({ id: `e${index}` }, undefined, closing.signal)?.signal).toBe(
        closing.signal,
      );
    }
    expect(getEventListeners(closing.signal, "abort")).toHaveLength(0);
    const held = tracker.track(
      { id: "d" },
      { id: "dl_d", attempt: 1, leaseMs: 1000 },
      closing.signal,
    );
    expect(getEventListeners(closing.signal, "abort")).toHaveLength(1);
    held?.ack();
    expect(getEventListeners(closing.signal, "abort")).toHaveLength(0);
    tracker.close();
  });

  it("acks with the duration, and answers a redelivery of a done event at once", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock });
    tracker.greet(HELLO);
    const delivered = tracker.track(event, delivery, new AbortController().signal);
    await clock.advance(120);
    delivered?.ack();
    delivered?.nack();
    expect(delivered?.settled()).toBe(true);
    expect(
      tracker.track(event, { ...delivery, id: "dl_2" }, new AbortController().signal),
    ).toBeUndefined();
    const sent: ClientMessage[] = [];
    await tracker.outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    expect(sent).toEqual([
      {
        type: "receipts",
        receipts: [
          { delivery: "dl_1", outcome: "done", durationMs: 120 },
          { delivery: "dl_2", outcome: "done", durationMs: 0 },
        ],
      },
    ]);
    await clock.advance(11 * 60 * 1000);
    expect(
      tracker.track(event, { ...delivery, id: "dl_3" }, new AbortController().signal),
    ).toBeDefined();
  });

  it("beats only past half the timeout, then every half timeout, and stops when settled", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock });
    tracker.greet(HELLO);
    const sent: ClientMessage[] = [];
    await tracker.outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    const delivered = tracker.track(event, delivery, new AbortController().signal);
    await clock.advance(14_000);
    expect(sent).toEqual([]);
    await clock.advance(1000);
    expect(sent).toEqual([{ type: "extend", deliveries: [{ delivery: "dl_1" }] }]);
    await clock.advance(15_000);
    expect(sent.length).toBe(2);
    expect(tracker.holding()).toBe(1);
    delivered?.ack();
    expect(tracker.holding()).toBe(0);
    await clock.advance(60_000);
    expect(sent.length).toBe(3);
  });

  it("fails a failure at once when the gateway retries soon, with the error redacted", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock, redactError: () => ({ message: "scrubbed" }) });
    tracker.greet({ ...HELLO, receipts: { timeoutMs: 30_000, errors: true, retryMs: 0 } });
    const sent: ClientMessage[] = [];
    await tracker.outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    tracker.track(event, delivery, new AbortController().signal)?.nack({ error: new Error("pii") });
    await clock.advance(0);
    expect(sent).toEqual([
      {
        type: "receipts",
        receipts: [
          { delivery: "dl_1", outcome: "failed", durationMs: 0, error: { message: "scrubbed" } },
        ],
      },
    ]);
    tracker
      .track({ id: "e2" }, { ...delivery, id: "dl_2" }, new AbortController().signal)
      ?.nack({ retryIn: 60 });
    await clock.advance(0);
    expect(sent.length).toBe(1);
    await clock.advance(FLUSH_MS);
    expect(sent[1]).toEqual({
      type: "receipts",
      receipts: [{ delivery: "dl_2", outcome: "failed", durationMs: 0, retryIn: 60 }],
    });
  });

  it("drops the error when the subscriber keeps none, and fails without a hello", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock });
    tracker.greet({ ...HELLO, receipts: { timeoutMs: 30_000, errors: false, retryMs: 5000 } });
    tracker.track(event, delivery, new AbortController().signal)?.nack({ error: "plain" });
    const bare = new Tracker({ clock });
    bare.track(event, delivery, new AbortController().signal)?.nack({ error: "plain" });
    const sent: ClientMessage[] = [];
    await tracker.outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    await bare.outbox.attach((message) => {
      sent.push(message);
      return Promise.resolve();
    });
    expect(sent).toEqual([
      { type: "receipts", receipts: [{ delivery: "dl_1", outcome: "failed", durationMs: 0 }] },
      {
        type: "receipts",
        receipts: [
          { delivery: "dl_1", outcome: "failed", durationMs: 0, error: { message: "plain" } },
        ],
      },
    ]);
  });

  it("aborts a revoked delivery's signal, a handler past its time, and everything on close", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock, maxRunMs: 1000 });
    const closing = new AbortController();
    const first = tracker.track(event, delivery, closing.signal);
    tracker.revoke("dl_1");
    tracker.revoke("dl_unknown");
    expect(first?.signal.aborted).toBe(true);
    const second = tracker.track({ id: "e2" }, { ...delivery, id: "dl_2" }, closing.signal);
    await clock.advance(1000);
    expect(second?.settled()).toBe(true);
    expect(second?.signal.aborted).toBe(true);
    const third = tracker.track({ id: "e3" }, { ...delivery, id: "dl_3" }, closing.signal);
    closing.abort();
    expect(third?.signal.aborted).toBe(true);
    tracker.close();
    expect(clock.timers()).toBe(0);
  });

  it("is drained once every delivery it holds settled, or once the time to wait ran out", async () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock });
    const closing = new AbortController().signal;
    await tracker.drained(1000);
    const first = tracker.track(event, delivery, closing);
    const second = tracker.track({ id: "e2" }, { ...delivery, id: "dl_2" }, closing);
    let drained = false;
    const waiting = (async (): Promise<void> => {
      await tracker.drained(1000);
      drained = true;
    })();
    first?.ack();
    await Promise.resolve();
    expect(drained).toBe(false);
    second?.ack();
    await waiting;
    expect(drained).toBe(true);
    // Nothing left to wait for: the drain's timer is cancelled; the outbox's flush is what is left.
    expect(clock.timers()).toBe(1);

    const stuck = tracker.track({ id: "e3" }, { ...delivery, id: "dl_3" }, closing);
    let gaveUp = false;
    const limited = (async (): Promise<void> => {
      await tracker.drained(500);
      gaveUp = true;
    })();
    await clock.advance(499);
    expect(gaveUp).toBe(false);
    await clock.advance(1);
    await limited;
    expect(gaveUp).toBe(true);
    expect(stuck?.settled()).toBe(false);
  });

  it("remembers at most 10,000 done events", () => {
    const clock = fakeClock();
    const tracker = new Tracker({ clock });
    for (let index = 0; index <= 10_000; index += 1) {
      tracker
        .track(
          { id: `e${index}` },
          { ...delivery, id: `dl_${index}` },
          new AbortController().signal,
        )
        ?.ack();
    }
    expect(tracker.track({ id: "e0" }, delivery, new AbortController().signal)).toBeDefined();
  });
});

describe("failures", () => {
  it("describe an error, a value, and a command's exit", () => {
    expect(errorOf(new TypeError("bad"))).toMatchObject({ message: "bad", type: "TypeError" });
    const bare = new Error("x");
    Reflect.deleteProperty(bare, "stack");
    expect(errorOf(bare)).toEqual({ message: "x", type: "Error" });
    expect(errorOf(42)).toEqual({ message: "42" });
    const exit = exitFailure("`job`", 3, `${"y".repeat(3000)}oops\n`);
    expect(exit.message).toContain("failed (exit 3)");
    expect(errorOf(exit).message).toBe("exit 3");
    expect(errorOf(exit).type).toBe("exit");
    expect(new TextEncoder().encode(errorOf(exit).stack ?? "").length).toBeLessThanOrEqual(1536);
    expect(errorOf(exitFailure("`job`", 1, ""))).toEqual({ message: "exit 1", type: "exit" });
    expect(new ReceiptFailure("m", { message: "r" }).name).toBe("ReceiptFailure");
  });

  it("settle a delivery by how its work ended", () => {
    const calls: unknown[] = [];
    const fake = (settled = false) => ({
      event: {},
      delivery: null,
      signal: new AbortController().signal,
      ack: () => calls.push("ack"),
      nack: (options?: unknown) => calls.push(options),
      settled: () => settled,
    });
    settleBy(fake(true), undefined);
    settleBy(fake(), undefined);
    settleBy(fake(), new AlreadyRunning("k", 2500));
    settleBy(fake(), new AlreadyRunning("k", 0));
    const error = new Error("x");
    settleBy(fake(), error);
    expect(calls).toEqual(["ack", { retryIn: 3 }, { retryIn: 1 }, { error }]);
  });
});

/**
 * The numbers below `count`.
 *
 * @yields Each number, one at a time.
 */
async function* items(count: number): AsyncGenerator<number> {
  for (let index = 0; index < count; index += 1) {
    yield index;
  }
}

describe("running deliveries at once", () => {
  it("runs one at a time without receipts, and the concurrency, prefetch or 10 with", () => {
    expect(concurrencyOf({ receipts: false, concurrency: 4 })).toBe(1);
    expect(concurrencyOf({ receipts: true, concurrency: 4, prefetch: 2 })).toBe(4);
    expect(concurrencyOf({ receipts: true, prefetch: 2 })).toBe(2);
    expect(concurrencyOf({ receipts: true })).toBe(CONCURRENCY);
  });

  it("keeps at most the limit running, stops when asked, and waits for what runs", async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    const handle = async (item: number): Promise<void> => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running -= 1;
      done.push(item);
    };
    expect(await eachAtOnce(items(5), 2, handle)).toBe(false);
    expect(most).toBe(2);
    expect(done.toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    done.length = 0;
    let drained = false;
    const drain = (): Promise<void> => {
      drained = true;
      return Promise.resolve();
    };
    expect(await eachAtOnce(items(5), 2, handle, { stop: () => true, drain })).toBe(true);
    expect([done, drained]).toEqual([[0], true]);
    expect(await eachAtOnce(items(1), 2, handle, { stop: () => true })).toBe(true);
  });

  it("ends with the error of a run that fails, once the others settled", async () => {
    const settled: number[] = [];
    await expect(
      eachAtOnce(items(3), 1, (item) => {
        settled.push(item);
        return item === 1 ? Promise.reject(new Error("broke")) : Promise.resolve();
      }),
    ).rejects.toThrow("broke");
    expect(settled).toEqual([0, 1]);
  });
});
