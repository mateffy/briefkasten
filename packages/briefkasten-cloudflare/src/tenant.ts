import {
  API_PREFIX,
  STREAM_PATH,
  WS_PING,
  WS_PONG,
  messageOf,
  type ConfigSource,
  type Tenant,
} from "briefkasten";
import { createGateway, sqlStores, type Gateway, type SqlStores } from "@briefkasten/server";
import { adapterRegistry } from "@briefkasten/presets";
import { pushedConfigSource } from "./config";
import { directoryClient, type DirectoryClient } from "./directory";
import { analyticsMeter } from "./meter";
import type { Env, HibernatingSocket, ObjectState, SocketFactory } from "./runtime";
import { settingsOfEnv } from "./settings";
import { Alarms } from "./alarms";
import { Sockets } from "./sockets";
import { hasTables, objectSqlDriver } from "./sql";

/**
 * One tenant's Durable Object: the gateway for that tenant alone, on the object's SQLite (its
 * events for the retention window, their deliveries, the meter, the pushed config), with its
 * subscribers on hibernating WebSockets. The Worker sends it everything that names the tenant;
 * the tenant is a hard key, since nothing else is in the object.
 *
 * An object no config was ever pushed to keeps nothing: it answers 404 without writing, so a
 * request that makes up a tenant leaves no trace.
 */

/** The header the Worker names the object's tenant in. */
export const OBJECT_HEADER = "briefkasten-object";
/** The object that serves requests naming no tenant: a valid tenant name never starts with `_`. */
export const INSTANCE = "_instance";
const HTTP_NOT_FOUND = 404;
const TENANTS_PATH = `${API_PREFIX}/tenants`;

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function pathOf(request: Request): string {
  return new URL(request.url).pathname.replace(/\/+$/, "");
}

/** Whether the request may bring a tenant into being: its first config, or an admin's create. */
function creates(request: Request): boolean {
  const path = pathOf(request);
  return (
    (request.method === "PUT" && /^\/api\/v1\/tenants\/[^/]+\/config$/.test(path)) ||
    (request.method === "POST" && path === TENANTS_PATH)
  );
}

function isStream(request: Request): boolean {
  const path = pathOf(request);
  return path === STREAM_PATH || /^\/t\/[^/]+\/api\/v1\/stream$/.test(path);
}

function isUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** The SHA-256 of every token the tenant has: where the directory sends a token's requests. */
function tokensOf(tenant: Tenant): string[] {
  return Object.values(tenant.tokens).map((token) => token.tokenSha256);
}

