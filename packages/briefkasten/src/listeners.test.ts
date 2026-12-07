import { describe, expect, it, vi } from "vitest";
import type { BriefkastenEvent } from "./events";
import {
  commandLabel,
  createListenerRunner,
  describeListener,
  listenerRunnerFor,
  matchesListener,
  resolveListeners,
  type ListenerLogLevel,
  type ResolvedListener,
} from "./listeners";

function event(overrides: Partial<BriefkastenEvent> = {}): BriefkastenEvent {
  return {
    id: "e1",
    tenant: "default",
    project: "app",
    adapter: "github",
    source: "gh",
    event: "push",
    target: "octo/app:refs/heads/main",
    at: "2024-01-01T00:00:00.000Z",
    body: { ref: "refs/heads/main" },
    ...overrides,
  };
}

/** noUncheckedIndexedAccess-safe accessor for assertions. */
function nth(listeners: readonly ResolvedListener[], index: number): ResolvedListener {
  const listener = listeners[index];
  if (listener === undefined) {
    throw new Error(`no listener at index ${index}`);
  }
  return listener;
}

function parseListeners(...definitions: readonly unknown[]): ResolvedListener[] {
  return resolveListeners(definitions);
}

describe("resolveListeners", () => {
  it("normalizes defaults and accepts string or array globs", () => {
    const listeners = parseListeners(
      { name: "a", on: "*:github:**", exec: ["echo", "hi"] },
      { name: "b", on: ["*:github:**", "*:generic:**"], run: () => undefined, enabled: false },
    );
    const single = nth(listeners, 0);
    const multiple = nth(listeners, 1);
    expect(single.patterns).toEqual(["*:github:**"]);
    expect(single.concurrency).toBe("queue");
    expect(single.enabled).toBe(true);
    expect(single.timeoutMs).toBeUndefined();
    expect(single.eventName).toBeUndefined();
    expect(single.env).toEqual({});
    expect(single.exec).toEqual(["echo", "hi"]);
    expect(multiple.patterns).toEqual(["*:github:**", "*:generic:**"]);
    expect(multiple.enabled).toBe(false);
    expect(multiple.filters).toHaveLength(2);
  });

  it("carries env, cwd, timeout and concurrency through", () => {
    const listener = nth(
      parseListeners({
        name: "full",
        on: "*:github:**",
        run: () => undefined,
        env: { A: "1" },
        cwd: "/tmp",
        timeoutMs: 250,
        concurrency: "parallel",
        event: "push",
      }),
      0,
    );
    expect(listener.env).toEqual({ A: "1" });
    expect(listener.cwd).toBe("/tmp");
    expect(listener.timeoutMs).toBe(250);
    expect(listener.concurrency).toBe("parallel");
    expect(listener.eventName).toBe("push");
  });

  it("rejects a listener with neither exec nor run", () => {
    expect(() => parseListeners({ name: "a", on: "*:github:**" })).toThrowError(
      /exactly one of exec or run is required/,
    );
  });

  it("rejects a listener with both exec and run", () => {
    expect(() =>
      parseListeners({ name: "a", on: "*:github:**", exec: "echo", run: () => undefined }),
    ).toThrowError(/exactly one of exec or run is required/);
  });

  it("rejects empty names, empty globs and invalid policy values", () => {
    expect(() => parseListeners({ name: "", on: "*:github:**", exec: "echo" })).toThrowError(
      /invalid listeners config/,
    );
    expect(() => parseListeners({ name: "a", on: "", exec: "echo" })).toThrowError(
      /invalid listeners config/,
    );
    expect(() =>
      parseListeners({ name: "a", on: "*:github:**", exec: "echo", concurrency: "nope" }),
    ).toThrowError(/invalid listeners config/);
    expect(() =>
      parseListeners({ name: "a", on: "*:github:**", exec: "echo", timeoutMs: 0 }),
    ).toThrowError(/invalid listeners config/);
  });

  it("rejects duplicate names and non-array input", () => {
    expect(() =>
      parseListeners(
        { name: "a", on: "*:github:**", exec: "echo" },
        { name: "a", on: "*:generic:**", exec: "echo" },
      ),
    ).toThrowError(/duplicate listener name "a"/);
    expect(() => resolveListeners("nope")).toThrowError(/invalid listeners config/);
  });
});

describe("matchesListener", () => {
  it("matches the event address against the globs", () => {
    const listeners = parseListeners(
      { name: "all", on: "*:github:**", exec: "echo" },
      { name: "main", on: "app:github:gh:octo/app:refs/heads/main:push", exec: "echo" },
      { name: "other", on: "app:github:gh:other/repo:**", exec: "echo" },
    );
    expect(matchesListener(nth(listeners, 0), event())).toBe(true);
    expect(matchesListener(nth(listeners, 1), event())).toBe(true);
    expect(matchesListener(nth(listeners, 2), event())).toBe(false);
  });

  it("narrows by event name when set", () => {
    const pulls = nth(
      parseListeners({ name: "pulls", on: "*:github:**", event: "pull_request", exec: "echo" }),
      0,
    );
    expect(matchesListener(pulls, event())).toBe(false);
    expect(matchesListener(pulls, event({ event: "pull_request" }))).toBe(true);
  });
});

