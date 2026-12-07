import { z } from "zod";
import {
  defineBinding,
  type Action,
  type Adapter,
  type AdapterBinding,
  type AdapterContext,
  type AdapterInstance,
  type AdapterSample,
  type EventsTable,
  type SampleDelivery,
  type SecretDescriptor,
  type StartContext,
} from "../adapter";
import type { OptionField } from "../api-shapes";
import type { SecretInput } from "../secrets";
import {
  builtSample,
  flattenBuilders,
  type BuilderTree,
  type DeliveryBuilder,
  type WebhookDelivery,
} from "../send";
import { SpecInstance, type Checks, type Refine } from "./engine";
import { GenericSpec, type GenericSpecInput } from "./schema";
import { UnsignableError, signerOf } from "./signer";
import { jsonText } from "./template";

/**
 * Presets: an adapter as data. A preset is the spec with a provider's values, the inputs a person
 * enters, setup help, the events it knows, and fixtures (payloads, signed at test time). It
 * becomes an ordinary {@link Adapter} through {@link presetAdapter}, so the registry, the API,
 * routing and the SDK treat it like any other. Code is for the few providers that need more, and
 * goes through one door: `presetAdapter(preset, { options, actions, start, refine })`.
 */

export type PresetCategory =
  | "code"
  | "ci-deploy"
  | "project"
  | "chat"
  | "email"
  | "payments"
  | "identity"
  | "monitoring"
  | "data"
  | "forms"
  | "generic";

/**
 * A value a person enters for a source (a public key, a username), with the hints a form needs:
 * the same fields as the API's `OptionField`, less its `key` (the input's name).
 */
export type PresetInput = DistributiveOmit<OptionField, "key" | "advanced"> & {
  readonly advanced?: boolean;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A delivery of the provider, as it posts it, and what it becomes. */
export interface Fixture {
  /** The provider's name of the event: a builder's name. */
  readonly event: string;
  readonly title: string;
  /** Headers besides the signature (its event, its id). */
  readonly headers?: Readonly<Record<string, string>>;
  readonly payload: Readonly<Record<string, unknown>>;
  /** What the delivery becomes. */
  readonly expect: { readonly event: string; readonly target: string; readonly dedupe?: string };
}

/** A delivery the provider published as a test vector: our verifier must agree with it. */
export interface Vector {
  readonly title: string;
  readonly secret: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** When it is checked, epoch ms (within its tolerance). */
  readonly now: number;
  readonly valid: boolean;
}

export interface Preset<Id extends string = string, Events extends EventsTable = EventsTable> {
  /** The adapter id a source names, e.g. `stripe`. */
  readonly id: Id;
  readonly name: string;
  readonly category: PresetCategory;
  /** One line on what it is for. */
  readonly description: string;
  /** How a delivery proves it came from the sender. */
  readonly verification: string;
  /** The provider's docs on how it signs. */
  readonly docs: string;
  /** The steps to set the provider up, for the UI and the CLI. */
  readonly setup: readonly string[];
  readonly secret: SecretDescriptor;
  readonly inputs: Readonly<Record<string, PresetInput>>;
  readonly spec: GenericSpecInput;
  /** The events it publishes, by name (or name before the action), with their bodies' schemas. */
  readonly events: Events;
  /** What its deliveries and payloads must look like. */
  readonly checks?: Checks;
  readonly targetDescription?: string;
  /** The generic adapter: the spec is the person's to write (`overrides`). */
  readonly custom?: boolean;
  readonly fixtures: readonly Fixture[];
  readonly vectors?: readonly Vector[];
}

/** A preset, with its id and event table kept literal for the typed sources map. */
export function definePreset<const Id extends string, Events extends EventsTable = EventsTable>(
  preset: Preset<Id, Events>,
): Preset<Id, Events> {
  return preset;
}

/** Events whose bodies are any JSON object, by name: a preset's table when it has no schemas. */
export function eventTable(
  names: readonly string[],
): Readonly<Record<string, z.ZodRecord<z.ZodString, z.ZodUnknown>>> {
  const table: Record<string, z.ZodRecord<z.ZodString, z.ZodUnknown>> = {};
  for (const name of names) {
    table[name] = z.record(z.string(), z.unknown());
  }
  return table;
}

/** A source's options: the preset's inputs, `overrides` of its spec, and its code's own. */
export type PresetOptions = Readonly<Record<string, unknown>>;

/** What a provider's code adds to its preset: options, actions, startup, and a refine step. */
export interface Extensions {
  /** Options beyond the preset's inputs (GitHub's `auth`, `repos`), checked with the inputs. */
  readonly options?: z.ZodType;
  readonly actions?: (
    options: PresetOptions,
    context: AdapterContext,
  ) => Readonly<Record<string, Action>>;
  readonly start?: (
    options: PresetOptions,
    context: AdapterContext,
  ) => (start: StartContext) => Promise<void>;
  /** Rewrites or drops each event the spec made. */
  readonly refine?: (options: PresetOptions, context: AdapterContext) => Refine;
  /** Builders of its own, instead of the fixtures' (with its typed fields). */
  readonly deliveries?: BuilderTree;
  /** Samples of its own, instead of the builders'. */
  readonly samples?: readonly AdapterSample[];
}

export interface PresetAdapter<
  Id extends string = string,
  Events extends EventsTable = EventsTable,
> extends Adapter<PresetOptions> {
  readonly id: Id;
  readonly events: Events;
  readonly preset: Preset<Id, Events>;
  /** The builders `briefkasten send` and a test post: one per fixture, or the code's own. */
  readonly deliveries: BuilderTree;
}

/** The schema of one input, by its kind. */
function inputSchema(input: PresetInput): z.ZodType {
  switch (input.kind) {
    case "text": {
      const text = z.string().min(1);
      const long = input.maxLength === undefined ? text : text.max(input.maxLength);
      return input.pattern === undefined ? long : long.regex(new RegExp(`^(?:${input.pattern})$`));
    }
    case "secret":
      return z.string().min(input.minLength);
    case "select": {
      return z.enum(input.choices.map((choice) => choice.value));
    }
    case "number": {
      const number = z.number();
      const above = input.min === undefined ? number : number.min(input.min);
      return input.max === undefined ? above : above.max(input.max);
    }
  }
  return z.boolean();
}

/**
 * The schema of a preset's inputs, for the options and, as JSON Schema, for the API. An input
 * shown only while another has a value (`when`) is optional here; the form checks it in place.
 */
export function inputsSchema(preset: Preset): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, input] of Object.entries(preset.inputs)) {
    const field = inputSchema(input).describe(input.help ?? input.label);
    shape[name] = input.required && input.when === undefined ? field : field.optional();
  }
  return z.object(shape);
}

