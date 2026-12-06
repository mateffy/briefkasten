import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { actionCommand } from "./action-command";
import { harness } from "./test-kit";

const LISTENERS = new URL("../fixtures/listeners.config.mjs", import.meta.url).pathname;

describe("action", () => {
  it("invokes an adapter action and prints its result", async () => {
    const h = await harness();
    await runCommand(actionCommand(h.deps), {
      rawArgs: [
        "fake",
        "echo",
        "--address",
        "o/r",
        "--args",
        '{"say":"hi"}',
        "--config",
        LISTENERS,
      ],
    });
    await runCommand(actionCommand(h.deps), {
      rawArgs: ["fake", "noop", "--address", "o/r", "--config", LISTENERS],
    });
    expect(h.io.out).toEqual([
      JSON.stringify({ ok: true, result: { target: "o/r", said: "hi" } }),
      JSON.stringify({ ok: true, result: null }),
    ]);
  });

  it("names what is missing", async () => {
    const h = await harness();
    await runCommand(actionCommand(h.deps), { rawArgs: ["fake", "echo"] });
    expect(JSON.parse(h.io.out[0] ?? "")).toEqual({
      error: { code: "bad_request", message: "missing --address" },
    });
  });

  it("names the adapters it has when asked for another", async () => {
    const h = await harness();
    await runCommand(actionCommand(h.deps), {
      rawArgs: ["github", "x", "--address", "o/r", "--config", LISTENERS],
    });
    expect(JSON.parse(h.io.out[0] ?? "")).toEqual({
      error: { code: "error", message: 'no actions for adapter "github" (have: fake)' },
    });
  });
});
