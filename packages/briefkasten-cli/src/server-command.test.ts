import { runCommand } from "citty";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeInstance, formatAddress, serverCommand } from "./server-command";
import { harness } from "./test-kit";

function close(): Promise<void> {
  return Promise.resolve();
}

describe("server", () => {
  it("formats addresses, IPv6 in brackets", () => {
    expect(formatAddress("127.0.0.1", 3000)).toBe("127.0.0.1:3000");
    expect(formatAddress("::", 8443)).toBe("[::]:8443");
  });

  it("describes one listener or two, and every hook", () => {
    expect(describeInstance({ main: { port: 1, host: "h" }, hooks: [], close })).toEqual([
      "briefkasten gateway listening on h:1",
      "  stream: GET /api/v1/stream (SSE, or a WebSocket)",
      "  management API: /api/v1",
    ]);
  });

  it("runs the gateway with the flags until it is stopped", async () => {
    const h = await harness();
    h.abort.abort();
    await runCommand(serverCommand(h.deps), {
      rawArgs: [
        "--port",
        "4000",
        "--host",
        "100.64.0.1",
        "--webhook-port",
        "9000",
        "--webhook-host",
        "::",
      ],
    });
    expect(h.served.options[0]).toMatchObject({
      configPath: join(h.dir, "briefkasten.config.json"),
      port: 4000,
      host: "100.64.0.1",
      webhookPort: 9000,
      webhookHost: "::",
    });
    h.served.options[0]?.log?.("a delivery");
    expect(h.io.err).toEqual(["a delivery"]);
    expect(h.io.out).toEqual([
      "briefkasten gateway listening on 127.0.0.1:3000 (every route; keep it private)",
      "  public listener on [::]:8443 (hooks and /health only)",
      "  hook default/ci (fake): POST https://hooks.example/hooks/ci",
      "  stream: GET /api/v1/stream (SSE, or a WebSocket)",
      "  management API: /api/v1",
    ]);
    expect(h.served.closed).toBe(1);
  });

  it("waits for the stop signal, and takes the config's own ports by default", async () => {
    const h = await harness();
    const running = runCommand(serverCommand(h.deps), { rawArgs: ["--config", "x.json"] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.served.closed).toBe(0);
    h.abort.abort();
    await running;
    expect(h.served.options[0]).toEqual({
      configPath: join(h.dir, "x.json"),
      log: expect.any(Function),
    });
    expect(h.served.closed).toBe(1);
  });

  it("refuses a bad port", async () => {
    const h = await harness();
    await runCommand(serverCommand(h.deps), { rawArgs: ["--port", "nope"] });
    await runCommand(serverCommand(h.deps), { rawArgs: ["--webhook-port", "99999"] });
    expect(h.io.err).toEqual([
      "error: invalid --port: nope",
      "error: invalid --webhook-port: 99999",
    ]);
  });
});
