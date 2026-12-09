import {
  ConfigError,
  WS_CLOSE,
  WS_PING,
  WS_PONG,
  apiErrorOf,
  configPath,
  encodeWs,
  messageOf,
  signingSecret,
  type ApiCaller,
  type ConfigSource,
  type EventStore,
  type KeyValueStore,
  type Mailer,
  type MailSettings,
  type Principal,
  type Settings,
} from "briefkasten";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { Duplex } from "node:stream";
import { pulledConfigSource, storeConfigSource } from "../config-store";
import { createGateway, type Gateway, type HookInfo } from "../gateway";
import { consoleMailer, resendMailer } from "../mail";
import { memoryStores } from "../memory";
import { nodeAdapterRegistry } from "./adapters";
import { configDirectory, configFile, documentConfigSource } from "./config-file";
import { fileSecrets } from "./secrets";
import { serveNode, toRequest, type RunningServer } from "./serve";
import { smtpMailer } from "./smtp";
import type { DeliveryStore } from "../delivery/store";
import { sqliteStores } from "./sqlite";
import { acceptWebSocket, rejectUpgrade } from "./websocket";

/**
 * The Node runtime's composition: a config path in, a gateway with its ports out. The ports
 * follow the config: the store (memory or SQLite), the mail adapter, the config source (the file
 * itself, or in `multi` mode the store the control plane fills), and the secret store
 * (`briefkasten.secrets.json` next to the config, mode 600).
 */

export const SECRETS_FILE = "briefkasten.secrets.json";

/** The addresses a host name resolves to: a push to the internet only checks each of them. */
export async function resolveHost(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true })).map((each) => each.address);
}
/** Who acts through the CLI's local target: whoever can edit the config file. */
export const LOCAL: Principal = { kind: "admin", name: "local" };

export interface InstanceOptions {
  readonly configPath: string;
  readonly log?: (line: string) => void;
  /** Where raw deliveries are kept, for fixtures (`BRIEFKASTEN_CAPTURE_DIR`). */
  readonly captureDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * More directories to resolve adapter packages (`@briefkasten/adapter-<id>`) from, after the
   * config's: the CLI's own, which depends on every adapter.
   */
  readonly adapterDirs?: readonly string[];
}

export interface OpenInstance {
  readonly gateway: Gateway;
  readonly settings: Settings;
  /** Where the tenants come from, secrets read. */
  readonly config: ConfigSource;
  readonly close: () => Promise<void>;
}

/** The mail adapter the settings name. */
export function mailerOf(
  mail: MailSettings | undefined,
  log: (line: string) => void,
): Mailer | undefined {
  switch (mail?.kind) {
    case undefined:
      return undefined;
    case "console":
      return consoleMailer({ log });
    case "resend":
      return resendMailer({ apiKey: mail.apiKey, from: mail.from });
    case "smtp":
      return smtpMailer(mail);
  }
  // cloudflare, the one kind left.
  throw new ConfigError("mail kind cloudflare needs the Cloudflare runtime's send_email binding");
}

function storesOf(
  settings: Settings,
  base: string,
): {
  readonly store: EventStore;
  readonly kv: KeyValueStore;
  readonly delivery: DeliveryStore;
  close(): void;
} {
  if (settings.store.kind === "memory") {
    const { events, kv, delivery } = memoryStores();
    return { store: events, kv, delivery, close: () => undefined };
  }
  const path = isAbsolute(settings.store.path)
    ? settings.store.path
    : join(base, settings.store.path);
  const stores = sqliteStores(path);
  return {
    store: stores.events,
    kv: stores.kv,
    delivery: stores.delivery,
    close: () => {
      stores.close();
    },
  };
}

async function captureTo(
  dir: string,
  source: string,
  body: Uint8Array,
  headers: Headers,
): Promise<void> {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const delivery = (
    headers.get("linear-delivery") ??
    headers.get("x-github-delivery") ??
    "unknown"
  ).slice(0, 64);
  await mkdir(dir, { recursive: true });
  // Captured deliveries can hold issue text, so they are readable by their owner only.
  await writeFile(join(dir, `${source}-${stamp}-${delivery}.json`), body, { mode: 0o600 });
}

export async function openInstance(options: InstanceOptions): Promise<OpenInstance> {
  const log = options.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const env = options.env ?? process.env;
  const path = configPath(options.configPath);
  const directory = (await stat(path).catch(() => undefined))?.isDirectory() === true;
  const base = directory ? path : dirname(path);
  const secrets = fileSecrets(join(base, SECRETS_FILE));
  const file = documentConfigSource({
    store: directory ? configDirectory(path) : configFile(path),
    secrets,
    env,
  });
  const settings = await file.settings();
  const stores = storesOf(settings, base);
  const plane = settings.controlPlane;
  let config: ConfigSource = file;
  if (settings.mode === "multi") {
    config =
      plane?.url === undefined
        ? storeConfigSource({ settings: () => file.settings(), kv: stores.kv })
        : pulledConfigSource({
            settings: () => file.settings(),
            kv: stores.kv,
            url: plane.url,
            ...(plane.token === undefined ? {} : { token: plane.token }),
            log,
          });
  }
  const mailer = mailerOf(settings.mail, log);
  const captureDir = options.captureDir ?? env["BRIEFKASTEN_CAPTURE_DIR"];
  const gateway = await createGateway({
    config,
    store: stores.store,
    kv: stores.kv,
    delivery: stores.delivery,
    adapters: nodeAdapterRegistry({
      known: await file.adapters(),
      from: [base, ...(options.adapterDirs ?? []), import.meta.dirname],
    }),
    ...(mailer === undefined ? {} : { mailer }),
    resolveHost,
    log,
    ...(captureDir === undefined || captureDir === ""
      ? {}
      : {
          capture: (source: string, body: Uint8Array, headers: Headers): Promise<void> =>
            captureTo(captureDir, source, body, headers),
        }),
  });
  return {
    gateway,
    settings,
    config,
    close: async () => {
      await gateway.close();
      stores.close();
    },
  };
}