/** A preset's inputs as the form's fields, in order. */
export function optionFields(preset: Preset): OptionField[] {
  return Object.entries(preset.inputs).map(([key, input]) => ({
    ...input,
    key,
    advanced: input.advanced ?? false,
  }));
}

/** A preset's builders: one per fixture, signed by its spec's signer; none when it cannot sign. */
export function fixtureBuilders(preset: Preset): BuilderTree {
  let signer: ReturnType<typeof signerOf>;
  try {
    signer = signerOf(preset.spec);
  } catch (error) {
    if (error instanceof UnsignableError) {
      return {};
    }
    throw error;
  }
  const tree: Record<string, DeliveryBuilder> = {};
  for (const fixture of preset.fixtures) {
    tree[fixture.event] = (): WebhookDelivery => ({
      adapter: preset.id,
      event: fixture.expect.event,
      payload: fixture.payload,
      sign: (payload, context): Promise<SampleDelivery> =>
        signer(payload, context, fixture.headers),
    });
  }
  return tree;
}

/** The inputs a source has, as text for templates (`{input:…}`). */
function inputsOf(
  preset: Preset,
  options: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const name of Object.keys(preset.inputs)) {
    const value = options[name];
    if (value !== undefined) {
      inputs[name] = jsonText(value);
    }
  }
  return inputs;
}

const Overrides = z.object({ overrides: z.record(z.string(), z.unknown()).optional() });

/** A preset as an adapter, with a provider's code when it needs some. */
export function presetAdapter<Id extends string, Events extends EventsTable>(
  preset: Preset<Id, Events>,
  extensions: Extensions = {},
): PresetAdapter<Id, Events> {
  // Loose: the code's own options pass through to it.
  const base = inputsSchema(preset).extend(Overrides.shape).loose();
  const extra = extensions.options;
  const optionsSchema = base.superRefine((value, context) => {
    for (const issue of extra?.safeParse(value).error?.issues ?? []) {
      context.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  });
  const deliveries = extensions.deliveries ?? fixtureBuilders(preset);
  const samples =
    extensions.samples ??
    [...flattenBuilders(deliveries)].map(([event, build]) =>
      builtSample(
        event,
        preset.fixtures.find((each) => each.event === event)?.title ?? event,
        build,
      ),
    );
  return {
    id: preset.id,
    name: preset.name,
    preset,
    deliveries,
    samples,
    optionsSchema,
    events: preset.events,
    ...(preset.targetDescription === undefined
      ? {}
      : { targetDescription: preset.targetDescription }),
    ...(preset.custom === true ? { arbitraryEvents: true } : {}),
    secret: preset.secret,
    create: (options, context): AdapterInstance => {
      const overrides = Overrides.parse(options).overrides ?? {};
      const engine = new SpecInstance({
        name: preset.name,
        spec: GenericSpec.parse({ ...preset.spec, ...overrides }),
        secrets: context.secrets,
        inputs: inputsOf(preset, options),
        ...(context.now === undefined ? {} : { now: context.now }),
        ...(preset.checks === undefined ? {} : { checks: preset.checks }),
        ...(extensions.refine === undefined ? {} : { refine: extensions.refine(options, context) }),
      });
      return {
        handleWebhook: (request, delivery) => engine.handleWebhook(request, delivery),
        ...(extensions.actions === undefined
          ? {}
          : { actions: extensions.actions(options, context) }),
        ...(extensions.start === undefined ? {} : { start: extensions.start(options, context) }),
      };
    },
  };
}

/**
 * The builder of a preset's source for a TypeScript config (`stripe({ secrets: [env("…")] })`),
 * with its typed delivery builders (`stripe.events["invoice.paid"]()`): the adapter's, or the
 * code's own tree, typed as the code wrote it.
 */
export function presetBuilder<
  Id extends string,
  Events extends EventsTable,
  Tree extends BuilderTree,
>(
  adapter: PresetAdapter<Id, Events>,
  deliveries: Tree,
): ((
  input: PresetOptions & { readonly secrets: readonly SecretInput[] },
) => AdapterBinding<Id, Events>) & { readonly events: Tree } {
  return Object.assign(
    (
      input: PresetOptions & { readonly secrets: readonly SecretInput[] },
    ): AdapterBinding<Id, Events> => {
      const { secrets, ...options } = input;
      return defineBinding({
        id: adapter.id,
        events: adapter.events,
        options,
        secrets,
        definition: adapter,
      });
    },
    { events: deliveries },
  );
}
