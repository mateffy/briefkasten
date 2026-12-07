import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineBinding, type Adapter } from "./adapter";
import { ConfigError } from "./errors";
import type { BriefkastenEvent } from "./events";
import { listen } from "./listeners";
import { encodeSse } from "./protocol";
import type { SecretInput } from "./secrets";
import { defineBriefkasten } from "./sdk";

const events = {
  push: z.object({ branch: z.string() }),
  pull_request: z.object({ number: z.number() }),
};

const definition: Adapter<{ readonly token: string }> = {
  id: "fake",
  optionsSchema: z.object({ token: z.string() }),
  events,
  create: () => ({
    handleWebhook: () => Promise.resolve({ response: new Response(), events: [] }),
  }),
};

function makeBinding(secrets: readonly SecretInput[] = ["whsec"]) {
  return defineBinding({
    id: "fake",
    events,
    options: { token: "t" },
    secrets,
    definition,
    actions: {
      touch: {
        inputSchema: z.object({ who: z.string() }),
        run: (input) => Promise.resolve({ touched: input.args }),
      },
    },
  });
}

function makeApp() {
  return defineBriefkasten({
    mode: "personal",
    server: { port: 4000, publicUrl: "http://gw.example" },
    projects: { app: { sources: { gh: makeBinding() } } },
    tokens: { ada: { scope: "subscribe", token: "sub-token" } },
  });
}

function makeEvent(overrides: Partial<BriefkastenEvent> = {}): BriefkastenEvent {
  return {
    id: "e1",
    tenant: "default",
    project: "app",
    adapter: "fake",
    source: "gh",
    target: "repo:main",
    event: "push",
    at: "2024-01-01T00:00:00Z",
    body: { branch: "main" },
    ...overrides,
  };
}

