import { defineBinding } from "briefkasten";
import { z } from "zod";

/** A tiny adapter for the CLI's tests: one `hook` event and one `echo` action. */
const events = { hook: z.object({ text: z.string() }) };

const definition = {
  id: "fake",
  optionsSchema: z.object({}),
  events,
  create: () => ({
    handleWebhook: () =>
      Promise.resolve({ response: new Response(null, { status: 202 }), events: [] }),
  }),
};

export function fake(secret) {
  return defineBinding({
    id: "fake",
    events,
    options: {},
    secrets: [secret],
    definition,
    actions: {
      echo: {
        inputSchema: z.object({ say: z.string() }),
        run: (input) => Promise.resolve({ target: input.target, said: input.args.say }),
      },
      noop: { inputSchema: z.object({}), run: () => Promise.resolve(undefined) },
    },
  });
}
