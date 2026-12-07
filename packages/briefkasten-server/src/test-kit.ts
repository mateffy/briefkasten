import { adapterRegistry } from "@briefkasten/presets";
import {
  ALL_DELIVERY,
  DEFAULT_DELIVERY,
  applyMutation,
  parseDocument,
  settingsOf,
  sha256Hex,
  tenantOfDesired,
  type Adapter,
  type ConfigSource,
  type Limits,
  type Mailer,
  type MailMessage,
  type Settings,
  type Tenant,
  type TenantAdmin,
  type Token,
} from "briefkasten";
import { z } from "zod";
import { createGateway, type Gateway, type GatewayDeps } from "./gateway";
import { memoryStores } from "./memory";

/**
 * A gateway in memory for the server's tests: a fake adapter, a config source held in memory, the
 * memory stores, a clock the test moves and randomness that counts up. No network, no files.
 */

export const NOW = Date.parse("2026-12-03T10:00:30.000Z");

/** Deterministic bytes: each call's bytes are the call's number, so ids and tokens differ. */
export function countingRandom(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return new Uint8Array(size).fill(call % 256);
  };
}

export const EchoOptions = z.object({ label: z.string().optional() });

/**
 * The `echo` adapter: a delivery is verified by `x-signature` equal to one of the source's
 * secrets, and its JSON body `{ event, target, body, dedupe? }` (or a list of them) becomes the
 * events. `x-status` makes
 * it answer that status instead; `x-throw` makes it throw. Its start records each call.
 */
export function echoAdapter(started: string[] = []): Adapter<z.infer<typeof EchoOptions>> {
  return {
    id: "echo",
    name: "Echo",
    optionsSchema: EchoOptions,
    events: { ping: z.object({ n: z.number() }) },
    samples: [
      {
        event: "ping",
        title: "A ping",
        delivery: (context) => ({
          headers: { "content-type": "application/json", "x-signature": context.secret },
          // A fixed delivery id, as a preset's fixture has (Stripe's `evt_…`).
          body: JSON.stringify({
            event: "ping",
            target: "sample",
            body: { n: 1, id: context.id },
            dedupe: { id: "sample-1", ttlSeconds: 60 },
          }),
        }),
      },
      {
        event: "nothing",
        title: "A delivery that makes no event",
        delivery: (context) => ({ headers: { "x-signature": context.secret }, body: "[]" }),
      },
    ],
    create: (_options, context) => ({
      async handleWebhook(request, where) {
        if (request.headers.get("x-throw") !== null) {
          throw new Error("the adapter broke");
        }
        const status = Number(request.headers.get("x-status") ?? "202");
        if (!context.secrets.includes(request.headers.get("x-signature") ?? "")) {
          return { response: new Response("bad\nsignature", { status: 401 }), events: [] };
        }
        const raw: unknown = JSON.parse(await request.text());
        const list: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
        const events = list.map((each) => {
          const parsed = z
            .object({
              event: z.string(),
              target: z.string(),
              body: z.record(z.string(), z.unknown()).default({}),
              dedupe: z.object({ id: z.string(), ttlSeconds: z.number() }).optional(),
            })
            .parse(each);
          const { dedupe, ...event } = parsed;
          return {
            ...event,
            body: { ...parsed.body, ...(where.rest === "" ? {} : { rest: where.rest }) },
            ...(dedupe === undefined ? {} : { dedupe }),
          };
        });
        return { response: new Response("{}", { status }), events };
      },
      start: (start) => {
        started.push(`${context.source}:${start.hookUrl ?? "-"}`);
        return context.source === "broken"
          ? Promise.reject(new Error("no provider"))
          : Promise.resolve();
      },
    }),
  };
}

/** An adapter that accepts any event name and has no samples. */
export const loose: Adapter<unknown> = {
  id: "loose",
  optionsSchema: z.unknown(),
  events: {},
  arbitraryEvents: true,
  create: () => ({
    handleWebhook: () => Promise.resolve({ response: new Response("{}"), events: [] }),
  }),
};