/** A gateway whose stream sends the given events, remembering what it was asked. */
function gateway(sent: readonly BriefkastenEvent[]): { url: string; token: string | null }[] {
  const seen: { url: string; token: string | null }[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    seen.push({ url: request.url, token: request.headers.get("authorization") });
    return Promise.resolve(
      new Response(sent.map((event) => encodeSse({ kind: "event", event })).join("")),
    );
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const deliveryInfo = (id: string) => ({ id, attempt: 1, leaseMs: 30_000 });

describe("defineBriefkasten", () => {
  it("makes the config document of a personal config", () => {
    const app = makeApp();
    expect(app.document).toEqual({
      mode: "personal",
      server: { port: 4000, publicUrl: "http://gw.example" },
      projects: {
        app: {
          sources: { gh: { adapter: "fake", options: { token: "t" }, secrets: ["whsec"] } },
          routes: [],
        },
      },
      tokens: { ada: { scope: "subscribe", project: null, filters: [], token: "sub-token" } },
    });
    expect(app.adapters).toEqual([definition]);
    expect(app.sources.map((each) => `${each.project}/${each.name}`)).toEqual(["app/gh"]);
  });

  it("keeps a source's rotating secret with its expiry", () => {
    const app = defineBriefkasten({
      mode: "single",
      sources: { gh: makeBinding(["new", { value: "old", expiresAt: "2030-01-01T00:00:00Z" }]) },
    });
    expect(app.document.sources?.["gh"]?.secrets).toEqual([
      "new",
      { value: "old", expiresAt: "2030-01-01T00:00:00Z" },
    ]);
  });

  it("puts a single config's sources in the implicit project", () => {
    const app = defineBriefkasten({
      mode: "single",
      sources: { gh: makeBinding(), again: makeBinding() },
    });
    expect(Object.keys(app.document.sources ?? {})).toEqual(["gh", "again"]);
    expect(app.sources.map((each) => each.project)).toEqual(["default", "default"]);
    expect(app.adapters).toHaveLength(1);
  });

  it("has no sources when it declares none", () => {
    const app = defineBriefkasten({ mode: "single" });
    expect(app.sources).toEqual([]);
    expect(app.document.sources).toBeUndefined();
  });

  it("keeps routes given with a project", () => {
    const routes = [{ match: { event: "push" }, to: ["ada"] }];
    const app = defineBriefkasten({
      mode: "personal",
      projects: { app: { sources: { gh: makeBinding() }, routes } },
    });
    expect(app.document.projects?.["app"]?.routes).toEqual(routes);
  });

  it("refuses an invalid config", () => {
    expect(() => defineBriefkasten({ mode: "single", projects: {} })).toThrow(ConfigError);
  });

  it("registers typed hooks and dispatches to them and to on() handlers", async () => {
    const app = makeApp();
    const seen: string[] = [];
    app.hook("fake", "push", (context) => {
      seen.push(`hook:${context.event.body.branch}`);
    });
    app.source("fake").pull_request(() => {
      seen.push("pull");
    });
    app.on("app:fake:**", () => {
      seen.push("on");
    });
    app.on(["other:**"], () => {
      seen.push("other");
    });
    await app.dispatch(makeEvent());
    await app.dispatch(makeEvent({ event: "pull_request", body: { number: 1 } }));
    expect(seen).toEqual(["hook:main", "on", "pull", "on"]);
  });

  it("runs commands with the event's environment", async () => {
    const app = makeApp();
    const seen: string[] = [];
    app.hook("fake", "push", async (context) => {
      const result = await context.run([
        "node",
        "-e",
        "console.log(process.env.BRIEFKASTEN_SOURCE)",
      ]);
      seen.push(result.stdout.trim());
    });
    await app.dispatch(makeEvent());
    expect(seen).toEqual(["gh"]);
  });

  it("refuses an adapter or an event the app does not have", () => {
    const untyped: {
      source(id: string): unknown;
      hook(id: string, event: string, handler: () => undefined): void;
      listener(id: string, event: string, definition: { run: () => undefined }): void;
    } = makeApp();
    expect(() => untyped.source("nope")).toThrow('unknown adapter "nope" (have: fake)');
    expect(() => untyped.hook("fake", "nope", () => undefined)).toThrow(
      'unknown event "nope" for adapter "fake" (have: push, pull_request)',
    );
    expect(() => untyped.listener("fake", "nope", { run: () => undefined })).toThrow(
      'unknown event "nope"',
    );
    const empty: { source(id: string): unknown } = defineBriefkasten({ mode: "single" });
    expect(() => empty.source("x")).toThrow("(have: none)");
  });

  it("invokes actions through the actions facade", async () => {
    const app = makeApp();
    expect(await app.actions["fake"]?.call("touch", { target: "r", args: { who: "a" } })).toEqual({
      touched: { who: "a" },
    });
  });

  it("registers typed listeners with their defaults, refusing duplicates", () => {
    const app = defineBriefkasten({
      mode: "personal",
      projects: { app: { sources: { gh: makeBinding() } } },
      listeners: [listen("fake:push", { name: "declared", run: () => undefined })],
    });
    app.listener("fake", "push", { run: () => undefined });
    app.listener("fake", "pull_request", { name: "pulls", on: "app:**", exec: "true" });
    expect(app.listeners().map((each) => [each.name, each.patterns, each.eventName])).toEqual([
      ["declared", ["*:fake:**"], "push"],
      ["fake:push", ["*:fake:**"], "push"],
      ["pulls", ["app:**"], "pull_request"],
    ]);
    expect(() => app.listener("fake", "push", { run: () => undefined })).toThrow(
      'duplicate listener name "fake:push"',
    );
  });

  it("writes handler logs to onLog, or to stderr without one", async () => {
    const app = makeApp();
    const lines: string[] = [];
    expect(app.onLog).toBeUndefined();
    app.onLog = (line) => lines.push(line);
    expect(app.onLog).not.toBeUndefined();
    app.hook("fake", "push", (context) => {
      context.log.info("hi");
      context.log.warn("careful");
      context.log.error("bad");
    });
    await app.dispatch(makeEvent());
    expect(lines).toEqual([
      "briefkasten[fake:push] hi",
      "briefkasten[fake:push] warn: careful",
      "briefkasten[fake:push] error: bad",
    ]);
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    app.onLog = undefined;
    await app.dispatch(makeEvent());
    stderr.mockRestore();
    expect(written).toContain("briefkasten[fake:push] hi\n");
  });
});

describe("app.run", () => {
  it("streams from the public URL with the config's token and runs listeners", async () => {
    const seen = gateway([makeEvent()]);
    const ran: string[] = [];
    const app = defineBriefkasten({
      mode: "personal",
      server: { publicUrl: "http://gw.example" },
      projects: { app: { sources: { gh: makeBinding() } } },
      tokens: { ada: { scope: "subscribe", token: "sub-token" } },
      listeners: [
        listen("fake:push", { name: "push", run: (context) => void ran.push(context.event.id) }),
        listen("fake:push", { name: "skipped", run: () => void ran.push("skipped") }),
      ],
    });
    // A short pattern is `source:event` for on() as for the stream: the event is gh's push in
    // project app, so `gh:push` runs and `app:**` (the source `app`) does not.
    app.on("gh:push", () => void ran.push("on gh:push"));
    app.on("app:**", () => void ran.push("on app:**"));
    await app.run({ once: true, only: ["push"] });
    expect(ran.toSorted()).toEqual(["e1", "on gh:push"]);
    expect(seen[0]?.token).toBe("Bearer sub-token");
    const filters = new URL(seen[0]?.url ?? "").searchParams.getAll("filter");
    expect(filters).toEqual(["*:*:gh:**:push", "*:*:app:**:**", "*:fake:**"]);
    expect(seen[0]?.url.startsWith("http://gw.example/api/v1/stream")).toBe(true);
  });

  it("runs exec listeners and logs their outcome", async () => {
    gateway([makeEvent()]);
    const lines: string[] = [];
    const app = defineBriefkasten({
      mode: "single",
      sources: { gh: makeBinding() },
      listeners: [
        listen("fake:push", { name: "ok", exec: ["node", "-e", "0"] }),
        listen("fake:push", {
          name: "bad",
          exec: ["node", "-e", "console.error('no');process.exit(3)"],
        }),
        listen("fake:push", { name: "quiet", exec: ["node", "-e", "process.exit(4)"] }),
      ],
    });
    app.onLog = (line) => lines.push(line);
    await app.run({ url: "http://other", token: "given", once: true });
    expect(lines).toContain("briefkasten[ok] ran `node -e 0` (exit 0)");
    expect(lines.some((line) => line.includes("failed (exit 3): no"))).toBe(true);
    expect(lines.some((line) => line.includes("failed (exit 4)"))).toBe(true);
  });

  it("asks the gateway for a lower prefetch", async () => {
    const seen = gateway([makeEvent()]);
    await makeApp().run({ once: true, prefetch: 3 });
    expect(new URL(seen[0]?.url ?? "").searchParams.get("prefetch")).toBe("3");
  });

  it("stops with a handler's failure when it has no receipts", async () => {
    gateway([makeEvent()]);
    const app = makeApp();
    app.on("*:fake:**", () => {
      throw new Error("handler broke");
    });
    await expect(app.run({ once: true })).rejects.toThrow("handler broke");
  });

  it("connects to localhost without a public URL", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      seen.push(request.url);
      controller.abort();
      return Promise.resolve(new Response(""));
    });
    const app = defineBriefkasten({ mode: "single", server: { port: 4555 } });
    await app.run({ token: "t", signal: controller.signal });
    expect(seen[0]?.startsWith("http://localhost:4555/")).toBe(true);
  });

  it("refuses unknown listeners and a missing token", async () => {
    const app = makeApp();
    await expect(app.run({ only: ["nope"] })).rejects.toThrow(
      'unknown listener "nope" (have: none)',
    );
    const several = defineBriefkasten({
      mode: "single",
      tokens: {
        a: { scope: "subscribe", token: "1" },
        b: { scope: "subscribe", token: "2" },
        m: { scope: "manage", token: "3" },
        h: { scope: "subscribe", tokenSha256: "a".repeat(64) },
        e: { scope: "subscribe", token: { $env: "X" } },
      },
    });
    await expect(several.run()).rejects.toThrow(/needs a subscriber token/);
  });
});

