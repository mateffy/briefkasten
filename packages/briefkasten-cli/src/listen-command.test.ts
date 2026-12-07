import { runCommand } from "citty";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeWs } from "briefkasten";
import { describe, expect, it } from "vitest";
import { BEFORE_EVERYTHING, listenCommand, TIMED_OUT } from "./listen-command";
import { harness, json, on, type Harness } from "./test-kit";

const EVENT = {
  id: "e1",
  tenant: "default",
  project: "default",
  adapter: "fake",
  source: "ci",
  target: "deploy/main",
  event: "hook",
  at: "2026-12-03T10:00:00Z",
  body: {},
};

const URL_A = "https://a.example";

function summary(id: string, at: string): Record<string, unknown> {
  return {
    id,
    project: "default",
    adapter: "fake",
    source: "ci",
    target: null,
    event: "hook",
    at,
    sizeBytes: 2,
    verification: { ok: true, method: "none", reason: null },
    held: false,
    test: false,
    deliveries: { delivered: 0, done: 0, failed: 0, pending: 0, dead: 0 },
    latencyMs: null,
  };
}

function frame(event: Readonly<Record<string, unknown>>): string {
  return `id: ${String(event["id"])}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** An SSE answer: the frames, then the stream stays open until the reader stops. */
function open(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** The stream answers with these frames on every connection. */
function streams(h: Harness, text: string = frame(EVENT)): void {
  h.routes.push(on("GET", "/api/v1/stream", () => open(text)));
}

function streamRequests(h: Harness): Request[] {
  return h.requests.filter((request) => new URL(request.url).pathname === "/api/v1/stream");
}

async function listen(h: Harness, rawArgs: string[]): Promise<void> {
  await runCommand(listenCommand(h.deps), { rawArgs });
}

/** The status lines on stderr, read as JSON. */
function statuses(h: Harness): unknown[] {
  return h.io.err.map((line): unknown => JSON.parse(line));
}

describe("listen", () => {
  it("streams over a WebSocket with --transport websocket", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    h.sockets.answers.push({
      send: () => undefined,
      close: () => undefined,
      messages: (async function* () {
        yield encodeWs({ kind: "event", event: EVENT });
      })(),
      closeCode: () => undefined,
    });
    await listen(h, ["--once", "--transport", "websocket"]);
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    expect(h.sockets.opened.map((each) => each.url)).toEqual(["wss://a.example/api/v1/stream"]);
  });

  it("streams a remote target's events as JSON, and says on stderr once it is connected", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h);
    await listen(h, ["--once", "--filter", "default:fake:**, ,ci:hook", "--project", "default"]);
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    expect(statuses(h)).toEqual([{ type: "ready", url: URL_A }]);
    const [request] = streamRequests(h);
    const url = new URL(request?.url ?? "");
    expect(url.origin).toBe(URL_A);
    // A short source:event pattern goes over the wire as the full address, as the SDK sends it.
    expect(url.searchParams.getAll("filter")).toEqual(["default:fake:**", "*:*:ci:**:hook"]);
    expect(url.searchParams.get("project")).toBe("default");
    expect(request?.headers.get("authorization")).toBe("Bearer tok");
  });

  it("matches a short source:event filter the way the SDK does", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h, frame({ ...EVENT, id: "e0", event: "other" }) + frame(EVENT));
    await listen(h, ["--once", "--filter", "ci:hook"]);
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
  });

  it("streams from the local config's gateway with its token, as text", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    await writeFile(
      join(h.dir, "briefkasten.config.json"),
      JSON.stringify({
        mode: "single",
        server: { port: 18090 },
        tokens: { w: { scope: "subscribe", token: "plain" } },
      }),
    );
    streams(h);
    await listen(h, ["--once", "--format", "text"]);
    expect(h.io.out).toEqual(["2026-12-03T10:00:00Z default:fake:ci:deploy/main hook"]);
    expect(h.io.err).toEqual(["briefkasten: listening on http://localhost:18090"]);
    expect(streamRequests(h)[0]?.url).toBe("http://localhost:18090/api/v1/stream");
    expect(streamRequests(h)[0]?.headers.get("authorization")).toBe("Bearer plain");
  });

  it("prefers --server, and a public URL over localhost", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local", BRIEFKASTEN_TOKEN: "tok" });
    await writeFile(
      join(h.dir, "briefkasten.config.json"),
      JSON.stringify({ mode: "single", server: { port: 1, publicUrl: "https://pub.example" } }),
    );
    streams(h);
    await listen(h, ["--once"]);
    await listen(h, ["--once", "--server", "https://s.example", "--target", "https://r.example"]);
    expect(streamRequests(h).map((request) => request.url)).toEqual([
      "https://pub.example/api/v1/stream",
      "https://s.example/api/v1/stream",
    ]);
  });

  it("runs a command per event and says how it went, as JSON or as text", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h);
    await listen(h, ["--once", "--exec", "true"]);
    await listen(h, ["--once", "--exec", "echo no >&2; exit 3"]);
    expect(statuses(h)).toEqual([
      { type: "ready", url: URL_A },
      { type: "exec", event: "e1", name: "hook", exitCode: 0 },
      { type: "ready", url: URL_A },
      { type: "exec", event: "e1", name: "hook", exitCode: 3, output: "no\n" },
    ]);
    const text = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(text);
    await listen(text, ["--once", "--format", "text", "--exec", "true"]);
    await listen(text, ["--once", "--format", "text", "--exec", "echo out; exit 4"]);
    expect(text.io.err[1]).toBe('briefkasten: ran "true" for hook (exit 0)');
    expect(text.io.err[3]).toMatch(/failed \(exit 4\) for hook: out/);
  });

  it("stops after --count events, and refuses --once with another count", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h, frame(EVENT) + frame({ ...EVENT, id: "e2" }) + frame({ ...EVENT, id: "e3" }));
    await listen(h, ["--count", "2"]);
    expect(h.io.out.map((line) => String(JSON.parse(line).id))).toEqual(["e1", "e2"]);
    await listen(h, ["--once", "--count", "3"]);
    expect(h.io.err.at(-1)).toBe("error: --once is --count 1: give one of them");
    await listen(h, ["--count", "0"]);
    expect(h.io.err.at(-1)).toBe("error: --count takes a whole number of events, not 0");
  });

  it("exits 124 when --timeout runs out first, and says so", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h);
    const deps = {
      ...h.deps,
      io: {
        ...h.deps.io,
        out: (line: string) => {
          h.io.out.push(line);
          h.timeouts[0]?.controller.abort();
        },
      },
    };
    await runCommand(listenCommand(deps), { rawArgs: ["--count", "2", "--timeout", "10m"] });
    expect(h.timeouts.map((each) => each.ms)).toEqual([600_000]);
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    expect(statuses(h).at(-1)).toEqual({ type: "timeout", seen: 1 });
    expect(h.io.exitCode).toBe(TIMED_OUT);

    const text = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(text);
    text.routes.unshift(() => {
      text.timeouts[0]?.controller.abort();
      return undefined;
    });
    await listen(text, ["--format", "text", "--timeout", "1s"]);
    expect(text.io.err.at(-1)).toBe("briefkasten: no more events within --timeout (0 seen)");
    expect(text.io.exitCode).toBe(TIMED_OUT);
    await listen(text, ["--timeout", "soon"]);
    expect(text.io.err.at(-1)).toMatch(/^error: --timeout takes a duration/);
  });

  it("keeps listening until stopped, saying why a connection failed", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    // A stream that ends, a refusal, then one that stays: it says it is ready only once.
    const answers = [
      new Response("", { headers: { "content-type": "text/event-stream" } }),
      json({ error: { code: "bad_request", message: "busy" } }, 503),
    ];
    h.routes.push(on("GET", "/api/v1/stream", () => answers.shift() ?? open(frame(EVENT))));
    const deps = {
      ...h.deps,
      io: {
        ...h.deps.io,
        out: (line: string) => {
          h.io.out.push(line);
          h.abort.abort();
        },
      },
    };
    await runCommand(listenCommand(deps), { rawArgs: [] });
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    expect(statuses(h)).toEqual([
      { type: "ready", url: URL_A },
      { type: "error", message: "busy" },
    ]);
    expect(h.io.exitCode).toBe(0);
  });

  it("starts after an event id with --since, and reports a gap", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(h, `event: gap\ndata: {"since":"e0"}\n\n${frame(EVENT)}`);
    await listen(h, ["--once", "--since", "e0"]);
    expect(streamRequests(h)[0]?.headers.get("last-event-id")).toBe("e0");
    expect(statuses(h)).toEqual([
      { type: "ready", url: URL_A },
      { type: "gap", since: "e0" },
    ]);
    const text = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    streams(text, `event: gap\ndata: {"since":"e0"}\n\n${frame(EVENT)}`);
    await listen(text, ["--once", "--since", "e0", "--format", "text"]);
    expect(text.io.err[1]).toBe(
      "briefkasten: events after e0 were missed: the gateway no longer had them",
    );
  });

  it("starts at a moment with --since: after the newest event before it, from the history", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    h.clock.now = Date.parse("2026-12-03T10:00:00Z");
    const pages: Record<string, unknown> = {
      first: { events: [summary("e9", "2026-12-03T09:59:00Z")], next: "e9" },
      e9: {
        events: [summary("e8", "2026-12-03T09:51:00Z"), summary("e7", "2026-12-03T09:49:00Z")],
        next: "e7",
      },
    };
    h.routes.push(
      on("GET", "/api/v1/events", (request) =>
        json(pages[new URL(request.url).searchParams.get("before") ?? "first"]),
      ),
    );
    streams(h);
    await listen(h, ["--once", "--since", "10m"]);
    expect(streamRequests(h)[0]?.headers.get("last-event-id")).toBe("e7");

    // Everything kept is newer: it replays all of it, and the gap that says so is no news.
    const all = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    all.routes.push(on("GET", "/api/v1/events", () => json({ events: [], next: null })));
    streams(all, `event: gap\ndata: {"since":"${BEFORE_EVERYTHING}"}\n\n${frame(EVENT)}`);
    await listen(all, ["--once", "--since", "2026-12-01T00:00:00Z"]);
    expect(streamRequests(all)[0]?.headers.get("last-event-id")).toBe(BEFORE_EVERYTHING);
    expect(statuses(all)).toEqual([{ type: "ready", url: URL_A }]);
    expect(all.io.out).toEqual([JSON.stringify(EVENT)]);
  });

  it("explains that a subscriber token cannot read the history for --since with a time", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "bk_sub_1" });
    h.routes.push(
      on("GET", "/api/v1/events", () =>
        json({ error: { code: "forbidden", message: "a subscriber token" } }, 403),
      ),
    );
    await listen(h, ["--since", "10m"]);
    expect(h.io.err.at(-1)).toMatch(
      /^error: --since with a time reads the event history, which needs a sign-in or a management token \(a subscriber token\); with a subscriber token, pass an event id$/,
    );
    const other = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    other.routes.push(
      on("GET", "/api/v1/events", () =>
        json({ error: { code: "not_found", message: "gone" } }, 404),
      ),
    );
    await listen(other, ["--since", "1h"]);
    expect(other.io.err.at(-1)).toBe("error: gone");
  });

  it("needs a token", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    await listen(h, []);
    expect(h.io.err).toEqual(["error: no token: pass --token, set BRIEFKASTEN_TOKEN, or sign in"]);
  });

  describe("with --ack", () => {
    const HELLO = {
      instance: "cli-1",
      subscriber: "workers",
      mode: "one" as const,
      receipts: { timeoutMs: 30_000, errors: true, retryMs: 5000 },
      prefetch: 1,
    };
    const DELIVERY = { id: "dl_1", attempt: 1, leaseMs: 30_000 };

    /** A socket that says hello and hands one event with a delivery; keeps what the CLI sends. */
    function socket(h: Harness): string[] {
      const sent: string[] = [];
      h.sockets.answers.push({
        send: (text) => {
          sent.push(text);
        },
        close: () => undefined,
        messages: (async function* () {
          yield encodeWs({ kind: "hello", hello: HELLO });
          yield encodeWs({ kind: "event", event: EVENT, delivery: DELIVERY });
        })(),
        closeCode: () => undefined,
      });
      return sent;
    }

    it("acks a printed event before it stops, over a WebSocket by default, with its instance", async () => {
      const h = await harness({
        BRIEFKASTEN_URL: URL_A,
        BRIEFKASTEN_TOKEN: "tok",
        BRIEFKASTEN_INSTANCE: "cli-1",
      });
      const sent = socket(h);
      await listen(h, ["--once", "--ack"]);
      expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
      const url = new URL(h.sockets.opened[0]?.url ?? "");
      expect([...url.searchParams]).toEqual([
        ["instance", "cli-1"],
        ["receipts", "1"],
        ["prefetch", "1"],
      ]);
      expect(sent.filter((text) => text !== "ping").map((text) => JSON.parse(text))).toEqual([
        {
          type: "receipts",
          receipts: [{ delivery: "dl_1", outcome: "done", durationMs: expect.any(Number) }],
        },
      ]);
    });

    it("lets the gateway name the instance when BRIEFKASTEN_INSTANCE is empty", async () => {
      const h = await harness({
        BRIEFKASTEN_URL: URL_A,
        BRIEFKASTEN_TOKEN: "tok",
        BRIEFKASTEN_INSTANCE: "",
      });
      socket(h);
      await listen(h, ["--once", "--ack"]);
      const url = new URL(h.sockets.opened[0]?.url ?? "");
      expect(url.searchParams.has("instance")).toBe(false);
    });

    it("fails an event whose command exits non-zero, with the exit code and stderr's tail", async () => {
      const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
      const sent = socket(h);
      await listen(h, [
        "--once",
        "--ack",
        "--instance",
        "box",
        "--prefetch",
        "3",
        "--exec",
        "echo broke >&2; exit 3",
      ]);
      const url = new URL(h.sockets.opened[0]?.url ?? "");
      expect(url.searchParams.get("instance")).toBe("box");
      expect(url.searchParams.get("prefetch")).toBe("3");
      const [receipts] = sent.filter((text) => text !== "ping").map((text) => JSON.parse(text));
      expect(receipts).toEqual({
        type: "receipts",
        receipts: [
          {
            delivery: "dl_1",
            outcome: "failed",
            durationMs: expect.any(Number),
            error: { message: "exit 3", type: "exit", stack: "broke\n" },
          },
        ],
      });
      const ok = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
      const acked = socket(ok);
      await listen(ok, ["--once", "--ack", "--exec", "true"]);
      expect(
        acked.filter((text) => text !== "ping").map((text) => JSON.parse(text).receipts[0].outcome),
      ).toEqual(["done"]);
    });

    it("ends for good when the subscriber needs receipts and the listener sends none", async () => {
      const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
      h.routes.push(
        on("GET", "/api/v1/stream", () =>
          json(
            {
              error: {
                code: "receipts_required",
                message:
                  "subscriber workers uses delivery receipts: connect with the SDK, or with `briefkasten listen --ack`",
              },
            },
            400,
          ),
        ),
      );
      await listen(h, ["--once"]);
      expect(h.io.err.at(-1)).toBe(
        "error: subscriber workers uses delivery receipts: connect with the SDK, or with `briefkasten listen --ack`",
      );
    });
  });
});
