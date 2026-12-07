import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher";
import type { BriefkastenEvent } from "./events";
import type { ListenerContext } from "./listeners";

function event(overrides: Partial<BriefkastenEvent> = {}): BriefkastenEvent {
  return {
    id: "e1",
    tenant: "default",
    project: "app",
    adapter: "github",
    source: "gh",
    target: "octo/app:refs/heads/main",
    event: "push",
    at: "2024-01-01T00:00:00.000Z",
    body: {},
    ...overrides,
  };
}

function fakeContext(name: string, received: BriefkastenEvent): ListenerContext {
  return {
    event: received,
    run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", ok: true }),
    adapters: {},
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    signal: new AbortController().signal,
    listener: { name },
  };
}

function makeDispatcher(): {
  readonly dispatcher: Dispatcher;
  readonly names: string[];
} {
  const names: string[] = [];
  const dispatcher = new Dispatcher((name, received) => {
    names.push(`${name}:${received.id}`);
    return fakeContext(name, received);
  });
  return { dispatcher, names };
}

describe("Dispatcher", () => {
  it("dispatches to handlers matching the address glob", async () => {
    const { dispatcher } = makeDispatcher();
    const seen: string[] = [];
    dispatcher.add(["*:github:**"], undefined, "all", (context) => {
      seen.push(`all:${context.event.id}`);
    });
    dispatcher.add(["*:generic:**"], undefined, "other", () => {
      seen.push("other");
    });
    const results = await dispatcher.dispatch(event());
    expect(seen).toEqual(["all:e1"]);
    expect(results).toHaveLength(1);
  });

  it("matches the event at the end of the address", async () => {
    const { dispatcher } = makeDispatcher();
    const seen: string[] = [];
    dispatcher.add(["app:github:gh:**:push"], undefined, "pushes", () => {
      seen.push("push");
    });
    await dispatcher.dispatch(event());
    await dispatcher.dispatch(event({ event: "issues" }));
    expect(seen).toEqual(["push"]);
  });

  it("reads a short pattern as source:event, as the stream's filter and listeners do", async () => {
    const { dispatcher } = makeDispatcher();
    const seen: string[] = [];
    dispatcher.add(["gh:push"], undefined, "gh pushes", (context) => {
      seen.push(`gh:push ${context.event.id}`);
    });
    dispatcher.add(["app:**"], undefined, "source app", (context) => {
      seen.push(`app:** ${context.event.id}`);
    });
    await dispatcher.dispatch(event({ id: "push" }));
    await dispatcher.dispatch(event({ id: "issue", event: "issues" }));
    // `app:**` names the source `app`, not the project `app` the events belong to.
    await dispatcher.dispatch(event({ id: "from-app", source: "app" }));
    expect(seen).toEqual(["gh:push push", "app:** from-app"]);
  });

  it("filters by event name when one is given", async () => {
    const { dispatcher } = makeDispatcher();
    const seen: string[] = [];
    dispatcher.add(["*:github:**"], "push", "push-only", () => {
      seen.push("push");
    });
    dispatcher.add(["*:github:**"], "pull_request", "pr-only", () => {
      seen.push("pull");
    });
    await dispatcher.dispatch(event({ event: "push" }));
    await dispatcher.dispatch(event({ event: "pull_request" }));
    expect(seen).toEqual(["push", "pull"]);
  });

  it("exposes the registered patterns for subscription scoping", () => {
    const { dispatcher } = makeDispatcher();
    dispatcher.add(["*:github:**", "*:generic:**"], undefined, "a", () => undefined);
    dispatcher.add(["*:github:**"], undefined, "b", () => undefined);
    expect(dispatcher.patterns().toSorted()).toEqual(["*:generic:**", "*:github:**"]);
    expect(makeDispatcher().dispatcher.patterns()).toHaveLength(0);
  });

  it("builds a context per handler with the handler name", async () => {
    const { dispatcher, names } = makeDispatcher();
    dispatcher.add(["**"], undefined, "on(**)", () => undefined);
    await dispatcher.dispatch(event());
    expect(names).toEqual(["on(**):e1"]);
  });

  it("awaits async handlers and propagates rejections", async () => {
    const { dispatcher } = makeDispatcher();
    dispatcher.add(["**"], undefined, "boom", () => Promise.reject(new Error("boom")));
    await expect(dispatcher.dispatch(event())).rejects.toThrowError("boom");
  });

  it("returns an empty result when nothing matches", async () => {
    const { dispatcher } = makeDispatcher();
    dispatcher.add(["other:**"], undefined, "x", () => undefined);
    await expect(dispatcher.dispatch(event())).resolves.toEqual([]);
  });

  it("hands its handlers the signal it is given, and one that never aborts without", async () => {
    const signals: AbortSignal[] = [];
    const dispatcher = new Dispatcher((name, received, signal) => {
      signals.push(signal);
      return fakeContext(name, received);
    });
    dispatcher.add(["*:github:**"], undefined, "all", () => undefined);
    const controller = new AbortController();
    controller.abort();
    await dispatcher.dispatch(event(), controller.signal);
    await dispatcher.dispatch(event());
    expect(signals.map((each) => each.aborted)).toEqual([true, false]);
  });
});