describe("app.run with receipts", () => {
  it("answers each event by how its listeners and handlers ended, posting the receipts over SSE", async () => {
    const posts: unknown[] = [];
    vi.stubEnv("BRIEFKASTEN_INSTANCE", "box");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      urls.push(request.url);
      if (request.method === "POST") {
        posts.push(await request.json());
        return new Response(null, { status: 204 });
      }
      if (urls.filter((url) => !url.endsWith("/receipts")).length > 1) {
        // Later connections stay open with nothing new.
        return new Response(new ReadableStream({ start: () => undefined }));
      }
      return new Response(
        [
          encodeSse({
            kind: "event",
            event: makeEvent({ id: "e1" }),
            delivery: deliveryInfo("dl_1"),
          }),
          encodeSse({
            kind: "event",
            event: makeEvent({ id: "e2", event: "fail" }),
            delivery: deliveryInfo("dl_2"),
          }),
          encodeSse({
            kind: "event",
            event: makeEvent({ id: "e3", event: "exit" }),
            delivery: deliveryInfo("dl_3"),
          }),
        ].join(""),
      );
    });
    const app = defineBriefkasten({
      mode: "single",
      sources: { gh: makeBinding() },
      listeners: [
        listen("fake:exit", {
          name: "exits",
          exec: ["node", "-e", "console.error('nope');process.exit(2)"],
        }),
      ],
    });
    app.onLog = () => undefined;
    app.on("*:*:*:**:fail", () => {
      throw new Error("handler broke");
    });
    const stop = new AbortController();
    const running = app.run({
      url: "http://gw",
      token: "t",
      receipts: true,
      concurrency: 1,
      signal: stop.signal,
    });
    await vi.waitFor(() => {
      expect(posts.length).toBeGreaterThan(0);
    }, 5000);
    stop.abort();
    await running;
    expect(new URL(urls[0] ?? "").searchParams.get("instance")).toBe("box");
    const receipts = posts.flatMap((post) =>
      z
        .object({
          messages: z.array(
            z.object({
              receipts: z.array(
                z.object({
                  delivery: z.string(),
                  outcome: z.string(),
                  error: z.object({ message: z.string() }).optional(),
                }),
              ),
            }),
          ),
        })
        .parse(post)
        .messages.flatMap((message) => message.receipts),
    );
    expect(receipts.map((each) => [each.delivery, each.outcome, each.error?.message])).toEqual([
      ["dl_1", "done", undefined],
      ["dl_2", "failed", "handler broke"],
      ["dl_3", "failed", "exit 2"],
    ]);
  });

  it("takes receipts from the config's own subscriber, and stops a handler whose delivery is revoked", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      urls.push(request.url);
      if (request.method === "POST") {
        await request.text();
        return new Response(null, { status: 204 });
      }
      if (urls.filter((url) => !url.endsWith("/receipts")).length > 1) {
        return new Response(new ReadableStream({ start: () => undefined }));
      }
      return new Response(
        [
          encodeSse({
            kind: "event",
            event: makeEvent({ id: "e1" }),
            delivery: deliveryInfo("dl_1"),
          }),
          encodeSse({ kind: "revoke", delivery: "dl_1", reason: "expired" }),
        ].join(""),
      );
    });
    const app = defineBriefkasten({
      mode: "single",
      sources: { gh: makeBinding() },
      tokens: {
        workers: { scope: "subscribe", token: "own", delivery: { mode: "one", receipts: true } },
      },
    });
    app.onLog = () => undefined;
    const stopped: string[] = [];
    app.on(
      "*:*:*:**:*",
      (context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            stopped.push(context.event.id);
            resolve();
          });
        }),
    );
    const stop = new AbortController();
    const running = app.run({
      url: "http://gw",
      signal: stop.signal,
      maxRunMs: 60_000,
      redactError: () => ({ message: "redacted" }),
    });
    await vi.waitFor(() => {
      expect(stopped).toEqual(["e1"]);
    }, 5000);
    stop.abort();
    await running;
    expect(new URL(urls[0] ?? "").searchParams.get("receipts")).toBe("1");
  });
});