/**
 * The CLI's local target: the instance's operations, in process, with full rights, and its
 * sources' secrets, which only someone who can read the config can read (`briefkasten send`).
 */
export interface LocalInstance {
  readonly caller: ApiCaller;
  /** A source's newest live secret, which a delivery to it is signed with. */
  secret(project: string, source: string): Promise<string | undefined>;
  close(): Promise<void>;
}

/** Opens a config file as the CLI's local target. */
export async function openLocal(
  path: string,
  adapterDirs: readonly string[] = [],
): Promise<LocalInstance> {
  const instance = await openInstance({ configPath: path, log: () => undefined, adapterDirs });
  return {
    caller: { call: (id, input) => instance.gateway.call(id, input, LOCAL) },
    secret: async (project, source) => {
      const [tenant] = (await instance.config.load()).tenants;
      const found = tenant?.projects[project]?.sources[source];
      return found === undefined ? undefined : signingSecret(found.secrets, Date.now());
    },
    close: () => instance.close(),
  };
}

/** Takes a WebSocket upgrade to the stream: authorises it, then sends the session's items. */
export function upgradeHandler(
  gateway: Gateway,
  log: (line: string) => void,
): (message: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (message, socket, head) => {
    void stream(gateway, log, message, socket, head);
  };
}

/** One upgraded connection: its session's items as WebSocket messages, until either side ends. */
async function stream(
  gateway: Gateway,
  log: (line: string) => void,
  message: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  const opening = await gateway.openStream(toRequest(message));
  if (opening.kind === "refused") {
    const status = opening.response.status;
    // The gateway's refusals are its error body: `{ error: { code, message } }`.
    const body: unknown = await opening.response.json();
    const refusal = apiErrorOf(status, body);
    rejectUpgrade(socket, status, { code: refusal.code, message: refusal.message });
    return;
  }
  const { session } = opening;
  let peer: ReturnType<typeof acceptWebSocket>;
  try {
    peer = acceptWebSocket(
      message,
      socket,
      head,
      opening.protocol === undefined ? {} : { protocol: opening.protocol },
    );
  } catch (error) {
    session.close();
    rejectUpgrade(socket, 400, { code: "bad_request", message: messageOf(error) });
    return;
  }
  peer.onMessage((text) => {
    if (text === WS_PING) {
      peer.send(WS_PONG);
    } else {
      void session.receive(text);
    }
  });
  peer.onClose(() => {
    session.close();
  });
  try {
    // A peer that closed ends its session, and a send to a closed peer is dropped.
    for await (const item of session.items) {
      peer.send(encodeWs(item));
    }
  } catch (error) {
    log(`a WebSocket stream ended: ${messageOf(error)}`);
  } finally {
    session.close();
    // A tenant suspended or deleted closes with its code, so the client stops reconnecting.
    const ended = session.ended();
    if (ended === undefined) {
      peer.close();
    } else {
      peer.close(WS_CLOSE[ended], `tenant ${ended}`);
    }
  }
}

export interface ServeOptions extends InstanceOptions {
  readonly port?: number;
  readonly host?: string;
  readonly webhookPort?: number;
  readonly webhookHost?: string;
}

export interface Address {
  readonly port: number;
  readonly host: string;
}

export interface RunningInstance {
  readonly main: Address;
  readonly webhooks?: Address;
  readonly hooks: readonly HookInfo[];
  close(): Promise<void>;
}

/** Runs an instance: the private listener (every route) and, when set, the public one (hooks). */
export async function serveInstance(options: ServeOptions): Promise<RunningInstance> {
  const log = options.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const instance = await openInstance({ ...options, log });
  const { gateway, settings } = instance;
  await gateway.start();
  const host = options.host ?? settings.server.host;
  const main = await serveNode(gateway.fetch, {
    port: options.port ?? settings.server.port,
    ...(host === undefined ? {} : { hostname: host }),
    upgrade: upgradeHandler(gateway, log),
  });
  const webhookPort = options.webhookPort ?? settings.server.webhooks?.port;
  const webhookHost = options.webhookHost ?? settings.server.webhooks?.host;
  let webhooks: RunningServer | undefined;
  if (webhookPort !== undefined) {
    try {
      webhooks = await serveNode(gateway.publicFetch, {
        port: webhookPort,
        ...(webhookHost === undefined ? {} : { hostname: webhookHost }),
        // A multi instance's subscribers connect out to the public listener (`/t/<tenant>/api/v1/stream`).
        ...(settings.mode === "multi" ? { upgrade: upgradeHandler(gateway, log) } : {}),
      });
    } catch (error) {
      await main.close();
      await instance.close();
      throw error;
    }
  }
  const opened = webhooks;
  return {
    main: { port: main.port, host: main.host },
    ...(opened === undefined ? {} : { webhooks: { port: opened.port, host: opened.host } }),
    hooks: gateway.hooks(),
    close: async () => {
      await opened?.close();
      await main.close();
      await instance.close();
    },
  };
}