/** Settings from a config document (`mode` and the rest), secrets given as values. */
export function settingsFor(document: Record<string, unknown>): Promise<Settings> {
  return settingsOf(parseDocument(document, "test"), (value) =>
    Promise.resolve(typeof value === "string" ? value : "resolved"),
  );
}

export const UNLIMITED: Limits = {
  eventsPerMonth: null,
  sources: null,
  subscribers: null,
  retentionDays: 3,
  ratePerSourcePerMinute: null,
  overLimit: "refuse",
  delivery: ALL_DELIVERY,
};

/** A kept token for `token`, hashed as the gateway keeps it. */
export async function tokenFor(
  token: string,
  scope: Token["scope"],
  more: Partial<Pick<Token, "project" | "filters" | "delivery">> = {},
): Promise<Token> {
  return {
    scope,
    project: more.project ?? null,
    filters: more.filters ?? [],
    tokenSha256: await sha256Hex(token),
    createdAt: "2026-12-01T00:00:00.000Z",
    delivery: more.delivery ?? (scope === "subscribe" ? DEFAULT_DELIVERY : null),
  };
}

export function tenant(name: string, more: Partial<Tenant> = {}): Tenant {
  return {
    name,
    status: "active",
    plan: "free",
    limits: UNLIMITED,
    version: 1,
    owners: [],
    projects: {},
    tokens: {},
    ...more,
  };
}

/** A config source in memory: the tenants change through mutations and, in `multi`, the admin. */
export function memoryConfig(
  settings: Settings,
  initial: readonly Tenant[],
): ConfigSource & {
  readonly tenantsNow: () => readonly Tenant[];
} {
  const tenants = new Map(initial.map((each) => [each.name, each]));
  const admin: TenantAdmin = {
    create: (created) => {
      tenants.set(created.name, created);
      return Promise.resolve();
    },
    update: (name, patch) => {
      const found = tenants.get(name);
      if (found !== undefined) {
        tenants.set(name, { ...found, ...patch, version: found.version + 1 });
      }
      return Promise.resolve();
    },
    delete: (name) => {
      tenants.delete(name);
      return Promise.resolve();
    },
    replace: (config) => {
      const replaced = tenantOfDesired(config);
      tenants.set(replaced.name, replaced);
      return Promise.resolve(replaced.version);
    },
  };
  return {
    load: () => Promise.resolve({ settings, tenants: [...tenants.values()] }),
    readOnly: () => Promise.resolve(undefined),
    apply: (name, mutation) => {
      const found = tenants.get(name);
      if (found !== undefined) {
        const shape = applyMutation(found, mutation, {
          secret: (value) => value,
          token: (token) => token,
          delivery: (token, policy) => ({ ...token, delivery: policy }),
        });
        tenants.set(name, { ...found, ...shape, version: found.version + 1 });
      }
      return Promise.resolve();
    },
    ...(settings.mode === "multi" ? { tenants: admin } : {}),
    tenantsNow: () => [...tenants.values()],
  };
}

/** A mailer that keeps what it sends. */
export function outbox(): Mailer & { readonly sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    name: "outbox",
    sent,
    send: (message) => {
      sent.push(message);
      return Promise.resolve({ id: `m${sent.length}` });
    },
  };
}

