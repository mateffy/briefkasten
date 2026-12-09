/** A dispatcher over the memory stores, for the dispatcher's tests and its parts'. */
import type {
  BriefkastenEvent,
  Delivery,
  DeliveryPolicy,
  MeterEntry,
  Receipts,
  Runtime,
  StoredEvent,
  StreamItem,
  Tenant,
} from "briefkasten";
import { memoryStores } from "../memory";
import { storedEvent, T0 } from "./store-contract";
import { tenant } from "../test-kit";
import { createDispatcher, type Dispatcher } from "../delivery/dispatcher";
import { applyEffects, type Effect } from "../delivery/effects";
import { Connections, type Core, type Live } from "../delivery/run";
import type { OpenDelivery } from "../delivery/store";
import type { PushDeps } from "../delivery/push";

/** How a gateway in a test POSTs to endpoints: nowhere, unless a test gives a fetch. */
export function offlinePush(
  runtime: Runtime,
  more: Partial<Omit<PushDeps, "runtime">> = {},
): PushDeps {
  return {
    fetch: () => Promise.reject(new Error("no network here")),
    runtime,
    mode: () => "personal",
    signing: () => ({ signingKey: null, publicKey: null }),
    userAgent: "briefkasten/test",
    ...more,
  };
}

/** An endpoint that never answers: its request ends only when it is aborted. */
export function hanging(request: Request): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const { signal } = request;
    if (signal.aborted) {
      reject(signal.reason);
    }
    signal.addEventListener("abort", () => {
      reject(signal.reason);
    });
  });
}

/** The first of some rows; a test that expects one fails without. */
export function only<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined) {
    throw new Error("no row");
  }
  return row;
}

export const RECEIPTS: Receipts = {
  timeoutSeconds: 30,
  attempts: 3,
  backoff: { kind: "fixed", initialSeconds: 1, maxSeconds: 60 },
  errors: true,
};

export function subscriber(
  delivery: DeliveryPolicy,
  more: Partial<Tenant["tokens"][string]> = {},
): Tenant["tokens"][string] {
  return {
    scope: "subscribe" as const,
    project: null,
    filters: [],
    tokenSha256: "a".repeat(64),
    createdAt: "",
    delivery,
    endpoint: null,
    ...more,
  };
}

/** An event a connection was sent. */
export type EventItem = Extract<StreamItem, { kind: "event" }>;

/** A dispatcher over the memory stores, a settable clock, and what its effects did. */
export interface Harness {
  readonly clock: { now: number };
  readonly stores: ReturnType<typeof memoryStores>;
  readonly state: { tenant: Tenant | undefined };
  readonly dispatcher: Dispatcher;
  readonly sent: Map<string, StreamItem[]>;
  readonly meters: MeterEntry[];
  readonly wakes: number[];
  readonly logged: string[];
  apply(effects: readonly Effect[]): Promise<void>;
  add(overrides?: Partial<StoredEvent>): Promise<StoredEvent>;
  connect(
    connection: string,
    instance: string,
    options?: { prefetch?: number; wants?: (event: BriefkastenEvent) => boolean },
  ): Promise<void>;
  events(connection: string): EventItem[];
  ids(connection: string): string[];
  deliveryOf(connection: string, index?: number): string;
  receipt(
    instance: string,
    id: string,
    outcome: "done" | "failed",
    extra?: { retryIn?: number; error?: { message: string; stack?: string } },
  ): Promise<void>;
  tick(ms: number): Promise<void>;
  log(eventId: string): Promise<readonly Delivery[]>;
  open(
    states?: readonly ("parked" | "inflight" | "retry" | "dead")[],
  ): Promise<readonly OpenDelivery[]>;
}