export interface TenantHostDeps {
  readonly state: ObjectState;
  readonly env: Env;
  readonly factory: SocketFactory;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** How the gateway POSTs to push endpoints (default: the Worker's `fetch`). */
  readonly outbound?: (request: Request) => Promise<Response>;
}

/** What an open object runs: its tenant's gateway, config and stream sockets. */
interface Opened {
  readonly gateway: Gateway;
  readonly config: ConfigSource;
  readonly sockets: Sockets;
}

export class TenantHost {
  private opened: Opened | undefined;
  private readonly alarms: Alarms;
  private readonly store: SqlStores;
  private readonly directory: DirectoryClient;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: TenantHostDeps) {
    this.directory = directoryClient(deps.env);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message): void => console.warn(message));
    this.store = lazyStores(deps.state, this.now);
    this.alarms = new Alarms(deps.state.storage, this.now);
    deps.state.setWebSocketAutoResponse(deps.factory.autoResponse(WS_PING, WS_PONG));
  }

  /** Opens the gateway when the object keeps a tenant, and reopens its sockets' sessions. */
  async wake(): Promise<void> {
    if (hasTables(this.deps.state.storage.sql)) {
      await (await this.open()).sockets.restore();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const opens = creates(request) || request.headers.get(OBJECT_HEADER) === INSTANCE;
    if (this.opened === undefined && !opens && !hasTables(this.deps.state.storage.sql)) {
      return json(HTTP_NOT_FOUND, { error: { code: "not_found", message: "no such tenant" } });
    }
    const opened = await this.open();
    if (isStream(request) && isUpgrade(request)) {
      return opened.sockets.open(request);
    }
    const response = await opened.gateway.fetch(request);
    const path = pathOf(request);
    if (response.ok && request.method === "POST" && !path.startsWith(API_PREFIX)) {
      await this.alarms.pruneLater();
    }
    if (response.ok && request.method !== "GET" && path.startsWith(TENANTS_PATH)) {
      await this.changed(opened, request.headers.get(OBJECT_HEADER) ?? "");
    }
    return response;
  }

  /** The runtime closed a socket, or it failed. */
  closed(socket: HibernatingSocket): void {
    this.opened?.sockets.closed(socket);
  }

  /** A message from a subscriber's socket: its receipts and extends go to the dispatcher. */
  async message(socket: HibernatingSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string") {
      await this.opened?.sockets.message(socket, message);
    }
  }

  /** The one alarm: the dispatcher's deadlines, and the hourly prune past the retention. */
  async alarm(): Promise<void> {
    const tenant =
      this.opened === undefined ? undefined : (await this.opened.config.load()).tenants[0];
    if (this.opened === undefined || tenant === undefined) {
      return;
    }
    const { gateway } = this.opened;
    await this.alarms.fired({
      tick: () => gateway.tick(),
      prune: async () => {
        const dropped = await gateway.prune();
        if (dropped > 0) {
          this.log(`${tenant.name}: dropped ${dropped} event(s) past retention`);
        }
      },
    });
  }

  private async open(): Promise<Opened> {
    if (this.opened !== undefined) {
      return this.opened;
    }
    const { env, state, factory } = this.deps;
    const { events, kv, delivery } = this.store;
    const settings = await settingsOfEnv(env);
    const config = pushedConfigSource({ settings: () => Promise.resolve(settings), kv });
    const gateway = await createGateway({
      config,
      store: analyticsMeter(events, env.USAGE),
      kv,
      delivery,
      wake: (at) => {
        void this.alarms.wakeAt(at);
      },
      // A Worker cannot install a package at run time: its adapters are the built-in ones.
      adapters: adapterRegistry(),
      log: this.log,
      runtime: { now: this.now, random: (size) => crypto.getRandomValues(new Uint8Array(size)) },
      ...(env.VERSION === undefined ? {} : { version: env.VERSION }),
      ...(this.deps.outbound === undefined ? {} : { outbound: this.deps.outbound }),
    });
    const sockets = new Sockets({
      gateway,
      factory,
      accept: (socket): void => {
        state.acceptWebSocket(socket);
      },
      accepted: (): readonly HibernatingSocket[] => state.getWebSockets(),
      log: this.log,
    });
    this.opened = { gateway, config, sockets };
    return this.opened;
  }

  /**
   * After an admin's change: tells the directory. The gateway itself ends the streams of a
   * suspended or deleted tenant, and their sockets close with its reason (`Sockets`).
   */
  private async changed(opened: Opened, name: string): Promise<void> {
    const [tenant] = (await opened.config.load()).tenants;
    try {
      if (tenant === undefined) {
        await this.directory.forget(name);
      } else {
        await this.directory.register(tenant.name, {
          status: tenant.status,
          tokens: tokensOf(tenant),
        });
      }
    } catch (error) {
      // The next change registers the tenant again; routing by path does not need the directory.
      this.log(`${name}: the directory refused the change: ${messageOf(error)}`);
    }
  }
}

/**
 * The object's SQL stores, made on first use: an object that never opens (a tenant nobody
 * pushed) never creates its tables.
 */
function lazyStores(state: ObjectState, now: () => number): SqlStores {
  let made: SqlStores | undefined;
  const stores = (): SqlStores => {
    made ??= sqlStores(objectSqlDriver(state.storage.sql), { now });
    return made;
  };
  return {
    get events(): SqlStores["events"] {
      return stores().events;
    },
    get kv(): SqlStores["kv"] {
      return stores().kv;
    },
    get delivery(): SqlStores["delivery"] {
      return stores().delivery;
    },
  };
}
