import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { encodeWs, type StreamSocket } from "briefkasten";
import { eventLine, eventsCommand, followFilter, transportOf } from "./events";
import { harness, json, on } from "./test-kit";

const URL_A = "https://a.example";
const EVENT = {
  id: "e1",
  tenant: "default",
  project: "acme-shop",
  adapter: "github",
  source: "ada",
  target: "o/r:pull:1",
  event: "pull_request",
  at: "2026-12-03T10:00:00Z",
  body: {},
};
const SUMMARY = {
  id: "e1",
  project: "acme-shop",
  adapter: "github",
  source: "ada",
  event: "push",
  target: null,
  at: "2026-12-03T10:00:00Z",
  sizeBytes: 1,
  verification: { ok: true, method: "github", reason: null },
  held: false,
  test: false,
  deliveries: { delivered: 0, done: 0, failed: 0, pending: 0, dead: 0 },
  latencyMs: null,
};

function sse(text: string): Response {
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function socket(messages: readonly string[]): StreamSocket {
  return {
    send: () => undefined,
    close: () => undefined,
    messages: (async function* () {
      yield* messages;
    })(),
    closeCode: () => undefined,
  };
}

describe("transportOf", () => {
  it("reads sse, websocket or auto, and refuses anything else", () => {
    expect(transportOf(undefined)).toBeUndefined();
    expect(transportOf("websocket")).toBe("websocket");
    expect(() => transportOf("carrier-pigeon")).toThrow(
      "--transport is sse or websocket or auto, not carrier-pigeon",
    );
  });
});

describe("events", () => {
  it("follows a remote stream over a WebSocket with --transport websocket", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    h.sockets.answers.push(socket([encodeWs({ kind: "event", event: EVENT })]));
    h.routes.push(
      on("GET", "/api/v1/stream", () => {
        h.abort.abort();
        return json({}, 503);
      }),
    );
    await runCommand(eventsCommand(h.deps), { rawArgs: ["--follow", "--transport", "websocket"] });
    expect(h.io.out).toEqual([eventLine(EVENT)]);
    expect(h.sockets.opened[0]).toEqual({
      url: "wss://a.example/api/v1/stream",
      protocols: ["briefkasten.v1", "bearer.tok"],
    });
  });

  it("prints an event and builds the follow filter", () => {
    expect(eventLine(EVENT)).toBe(
      "2026-12-03T10:00:00Z acme-shop:github:ada:o/r:pull:1 pull_request",
    );
    expect(eventLine({ ...EVENT, test: true })).toBe(
      "2026-12-03T10:00:00Z acme-shop:github:ada:o/r:pull:1 pull_request (test)",
    );
    expect(followFilter({ json: false })).toBeUndefined();
    expect(followFilter({ json: false, source: "ada" })).toBe("*:*:ada:**:*");
    expect(followFilter({ json: false, event: "push" })).toBe("*:*:*:**:push");
  });

  it("lists the history without --follow", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    h.local.answer = () => ({ events: [SUMMARY], next: null });
    await runCommand(eventsCommand(h.deps), {
      rawArgs: ["--project", "acme-shop", "--limit", "5"],
    });
    expect(h.local.calls).toEqual([
      { id: "events.list", input: { project: "acme-shop", limit: 5 } },
    ]);
    expect(h.io.out).toEqual(["2026-12-03T10:00:00Z  e1  acme-shop/ada  push  -"]);
  });

  it("follows a remote stream, resuming after the last event, until stopped", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
    let calls = 0;
    h.routes.push(
      on("GET", "/api/v1/stream", () => {
        calls++;
        if (calls === 1) {
          const other = JSON.stringify({ ...EVENT, id: "e0", source: "someone-else" });
          return sse(
            `event: gap\ndata: {"since":"e0"}\n\nid: e0\ndata: ${other}\n\nid: e1\ndata: ${JSON.stringify(EVENT)}\n\n`,
          );
        }
        if (calls === 2) {
          return new Response(null, { status: 503 });
        }
        h.abort.abort();
        return sse("");
      }),
    );
    await runCommand(eventsCommand(h.deps), {
      rawArgs: ["--follow", "--project", "acme-shop", "--source", "ada"],
    });
    expect(h.io.out).toEqual([eventLine(EVENT)]);
    expect(h.io.err).toEqual(["(events after e0 were missed: the gateway no longer had them)"]);
    const first = new URL(h.requests[0]?.url ?? "");
    expect(first.searchParams.get("filter")).toBe("*:*:ada:**:*");
    expect(first.searchParams.get("project")).toBe("acme-shop");
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer tok");
    expect(h.requests[1]?.headers.get("last-event-id")).toBe("e1");
  });

  it("follows as JSON, survives a failed connection, and stops on a refused token", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    let calls = 0;
    const base = h.deps.fetch;
    const deps = {
      ...h.deps,
      fetch: (request: Request) => {
        calls++;
        return calls === 1 ? Promise.reject(new Error("down")) : base(request);
      },
    };
    const answers = [sse(`id: e1\ndata: ${JSON.stringify(EVENT)}\n\n`), json({}, 401)];
    h.routes.push(on("GET", "/api/v1/stream", () => answers.shift() ?? json({}, 401)));
    await runCommand(eventsCommand(deps), { rawArgs: ["--follow", "--json"] });
    expect(h.io.out[0]).toBe(JSON.stringify(EVENT));
    expect(JSON.parse(h.io.out[1] ?? "")).toMatchObject({ error: { code: "unauthorized" } });
    expect(h.requests[0]?.headers.get("authorization")).toBeNull();
    expect(h.io.exitCode).toBe(1);
  });

  it("follows the local target by reading the history again", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    let calls = 0;
    h.local.answer = (_id, input) => {
      calls++;
      if (calls === 1) {
        return { events: [SUMMARY], next: null };
      }
      if (calls === 3) {
        h.abort.abort();
      }
      expect(input).toMatchObject({ since: calls === 2 ? "e1" : "e3" });
      return {
        events:
          calls === 2
            ? [
                { ...SUMMARY, id: "e3", target: "x" },
                { ...SUMMARY, id: "e2" },
              ]
            : [],
        next: null,
      };
    };
    await runCommand(eventsCommand(h.deps), {
      rawArgs: ["--follow", "--project", "acme-shop", "--source", "ada", "--event", "push"],
    });
    expect(h.local.calls[0]).toEqual({
      id: "events.list",
      input: { project: "acme-shop", source: "ada", event: "push", limit: 1 },
    });
    expect(h.io.out).toEqual([
      "2026-12-03T10:00:00Z acme-shop:github:ada:- push",
      "2026-12-03T10:00:00Z acme-shop:github:ada:x push",
    ]);
  });

  it("follows the local target from the start, as JSON", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    let calls = 0;
    h.local.answer = (_id, input) => {
      calls++;
      if (calls === 2) {
        expect(input).not.toHaveProperty("since");
        h.abort.abort();
        return { events: [SUMMARY], next: null };
      }
      return { events: [], next: null };
    };
    await runCommand(eventsCommand(h.deps), { rawArgs: ["--follow", "--json"] });
    expect(h.io.out).toEqual([JSON.stringify(SUMMARY)]);
  });
});