describe("describeListener", () => {
  it("renders the command form with policy", () => {
    const listener = nth(
      parseListeners({
        name: "deploy",
        on: "*:github:**",
        exec: ["deploy.sh", "--now"],
        timeoutMs: 1000,
      }),
      0,
    );
    const text = describeListener(listener);
    expect(text).toContain("deploy on *:github:**");
    expect(text).toContain("exec: deploy.sh --now");
    expect(text).toContain("concurrency=queue");
    expect(text).toContain("timeout=1000ms");
  });

  it("renders the handler form, disabled and without timeout", () => {
    const listener = nth(
      parseListeners({ name: "cb", on: ["a:**", "b:**"], run: () => undefined, enabled: false }),
      0,
    );
    const text = describeListener(listener);
    expect(text).toContain("run: handler");
    expect(text).toContain("a:** | b:**");
    expect(text).toContain("timeout=none");
    expect(text).toContain("disabled");
  });
});

interface LogLine {
  readonly level: ListenerLogLevel;
  readonly message: string;
}

function collectLog(lines: LogLine[]): (level: ListenerLogLevel, message: string) => void {
  return (level, message) => {
    lines.push({ level, message });
  };
}

describe("createListenerRunner", () => {
  it("runs queued events one after another, in order", async () => {
    const listeners = resolveListeners([{ name: "q", on: "*:github:**", exec: "echo" }]);
    const order: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const engine = createListenerRunner({
      listeners,
      execute: (_listener, queued) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            order.push(queued.id);
            concurrent -= 1;
            resolve();
          }, 5);
        });
      },
    });
    void engine.handle(event({ id: "1" }));
    void engine.handle(event({ id: "2" }));
    void engine.handle(event({ id: "3" }));
    await engine.drain();
    expect(order).toEqual(["1", "2", "3"]);
    expect(maxConcurrent).toBe(1);
  });

  it("aborts the listeners of an event whose delivery's signal aborts", async () => {
    const listeners = resolveListeners([
      { name: "q", on: "*:github:**", exec: "echo" },
      { name: "p", on: "*:github:**", exec: "echo", concurrency: "parallel" },
      { name: "d", on: "*:github:**", exec: "echo", concurrency: "drop" },
    ]);
    const aborted: string[] = [];
    const engine = createListenerRunner({
      listeners,
      execute: (listener, _event, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted.push(listener.name);
            resolve();
          });
        }),
    });
    const delivery = new AbortController();
    const running = engine.handle(event({ id: "1" }), delivery.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    delivery.abort(new Error("revoked"));
    await running;
    expect(aborted.toSorted()).toEqual(["d", "p", "q"]);
  });

  it("drops events while a drop-policy listener is busy", async () => {
    const log: LogLine[] = [];
    const listeners = resolveListeners([
      { name: "d", on: "*:github:**", exec: "echo", concurrency: "drop" },
    ]);
    let release: (() => void) | undefined;
    let started = 0;
    const engine = createListenerRunner({
      listeners,
      execute: () => {
        started += 1;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      log: collectLog(log),
    });
    void engine.handle(event({ id: "1" }));
    void engine.handle(event({ id: "2" }));
    expect(started).toBe(1);
    expect(log.some((line) => line.level === "warn" && line.message.includes("dropped"))).toBe(
      true,
    );
    release?.();
    await engine.drain();
    expect(log).toHaveLength(1);
  });

  it("runs parallel-policy events concurrently", async () => {
    const listeners = resolveListeners([
      { name: "p", on: "*:github:**", exec: "echo", concurrency: "parallel" },
    ]);
    let concurrent = 0;
    let maxConcurrent = 0;
    const engine = createListenerRunner({
      listeners,
      execute: () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            concurrent -= 1;
            resolve();
          }, 5);
        });
      },
    });
    void engine.handle(event({ id: "1" }));
    void engine.handle(event({ id: "2" }));
    await engine.drain();
    expect(maxConcurrent).toBe(2);
  });

  it("skips disabled listeners", async () => {
    const listeners = resolveListeners([
      { name: "off", on: "*:github:**", exec: "echo", enabled: false },
    ]);
    let started = 0;
    const engine = createListenerRunner({
      listeners,
      execute: () => {
        started += 1;
        return Promise.resolve();
      },
    });
    void engine.handle(event());
    await engine.drain();
    expect(started).toBe(0);
  });

  it("aborts on timeout and logs a warning", async () => {
    const log: LogLine[] = [];
    const listeners = resolveListeners([
      { name: "slow", on: "*:github:**", exec: "echo", timeoutMs: 5 },
    ]);
    let aborted = false;
    const engine = createListenerRunner({
      listeners,
      execute: (_listener, _queued, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        }),
      log: collectLog(log),
    });
    void engine.handle(event());
    await engine.drain();
    expect(aborted).toBe(true);
    expect(log.some((line) => line.level === "warn" && line.message.includes("timed out"))).toBe(
      true,
    );
  });

  it("isolates handler failures and keeps processing", async () => {
    const log: LogLine[] = [];
    const listeners = resolveListeners([{ name: "boom", on: "*:github:**", exec: "echo" }]);
    let calls = 0;
    const engine = createListenerRunner({
      listeners,
      execute: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("kaboom")) : Promise.resolve();
      },
      log: collectLog(log),
    });
    void engine.handle(event({ id: "1" }));
    void engine.handle(event({ id: "2" }));
    await engine.drain();
    expect(calls).toBe(2);
    expect(log.some((line) => line.level === "error" && line.message.includes("kaboom"))).toBe(
      true,
    );
  });

  it("close() aborts in-flight work, drains, and stops accepting events", async () => {
    const listeners = resolveListeners([{ name: "c", on: "*:github:**", exec: "echo" }]);
    let aborted = false;
    let calls = 0;
    const engine = createListenerRunner({
      listeners,
      execute: (_listener, _queued, signal) => {
        calls += 1;
        return new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        });
      },
    });
    void engine.handle(event({ id: "1" }));
    // Queued behind the first: it never starts once the runner closed.
    void engine.handle(event({ id: "2" }));
    // Let the queue start the execution before shutting down.
    await Promise.resolve();
    await engine.close();
    void engine.handle(event({ id: "3" }));
    await engine.drain();
    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(engine.listeners).toHaveLength(1);
  });

  it("ignores events that match no listener", async () => {
    const listeners = resolveListeners([
      { name: "x", on: "github:github:octo/app:**", exec: "echo" },
    ]);
    let calls = 0;
    const engine = createListenerRunner({
      listeners,
      execute: () => {
        calls += 1;
        return Promise.resolve();
      },
    });
    void engine.handle(event({ target: "other/repo:refs/heads/main" }));
    await engine.drain();
    expect(calls).toBe(0);
  });
});

