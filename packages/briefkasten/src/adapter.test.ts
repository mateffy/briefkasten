import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineBinding, sampleOf, type Adapter, type AdapterSample } from "./adapter";

const definition: Adapter<{ readonly token: string }> = {
  id: "fake",
  optionsSchema: z.object({ token: z.string() }),
  events: { push: z.object({ x: z.string() }) },
  create: () => ({
    handleWebhook: () => Promise.resolve({ response: new Response(), events: [] }),
  }),
};

describe("defineBinding", () => {
  it("keeps the id, events, options, secrets and definition", () => {
    const binding = defineBinding({
      id: "fake",
      events: definition.events,
      options: { token: "t" },
      secrets: ["s3cret", { value: "old-one", expiresAt: "2026-12-07T00:00:00.000Z" }],
      definition,
    });
    expect(binding.id).toBe("fake");
    expect(binding.events).toBe(definition.events);
    expect(binding.options).toEqual({ token: "t" });
    expect(binding.secrets).toEqual([
      { value: "s3cret", expiresAt: null },
      { value: "old-one", expiresAt: "2026-12-07T00:00:00.000Z" },
    ]);
    expect(binding.definition).toBe(definition);
  });

  it("refuses a source without a secret, as an unset environment variable gives it", () => {
    for (const secret of [undefined, "", { value: undefined, expiresAt: "2026-12-07T00:00:00Z" }]) {
      expect(() =>
        defineBinding({
          id: "fake",
          events: definition.events,
          options: {},
          secrets: [secret],
          definition,
        }),
      ).toThrow("the fake source needs a secret: is its environment variable set?");
    }
    expect(() =>
      defineBinding({
        id: "fake",
        events: definition.events,
        options: {},
        secrets: [],
        definition,
      }),
    ).toThrow('the fake source needs a secret: give it secrets: [env("…")]');
  });

  it("defaults actions to an empty record and keeps given ones", () => {
    const bare = defineBinding({
      id: "fake",
      events: definition.events,
      options: {},
      secrets: ["s"],
      definition,
    });
    expect(bare.actions).toEqual({});
    const action = { inputSchema: z.object({}), run: () => Promise.resolve(1) };
    const withActions = defineBinding({
      id: "fake",
      events: definition.events,
      options: {},
      secrets: ["s"],
      definition,
      actions: { ping: action },
    });
    expect(withActions.actions).toEqual({ ping: action });
  });
});

function sample(event: string): AdapterSample {
  return { event, title: event, delivery: () => ({ headers: {}, body: "{}" }) };
}

describe("sampleOf", () => {
  const withSamples: Adapter<{ readonly token: string }> = {
    ...definition,
    samples: [sample("push"), sample("pull_request.opened")],
  };

  it("answers the named sample, else the first, else nothing", () => {
    expect(sampleOf(withSamples, "pull_request.opened")?.event).toBe("pull_request.opened");
    expect(sampleOf(withSamples, undefined)?.event).toBe("push");
    expect(sampleOf(withSamples, "nope")).toBeUndefined();
    expect(sampleOf(definition, undefined)).toBeUndefined();
  });
});