export function harness(delivery: DeliveryPolicy, more: Partial<Tenant> = {}): Harness {
  const clock = { now: T0 };
  let counter = 0;
  const random = (size: number): Uint8Array =>
    Uint8Array.from({ length: size }, () => {
      counter += 1;
      return counter % 61;
    });
  const stores = memoryStores();
  const state: { tenant: Tenant | undefined } = {
    tenant: tenant("acme", { tokens: { workers: subscriber(delivery) }, ...more }),
  };
  const logged: string[] = [];
  const dispatcher: Dispatcher = createDispatcher({
    store: stores.delivery,
    events: stores.events,
    runtime: { now: () => clock.now, random },
    tenant: (name) => (name === "acme" ? state.tenant : undefined),
    log: (line) => logged.push(line),
  });
  const sent = new Map<string, StreamItem[]>();
  const meters: MeterEntry[] = [];
  const wakes: number[] = [];
  const apply = (effects: readonly Effect[]): Promise<void> =>
    applyEffects(effects, {
      send: (connection, item) => {
        sent.set(connection, [...(sent.get(connection) ?? []), item]);
      },
      wakeAt: (at) => wakes.push(at),
      record: (name, eventId, each) => stores.events.recordDelivery(name, eventId, each),
      update: (name, eventId, id, patch) => stores.events.updateDelivery(name, eventId, id, patch),
      meter: (entry) => {
        meters.push(entry);
        return Promise.resolve();
      },
    });
  let seq = 0;
  const add = async (overrides: Partial<StoredEvent> = {}): Promise<StoredEvent> => {
    seq += 1;
    const event = storedEvent({ id: `e${String(seq).padStart(3, "0")}`, ...overrides });
    await stores.events.append(event);
    return event;
  };
  const connect = async (
    connection: string,
    instance: string,
    options: { prefetch?: number; wants?: (event: BriefkastenEvent) => boolean } = {},
  ): Promise<void> => {
    await apply(
      await dispatcher.connect({
        connection,
        tenant: "acme",
        subscriber: "workers",
        instance,
        prefetch: options.prefetch ?? null,
        wants: options.wants ?? ((): boolean => true),
      }),
    );
  };
  const events = (connection: string): EventItem[] =>
    (sent.get(connection) ?? []).filter((item): item is EventItem => item.kind === "event");
  const ids = (connection: string): string[] => events(connection).map((item) => item.event.id);
  const deliveryOf = (connection: string, index = -1): string =>
    events(connection).at(index)?.delivery?.id ?? "";
  const receipt = async (
    instance: string,
    id: string,
    outcome: "done" | "failed",
    extra: { retryIn?: number; error?: { message: string; stack?: string } } = {},
  ): Promise<void> => {
    await apply(
      await dispatcher.receive(
        { tenant: "acme", subscriber: "workers", instance },
        { type: "receipts", receipts: [{ delivery: id, outcome, durationMs: 5, ...extra }] },
      ),
    );
  };
  const tick = async (ms: number): Promise<void> => {
    clock.now += ms;
    await apply(await dispatcher.tick());
  };
  const log = (eventId: string): Promise<readonly Delivery[]> =>
    stores.events.deliveries("acme", eventId);
  const open = (
    states?: readonly ("parked" | "inflight" | "retry" | "dead")[],
  ): Promise<readonly OpenDelivery[]> =>
    stores.delivery.list({ tenant: "acme", ...(states === undefined ? {} : { states }) });
  return {
    clock,
    stores,
    state,
    dispatcher,
    sent,
    meters,
    wakes,
    logged,
    apply,
    add,
    connect,
    events,
    ids,
    deliveryOf,
    receipt,
    tick,
    log,
    open,
  };
}

export const ONE = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: null,
  receipts: null,
} satisfies DeliveryPolicy;
export const ONE_RECEIPTS = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: 1,
  receipts: RECEIPTS,
} satisfies DeliveryPolicy;
export const STICKY = {
  mode: "one",
  strategy: { kind: "sticky", key: "{target}" },
  prefetch: 5,
  receipts: RECEIPTS,
} satisfies DeliveryPolicy;
export const ALL_RECEIPTS = { mode: "all", receipts: RECEIPTS } satisfies DeliveryPolicy;

/** An open delivery of `workers` at acme, in flight for instance `a` unless said otherwise. */
export function openRow(overrides: Partial<OpenDelivery> = {}): OpenDelivery {
  return {
    id: "dl_row",
    tenant: "acme",
    subscriber: "workers",
    eventId: "e001",
    instance: "a",
    state: "inflight",
    attempt: 1,
    stickyKey: null,
    leaseUntil: T0 + 30_000,
    notBefore: null,
    goneSince: null,
    lastError: null,
    updated: T0,
    past: [],
    redelivery: false,
    ...overrides,
  };
}

/** The parts' shared state over a harness's stores, its tenant, and fresh connections. */
export function coreOf(h: Harness): Core {
  let next = 0;
  return {
    store: h.stores.delivery,
    events: h.stores.events,
    runtime: { now: () => h.clock.now, random: (size) => new Uint8Array(size) },
    tenant: (name) => (name === "acme" ? h.state.tenant : undefined),
    connections: new Connections(),
    newId: () => {
      next += 1;
      return `dl_${next}`;
    },
  };
}

/** A live connection of `workers` at acme. */
export function liveOf(connection: string, instance: string): Live {
  return {
    connection,
    tenant: "acme",
    subscriber: "workers",
    instance,
    prefetch: null,
    wants: () => true,
    connectedAt: T0,
    lastReceiptAt: null,
    sent: new Set(),
  };
}
