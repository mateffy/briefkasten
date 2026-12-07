import { describe, expect, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import { Handlers, type HandlerContext } from "./handlers";

const EVENT: BriefkastenEvent = {
  id: "e1",
  tenant: "default",
  project: "default",
  adapter: "acme",
  source: "shop",
  target: "acme/shop",
  event: "ping",
  at: "2026-12-04T12:00:00Z",
  body: {},
};

function context(
  signal = new AbortController().signal,
): HandlerContext & { readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    log: (line) => lines.push(line),
    signal,
    actions: {},
    delivery: null,
    ack: () => undefined,
    nack: () => undefined,
  };
}

describe("Handlers", () => {
  it("run the matching handlers in order and answer how many ran", async () => {
    const handlers = new Handlers();
    const order: string[] = [];
    handlers.add("shop:ping", {
      handle: () => {
        order.push("first");
      },
    });
    handlers.add("shop:order.*", {
      handle: () => {
        order.push("never");
      },
    });
    handlers.add(["*:ping"], {
      handle: async () => {
        await Promise.resolve();
        order.push("second");
      },
    });
    const ran = await handlers.run(EVENT, {
      context: context(),
      retry: { attempts: 1, backoffMs: 0 },
      sleep: () => Promise.resolve(),
      failed: () => undefined,
    });
    expect(ran).toBe(2);
    expect(order).toEqual(["first", "second"]);
  });

  it("retry a failing handler with doubling backoff, and give up at once when aborted", async () => {
    const handlers = new Handlers();
    let calls = 0;
    handlers.add("shop:ping", {
      handle: () => {
        calls += 1;
        if (calls < 3) {
          throw new Error(`no ${calls}`);
        }
      },
    });
    const waits: number[] = [];
    const given = context();
    const failures: unknown[] = [];
    await handlers.run(EVENT, {
      context: given,
      retry: { attempts: 5, backoffMs: 100 },
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      failed: (error) => failures.push(error),
    });
    expect(calls).toBe(3);
    expect(waits).toEqual([100, 200]);
    expect(failures).toEqual([]);
    expect(given.lines[0]).toBe("shop:ping e1: attempt 1 failed (no 1); again in 100 ms");

    const aborted = new AbortController();
    aborted.abort();
    const stopped = new Handlers();
    stopped.add("**", {
      handle: () => {
        throw new Error("down");
      },
    });
    await stopped.run(EVENT, {
      context: context(aborted.signal),
      retry: { attempts: 5, backoffMs: 100 },
      sleep: () => Promise.reject(new Error("never waits")),
      failed: (error) => failures.push(error),
    });
    expect(failures).toEqual([new Error("down")]);

    // Without a sleep, a retry runs again at once.
    let tries = 0;
    const eager = new Handlers();
    eager.add("**", {
      handle: () => {
        tries += 1;
        throw new Error("again");
      },
    });
    await eager.run(EVENT, {
      context: context(),
      retry: { attempts: 2, backoffMs: 50 },
      failed: () => undefined,
    });
    expect(tries).toBe(2);
  });
});
