import { z } from "zod";
import type { Adapter } from "../adapter";
import type { AdapterView } from "../api-shapes";
import { inputsSchema, optionFields } from "./preset";
import { GenericSpec } from "./schema";

/**
 * What `adapters.list` answers about an adapter: for a preset, everything a form needs to add a
 * source (its docs, setup steps, secret, inputs as JSON Schema, events and samples); for another
 * adapter, what it says of itself.
 */

const GENERATED = { origin: "generated", format: "whsec", label: "Secret" } as const;

/** Where a form says a source's secret comes from, by who makes it. */
const FORM_SECRET = { generated: "either", provider: "provider", none: "none" } as const;

/** A schema as JSON Schema, or none when it cannot be written as one. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { io: "input" });
  } catch {
    return {};
  }
}

export function adapterView(adapter: Adapter<unknown>): AdapterView {
  const { preset } = adapter;
  const samples = (adapter.samples ?? []).map(({ event, title }) => {
    const fixture = preset?.fixtures.find((each) => each.event === event);
    return fixture === undefined
      ? { event, title }
      : { event, title, emits: fixture.expect.event, target: fixture.expect.target };
  });
  const custom = preset?.custom === true;
  return {
    id: adapter.id,
    name: adapter.name ?? adapter.id,
    category: preset?.category ?? "generic",
    docs: preset?.docs ?? "",
    secret: adapter.secret ?? GENERATED,
    inputs: jsonSchemaOf(preset === undefined ? adapter.optionsSchema : inputsSchema(preset)),
    form: {
      description: preset?.description ?? "",
      verification: preset?.verification ?? "",
      secret: FORM_SECRET[(adapter.secret ?? GENERATED).origin],
      options: preset === undefined ? [] : optionFields(preset),
      setup: [...(preset?.setup ?? [])],
    },
    events: Object.keys(adapter.events),
    samples,
    custom,
    ...(custom ? { spec: jsonSchemaOf(GenericSpec) } : {}),
  };
}
