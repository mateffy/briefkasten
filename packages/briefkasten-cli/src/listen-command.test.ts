import { runCommand } from "citty";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeWs, parseDocument } from "briefkasten";
import { describe, expect, it, vi } from "vitest";
import { documentToken, listenCommand } from "./listen-command";
import { harness } from "./test-kit";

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

function stream(seen: Request[]): void {
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return Promise.resolve(
      new Response(`id: e1\ndata: ${JSON.stringify(EVENT)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
  });
}

function doc(tokens: unknown): ReturnType<typeof parseDocument> {
  return parseDocument({ mode: "single", tokens }, "t");
}

describe("documentToken", () => {
  it("is the one subscribe token given as a value", () => {
    expect(documentToken(doc({ a: { scope: "subscribe", token: "x" } }))).toBe("x");
    expect(documentToken(doc({ a: { scope: "subscribe", token: { $env: "X" } } }))).toBeUndefined();
    expect(documentToken(doc({ a: { scope: "manage", token: "x" } }))).toBeUndefined();
    expect(documentToken(parseDocument({ mode: "single" }, "t"))).toBeUndefined();
  });
});

describe("listen", () => {
  it("streams over a WebSocket with --transport websocket", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    h.sockets.answers.push({
      send: () => undefined,
      close: () => undefined,
      messages: (async function* () {
        yield encodeWs({ kind: "event", event: EVENT });
      })(),
      closeCode: () => undefined,
    });
    await runCommand(listenCommand(h.deps), { rawArgs: ["--once", "--transport", "websocket"] });
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    expect(h.sockets.opened.map((each) => each.url)).toEqual(["wss://a.example/api/v1/stream"]);
  });

  it("streams a remote target's events as JSON", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const seen: Request[] = [];
    stream(seen);
    await runCommand(listenCommand(h.deps), {
      rawArgs: ["--once", "--filter", "default:fake:**, ,*:*:ci:**", "--project", "default"],
    });
    expect(h.io.out).toEqual([JSON.stringify(EVENT)]);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.origin).toBe("https://a.example");
    expect(url.searchParams.getAll("filter")).toEqual(["default:fake:**", "*:*:ci:**"]);
    expect(url.searchParams.get("project")).toBe("default");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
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
    const seen: Request[] = [];
    stream(seen);
    await runCommand(listenCommand(h.deps), { rawArgs: ["--once", "--format", "text"] });
    expect(h.io.out).toEqual(["2026-12-03T10:00:00Z default:fake:ci:deploy/main hook"]);
    expect(seen[0]?.url).toBe("http://localhost:18090/api/v1/stream");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer plain");
  });

  it("prefers --server, and a public URL over localhost", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local", BRIEFKASTEN_TOKEN: "tok" });
    await writeFile(
      join(h.dir, "briefkasten.config.json"),
      JSON.stringify({ mode: "single", server: { port: 1, publicUrl: "https://pub.example" } }),
    );
    const seen: Request[] = [];
    stream(seen);
    await runCommand(listenCommand(h.deps), { rawArgs: ["--once"] });
    await runCommand(listenCommand(h.deps), {
      rawArgs: ["--once", "--server", "https://s.example", "--target", "https://r.example"],
    });
    expect(seen[0]?.url).toBe("https://pub.example/api/v1/stream");
    expect(seen[1]?.url).toBe("https://s.example/api/v1/stream");
  });

  it("runs a command per event and says how it went", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    stream([]);
    await runCommand(listenCommand(h.deps), { rawArgs: ["--once", "--exec", "true"] });
    await runCommand(listenCommand(h.deps), {
      rawArgs: ["--once", "--exec", "echo no >&2; exit 3"],
    });
    expect(h.io.err[0]).toBe('briefkasten: ran "true" for hook (exit 0)');
    await runCommand(listenCommand(h.deps), {
      rawArgs: ["--once", "--exec", "echo out; exit 4"],
    });
    expect(h.io.err[1]).toMatch(/failed \(exit 3\) for hook: no/);
    expect(h.io.err[2]).toMatch(/failed \(exit 4\) for hook: out/);
  });

  it("keeps listening without --once until the stream ends", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    stream([]);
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
  });

  it("needs a token", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example" });
    await runCommand(listenCommand(h.deps), { rawArgs: [] });
    expect(h.io.err).toEqual(["error: no token: pass --token, set BRIEFKASTEN_TOKEN, or sign in"]);
  });
});
