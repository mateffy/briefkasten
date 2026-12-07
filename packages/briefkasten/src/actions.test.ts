import { describe, expect, it } from "vitest";
import { z } from "zod";
import { actionCallers } from "./actions";
import { defineBinding, type Action } from "./adapter";

function bindings(id = "fake", extra: Record<string, Action> = {}) {
  const touch = defineBinding({
    id,
    events: { push: z.object({}) },
    options: {},
    secrets: ["s"],
    definition: {
      id: "fake",
      optionsSchema: z.object({}),
      events: {},
      create: () => ({
        handleWebhook: () => Promise.resolve({ response: new Response(), events: [] }),
      }),
    },
    actions: {
      touch: {
        inputSchema: z.object({ who: z.string() }),
        run: (input) => Promise.resolve({ touched: input.args, target: input.target }),
      },
      ping: {
        inputSchema: z.object({}),
        run: () => Promise.resolve({ pong: true }),
      },
      ...extra,
    },
  });
  return [touch];
}

/** A binding of `id` that declares no actions. */
function bare(id: string) {
  return defineBinding({
    id,
    events: {},
    options: {},
    secrets: ["s"],
    definition: {
      id,
      optionsSchema: z.object({}),
      events: {},
      create: () => ({
        handleWebhook: () => Promise.resolve({ response: new Response(), events: [] }),
      }),
    },
    actions: {},
  });
}

describe("actionCallers", () => {
  it("exposes one caller per source with its action names", () => {
    const callers = actionCallers(bindings());
    const fake = callers["fake"];
    expect(Object.keys(callers)).toEqual(["fake"]);
    expect(fake?.names).toEqual(["touch", "ping"]);
  });

  it("runs an action with a validated target and args", async () => {
    const callers = actionCallers(bindings());
    const result = await callers["fake"]?.call("touch", {
      target: "octo/app",
      args: { who: "alice" },
    });
    expect(result).toEqual({ touched: { who: "alice" }, target: "octo/app" });
  });

  it("defaults missing args to an empty record", async () => {
    const callers = actionCallers(bindings());
    await expect(callers["fake"]?.call("ping", { target: "octo/app" })).resolves.toEqual({
      pong: true,
    });
    await expect(callers["fake"]?.call("touch", { target: "octo/app" })).rejects.toThrowError(
      /invalid arguments for action "touch"/,
    );
  });

  it("rejects unknown actions with the available names", async () => {
    const callers = actionCallers(bindings());
    await expect(callers["fake"]?.call("nope", { target: "x" })).rejects.toThrowError(
      /unknown action "nope" for source "fake" \(have: touch, ping\)/,
    );
  });

  it("rejects args that fail the action schema", async () => {
    const callers = actionCallers(bindings());
    await expect(
      callers["fake"]?.call("touch", { target: "x", args: { who: 42 } }),
    ).rejects.toThrowError(/invalid arguments for action "touch"/);
  });

  it("returns an empty record when there are no bindings", () => {
    expect(actionCallers([])).toEqual({});
    expect(actionCallers(bindings())["other"]).toBeUndefined();
  });

  it("gathers a source's actions from all its bindings, and keeps each source's apart", async () => {
    const extra: Action = { inputSchema: z.object({}), run: () => Promise.resolve("extra") };
    const callers = actionCallers([...bindings(), bare("quiet"), ...bindings("fake", { extra })]);
    expect(Object.keys(callers)).toEqual(["fake", "quiet"]);
    expect(callers["fake"]?.names).toEqual(["touch", "ping", "extra"]);
    await expect(callers["fake"]?.call("extra", { target: "x" })).resolves.toBe("extra");
    await expect(callers["quiet"]?.call("touch", { target: "x" })).rejects.toThrowError(
      'unknown action "touch" for source "quiet" (have: none)',
    );
  });
});
