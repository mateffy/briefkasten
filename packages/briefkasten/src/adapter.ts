import type { z } from "zod";
import { ConfigError } from "./errors";

/**
 * The adapter contract. Each adapter is a small package (`@briefkasten/adapter-github`) that
 * declares how to turn a provider's raw webhook into normalised briefkasten events, and may offer
 * typed *actions* (post, comment, dispatch) for consumer code.
 *
 * A package exports its definition as `adapter`, so a JSON config can name it by id
 * (`"adapter": "github"`), and a builder (`github({ ... })`) that a TypeScript config uses for
 * typed options and events. A source (one configured sender) is an adapter, its options and
 * its secret; the secret reaches the instance through its context, never through the options,
 * so the gateway can generate, rotate and keep it the same way for every adapter.
 */

/** A zod schema that knows how to turn raw input into typed options. */
export type OptionsSchema<Options> = z.ZodType<Options>;

/**
 * The options of an adapter that needs none beside its secret (`z.object({})` parses into it).
 * A builder takes `NoOptions & { secret }`; `z.infer` of an empty object would forbid the secret.
 */
export type NoOptions = Readonly<Record<never, never>>;

/**
 * Per-event body schemas. The table drives the SDK's typed event hooks and what `emit` accepts.
 */
export interface EventsTable {
  readonly [event: string]: z.ZodType;
}

export interface Adapter<Options> {
  readonly id: string;
  /** The provider's name for people, e.g. `GitHub` (default: the id). */
  readonly name?: string;
  /**
   * Example deliveries, for `briefkasten source test`: each signed the way the provider signs,
   * so it goes through `handleWebhook` like a real one.
   */
  readonly samples?: readonly AdapterSample[];
  /** Validated when a source is configured; the type flows through the config SDK. */
  readonly optionsSchema: OptionsSchema<Options>;
  /** The events it emits. */
  readonly events: EventsTable;
  /** Short human description of the target grammar, for docs and help. */
  readonly targetDescription?: string;
  /** Set when the adapter can emit event names beyond its declared table. */
  readonly arbitraryEvents?: boolean;
  create(options: Options, context: AdapterContext): AdapterInstance;
}

/** One example delivery of an adapter. */
export interface AdapterSample {
  /** How a person names it, e.g. `pull_request.opened`. */
  readonly event: string;
  readonly title: string;
  /** The delivery as the provider posts it, signed with the source's secret. */
  delivery(context: SampleContext): Promise<SampleDelivery> | SampleDelivery;
}

export interface SampleContext {
  /** The source's secret. */
  readonly secret: string;
  /** Epoch milliseconds. */
  readonly now: number;
  /** A unique id for the delivery (the provider's delivery id header). */
  readonly id: string;
}

export interface SampleDelivery {
  readonly headers: Readonly<Record<string, string>>;
  /** The raw body, exactly as signed. */
  readonly body: string;
}

/** The sample a person asked for, else the adapter's first; nothing when there is none. */
export function sampleOf(
  adapter: Adapter<unknown>,
  event: string | undefined,
): AdapterSample | undefined {
  const samples = adapter.samples ?? [];
  return event === undefined ? samples[0] : samples.find((sample) => sample.event === event);
}

/** Where an instance is mounted. */
export interface AdapterContext {
  readonly tenant: string;
  readonly project: string;
  /** The source's name. */
  readonly source: string;
  /** The secret deliveries are verified with (a signing secret, a shared token). */
  readonly secret: string;
}

export interface StartContext {
  /** The source's name. */
  readonly source: string;
  /** The URL providers post this source's deliveries to, when the instance has a public URL. */
  readonly hookUrl?: string;
}

/** What the gateway knows about a delivery beyond the request. */
export interface DeliveryContext {
  /** The path after the source's hook path, e.g. `ci/main` for `/hooks/ci/main`. */
  readonly rest: string;
}

export interface NewEvent {
  readonly event: string;
  readonly target: string;
  readonly body: Record<string, unknown>;
}

export interface WebhookResult {
  readonly response: Response;
  readonly events: readonly NewEvent[];
}

export interface AdapterInstance {
  /**
   * Verify the provider signature, parse the payload, and return the HTTP response plus zero or
   * more events to publish. A 401 or 403 response is a failed verification.
   */
  handleWebhook(request: Request, delivery: DeliveryContext): Promise<WebhookResult>;
  /** Typed operations consumers can invoke via the SDK's `adapters.<id>`. */
  readonly actions?: Readonly<Record<string, Action>>;
  /** Long-lived forwarders (Discord gateway, polling). */
  readonly bridges?: readonly Bridge[];
  /**
   * Idempotent startup provisioning (e.g. register the provider's webhooks). Run when the
   * gateway starts and when the source is created; failures are logged, never fatal.
   */
  readonly start?: (context: StartContext) => Promise<void>;
}

export interface ActionInput {
  /** Target address, e.g. "octo/repo" or "C123:main". Opaque to core. */
  readonly target: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * Runtime handle for one adapter's actions. Handlers receive these through their context;
 * `names` lists the available actions.
 */
export interface ActionCaller {
  call(
    name: string,
    input: { readonly target: string; readonly args?: Readonly<Record<string, unknown>> },
  ): Promise<unknown>;
  readonly names: readonly string[];
}

export interface Action {
  /** Zod schema for action arguments; used to validate and type the call. */
  readonly inputSchema: z.ZodType;
  run(input: ActionInput): Promise<unknown>;
}

export interface Bridge {
  readonly name: string;
  run(signal: AbortSignal, log: (message: string) => void): Promise<void>;
}

/**
 * A configured source in a TypeScript config, as an adapter builder returns it
 * (`github({ secret, ... })`): the literal adapter id (for the typed sources map), the
 * definition, the typed event table, the options, the secret, and the actions.
 */
export interface AdapterBinding<Id extends string, TEvents extends EventsTable> {
  readonly id: Id;
  readonly events: TEvents;
  readonly options: Readonly<Record<string, unknown>>;
  readonly secret: string;
  readonly definition: Adapter<unknown>;
  readonly actions: Readonly<Record<string, Action>>;
}

export interface DefineBindingInput<Id extends string, TEvents extends EventsTable> {
  readonly id: Id;
  readonly events: TEvents;
  readonly options: Readonly<Record<string, unknown>>;
  /** Unset (an environment variable nobody set) is refused when the source is declared. */
  readonly secret: string | undefined;
  readonly definition: Adapter<unknown>;
  readonly actions?: Readonly<Record<string, Action>>;
}

/**
 * Declares a configured source. Adapter packages call this from their builders so the SDK can
 * infer the typed event surface.
 */
export function defineBinding<const Id extends string, const TEvents extends EventsTable>(
  input: DefineBindingInput<Id, TEvents>,
): AdapterBinding<Id, TEvents> {
  if (input.secret === undefined || input.secret === "") {
    throw new ConfigError(
      `the ${input.id} source needs a secret: is its environment variable set?`,
    );
  }
  return {
    id: input.id,
    events: input.events,
    options: input.options,
    secret: input.secret,
    definition: input.definition,
    actions: input.actions ?? {},
  };
}
