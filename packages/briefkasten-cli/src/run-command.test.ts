import { runCommand } from "citty";
import { describe, expect, it, vi } from "vitest";
import { runCommand as runSubcommand } from "./run-command";
import { harness } from "./test-kit";

const LISTENERS = new URL("../fixtures/listeners.config.mjs", import.meta.url).pathname;
const EMPTY = new URL("../fixtures/empty.config.mjs", import.meta.url).pathname;
const EVENT = {
  id: "e1",
  tenant: "default",
  project: "default",
  adapter: "fake",
  source: "ci",
  target: "deploy/main",
  event: "hook",
  at: "2026-12-03T10:00:00Z",
  body: { text: "x" },
};

describe("run", () => {
  it("prints the listeners with --check", async () => {
    const h = await harness();
    await runCommand(runSubcommand(h.deps), { rawArgs: ["--config", LISTENERS, "--check"] });
    await runCommand(runSubcommand(h.deps), { rawArgs: ["--config", EMPTY, "--check"] });
    expect(h.io.out[0]).toMatch(/^deploy on \*:fake:ci:deploy\/\*\* — exec: \.\/deploy\.sh/);
    expect(h.io.out[1]).toMatch(/^notify .*disabled/);
    expect(h.io.out[2]).toBe("briefkasten: no listeners configured");
  });

  it("runs the listeners for one event with the config's token", async () => {
    const h = await harness();
    const seen: Request[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return Promise.resolve(new Response(`id: e1\ndata: ${JSON.stringify(EVENT)}\n\n`));
    });
    await runCommand(runSubcommand(h.deps), {
      rawArgs: [
        "--config",
        LISTENERS,
        "--once",
        "--only",
        "deploy, ",
        "--server",
        "http://127.0.0.1:1",
      ],
    });
    expect(seen[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:1\/api\/v1\/stream/);
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer worker-token");
    expect(h.io.err.join("\n")).toMatch(/deploy/);
    expect(h.io.exitCode).toBe(0);
  });

  it("connects with a given token, and says when the config has none", async () => {
    const h = await harness({ BRIEFKASTEN_TOKEN: "env-token" });
    const seen: Request[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return Promise.resolve(new Response(`id: e1\ndata: ${JSON.stringify(EVENT)}\n\n`));
    });
    await runCommand(runSubcommand(h.deps), { rawArgs: ["--config", EMPTY, "--once"] });
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer env-token");
    expect(seen[0]?.url).toMatch(/^http:\/\/localhost:18083\//);
    const bare = await harness();
    await runCommand(runSubcommand(bare.deps), { rawArgs: ["--config", EMPTY] });
    expect(bare.io.err[0]).toMatch(/subscriber token/);
  });

  it("takes part in receipts with --ack, its instance, prefetch and concurrency", async () => {
    const h = await harness();
    const seen: Request[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return Promise.resolve(new Response(`id: e1\ndata: ${JSON.stringify(EVENT)}\n\n`));
    });
    await runCommand(runSubcommand(h.deps), {
      rawArgs: [
        "--config",
        LISTENERS,
        "--once",
        "--ack",
        "--instance",
        "box",
        "--prefetch",
        "2",
        "--concurrency",
        "2",
        "--server",
        "http://127.0.0.1:1",
      ],
    });
    const url = new URL(seen[0]?.url ?? "");
    expect(["instance", "receipts", "prefetch"].map((name) => url.searchParams.get(name))).toEqual([
      "box",
      "1",
      "2",
    ]);
  });

  it("looks for ./briefkasten.config.ts by default", async () => {
    const h = await harness();
    await runCommand(runSubcommand(h.deps), { rawArgs: ["--check"] });
    expect(h.io.exitCode).toBe(1);
  });
});