describe("listenerRunnerFor", () => {
  it("injects listener env into the subprocess alongside BRIEFKASTEN_*", async () => {
    const listener = nth(
      parseListeners({
        name: "env",
        on: "*:github:**",
        exec: "echo",
        env: { LISTENER_ENV: "from-listener" },
        cwd: "/tmp",
      }),
      0,
    );
    const run = listenerRunnerFor(listener, event(), new AbortController().signal);
    const result = await run([
      "node",
      "-e",
      "console.log(process.env.LISTENER_ENV, process.env.BRIEFKASTEN_TYPE, process.cwd())",
    ]);
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("from-listener push /tmp");
    expect(result.exitCode).toBe(0);
  });

  it("lets call options override the listener defaults", async () => {
    const listener = nth(
      parseListeners({
        name: "env2",
        on: "*:github:**",
        exec: "echo",
        env: { LISTENER_ENV: "default" },
      }),
      0,
    );
    const run = listenerRunnerFor(listener, event(), new AbortController().signal);
    const result = await run(
      ["node", "-e", "console.log(process.env.LISTENER_ENV, process.cwd())"],
      { env: { LISTENER_ENV: "override" }, cwd: "/", timeoutMs: 30_000 },
    );
    expect(result.stdout.trim()).toBe("override /");
  });

  it("kills the child when the signal aborts", async () => {
    const listener = nth(parseListeners({ name: "kill", on: "*:github:**", exec: "echo" }), 0);
    const controller = new AbortController();
    const run = listenerRunnerFor(listener, event(), controller.signal);
    const pending = run(["node", "-e", "setTimeout(() => {}, 5000)"]);
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.exitCode).not.toBe(0);
  });
});

describe("commandLabel", () => {
  it("shows a shell command as it is, and an argv joined by spaces", () => {
    expect(commandLabel("deploy.sh --now")).toBe("deploy.sh --now");
    expect(commandLabel(["deploy.sh", "--now"])).toBe("deploy.sh --now");
  });
});

describe("createListenerRunner's default log", () => {
  it("writes to standard error", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const engine = createListenerRunner({
      listeners: resolveListeners([{ name: "boom", on: "*:github:**", exec: "echo" }]),
      execute: () => Promise.reject(new Error("kaboom")),
    });
    await engine.handle(event());
    expect(write).toHaveBeenCalledWith('briefkasten error: listener "boom" failed: kaboom\n');
  });
});