export interface World {
  readonly gateway: Gateway;
  readonly store: ReturnType<typeof memoryStores>["events"];
  readonly kv: ReturnType<typeof memoryStores>["kv"];
  readonly delivery: ReturnType<typeof memoryStores>["delivery"];
  readonly config: ReturnType<typeof memoryConfig>;
  readonly logs: string[];
  readonly started: string[];
  readonly clock: { now: number };
  /** Calls the gateway's HTTP handler. */
  http(
    method: string,
    path: string,
    options?: {
      readonly token?: string;
      readonly tenant?: string;
      readonly body?: unknown;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<Response>;
}

export interface WorldOptions {
  readonly document: Record<string, unknown>;
  readonly tenants: readonly Tenant[];
  readonly adapters?: readonly Adapter<unknown>[];
  readonly deps?: Partial<GatewayDeps>;
}

export async function world(options: WorldOptions): Promise<World> {
  const settings = await settingsFor(options.document);
  const config = memoryConfig(settings, options.tenants);
  const clock = { now: NOW };
  const { events, kv, delivery: deliveryStore } = memoryStores({ now: () => clock.now });
  const logs: string[] = [];
  const started: string[] = [];
  const gateway = await createGateway({
    config,
    store: events,
    kv,
    delivery: deliveryStore,
    adapters: adapterRegistry(options.adapters ?? [echoAdapter(started), loose]),
    runtime: { now: () => clock.now, random: countingRandom() },
    log: (line) => logs.push(line),
    ...options.deps,
  });
  return {
    gateway,
    store: events,
    kv,
    delivery: deliveryStore,
    config,
    logs,
    started,
    clock,
    http: (method, path, more = {}) => {
      const headers = new Headers(more.headers);
      if (more.token !== undefined) {
        headers.set("authorization", `Bearer ${more.token}`);
      }
      if (more.tenant !== undefined) {
        headers.set("briefkasten-tenant", more.tenant);
      }
      const body =
        more.body === undefined
          ? undefined
          : typeof more.body === "string"
            ? more.body
            : JSON.stringify(more.body);
      return gateway.fetch(
        new Request(`http://gateway.test${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        }),
      );
    },
  };
}

/** A personal instance: one tenant, a project `web` with an `echo` source `hook`, two tokens. */
export async function personal(more: Partial<WorldOptions> = {}): Promise<World> {
  return world({
    document: {
      mode: "personal",
      server: { port: 3000, publicUrl: "https://hooks.example.com" },
      ...more.document,
    },
    tenants: more.tenants ?? [
      tenant("default", {
        projects: {
          web: {
            sources: {
              hook: {
                adapter: "echo",
                options: {},
                secrets: [{ value: "s3cret", expiresAt: null }],
              },
            },
            routes: [],
          },
        },
        tokens: {
          admin: await tokenFor("manage-token", "manage"),
          watcher: await tokenFor("sub-token", "subscribe"),
        },
      }),
    ],
    ...(more.adapters === undefined ? {} : { adapters: more.adapters }),
    ...(more.deps === undefined ? {} : { deps: more.deps }),
  });
}

/** A multi instance with an admin token and the tenant `t_acme`. */
export async function multi(more: Partial<WorldOptions> = {}): Promise<World> {
  return world({
    document: {
      mode: "multi",
      server: { port: 3000, publicUrl: "https://hooks.example.com" },
      tokens: { root: { scope: "admin", token: "admin-token" } },
      ...more.document,
    },
    tenants: more.tenants ?? [
      tenant("t_acme", {
        projects: {
          shop: {
            sources: {
              github: {
                adapter: "echo",
                options: {},
                secrets: [{ value: "s3cret", expiresAt: null }],
              },
            },
            routes: [],
          },
        },
        tokens: {
          ops: await tokenFor("acme-manage", "manage"),
          laptop: await tokenFor("acme-sub", "subscribe"),
        },
      }),
    ],
    ...(more.adapters === undefined ? {} : { adapters: more.adapters }),
    ...(more.deps === undefined ? {} : { deps: more.deps }),
  });
}

/** A delivery the echo adapter accepts, for `secret`. */
export function delivery(
  secret: string,
  events: unknown,
  headers: Readonly<Record<string, string>> = {},
): { readonly body: string; readonly headers: Record<string, string> } {
  return { body: JSON.stringify(events), headers: { "x-signature": secret, ...headers } };
}

export function json(response: Response): Promise<unknown> {
  return response.json();
}
