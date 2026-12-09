import { canonicalJson, sha256Hex, toBase64Url, type DesiredConfig } from "briefkasten";
import { adapter as github } from "@briefkasten/adapter-github";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import type {
  Env,
  HibernatingSocket,
  ObjectId,
  ObjectNamespace,
  ObjectState,
  ObjectStub,
  SocketFactory,
  SqlStorage,
} from "../runtime";

/** Fakes of the Workers runtime for the unit tests: SQLite on `node:sqlite`, sockets in memory. */

/** A Durable Object's SQLite, on an in-memory `node:sqlite` database. */
export function fakeSql(): SqlStorage & { readonly db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec(query, ...bindings) {
      const statements = query.split(";").filter((each) => each.trim() !== "");
      let rows: Record<string, SQLOutputValue>[] = [];
      if (bindings.length === 0 && statements.length > 1) {
        db.exec(query);
      } else {
        const statement = db.prepare(query);
        const values: SQLInputValue[] = bindings;
        if (statement.columns().length > 0) {
          rows = statement.all(...values);
        } else {
          statement.run(...values);
        }
      }
      return { toArray: () => rows };
    },
  };
}

export class FakeSocket implements HibernatingSocket {
  readonly sent: string[] = [];
  closedWith:
    | { readonly code: number | undefined; readonly reason: string | undefined }
    | undefined;
  private attachment: unknown;

  constructor(attachment?: unknown) {
    this.attachment = attachment;
  }

  send(message: string): void {
    if (this.closedWith !== undefined) {
      throw new Error("the socket is closed");
    }
    this.sent.push(message);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  /** The messages sent so far, parsed. */
  messages(): unknown[] {
    return this.sent.map((each) => JSON.parse(each));
  }
}

export interface FakeState extends ObjectState {
  readonly sockets: FakeSocket[];
  alarm: number | null;
  autoResponse: unknown;
}

export function fakeState(sql: SqlStorage = fakeSql(), sockets: FakeSocket[] = []): FakeState {
  const state: FakeState = {
    sockets,
    alarm: null,
    autoResponse: undefined,
    storage: {
      sql,
      getAlarm: () => Promise.resolve(state.alarm),
      setAlarm: (at) => {
        state.alarm = at;
        return Promise.resolve();
      },
    },
    acceptWebSocket: (socket) => {
      if (!(socket instanceof FakeSocket)) {
        throw new Error("not a fake socket");
      }
      sockets.push(socket);
    },
    getWebSockets: () => sockets.filter((socket) => socket.closedWith === undefined),
    setWebSocketAutoResponse: (pair) => {
      state.autoResponse = pair;
    },
    blockConcurrencyWhile: (work) => work(),
  };
  return state;
}

/** Answers an upgrade with 200 and `x-upgraded` (Node's Response has no 101). */
export const fakeFactory: SocketFactory = {
  pair: () => ({ client: { side: "client" }, server: new FakeSocket() }),
  upgraded: (_client, protocol) =>
    new Response(null, {
      status: 200,
      headers: {
        "x-upgraded": "yes",
        ...(protocol === undefined ? {} : { "sec-websocket-protocol": protocol }),
      },
    }),
  autoResponse: (request, response) => ({ request, response }),
};

function idOf(name: string): ObjectId {
  return { toString: () => name };
}

/**
 * A namespace whose objects are made on first use by `make`. `reached` lists, for each object
 * looked up, the jurisdiction it was looked up in (`none` straight on the namespace).
 */
export function fakeNamespace(make: (name: string) => ObjectStub): ObjectNamespace & {
  readonly made: Map<string, ObjectStub>;
  readonly reached: string[];
} {
  const made = new Map<string, ObjectStub>();
  const reached: string[] = [];
  const scope = (jurisdiction: string): ObjectNamespace => ({
    idFromName: idOf,
    get: (id) => {
      reached.push(jurisdiction);
      const name = id.toString();
      const known = made.get(name) ?? make(name);
      made.set(name, known);
      return known;
    },
    jurisdiction: () => {
      throw new Error("a jurisdiction inside a jurisdiction");
    },
  });
  return { made, reached, ...scope("none"), jurisdiction: (name) => scope(name) };
}

export function fakeEnv(overrides: Partial<Env> = {}): Env {
  const unused = fakeNamespace(() => ({
    fetch: (): Promise<Response> => Promise.reject(new Error("no such object")),
  }));
  return { TENANTS: unused, DIRECTORY: unused, JURISDICTION: "eu", ...overrides };
}

const ED25519_BYTES = 32;

/** A control plane's Ed25519 signing key. */
export interface Keys {
  readonly publicKey: string;
  sign(config: DesiredConfig): Promise<string>;
}

export function signingKeys(): Promise<Keys> {
  const pair = generateKeyPairSync("ed25519");
  // An Ed25519 public key's DER ends with its 32 raw bytes.
  const raw = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-ED25519_BYTES);
  return Promise.resolve({
    publicKey: toBase64Url(new Uint8Array(raw)),
    sign: (config) =>
      Promise.resolve(
        toBase64Url(
          new Uint8Array(sign(null, Buffer.from(canonicalJson(config)), pair.privateKey)),
        ),
      ),
  });
}

export const SUBSCRIBER_TOKEN = "bk_sub_integration0123456789abcdefghijklmn";
export const GITHUB_SECRET = "whsec_integration_github";

export async function desiredConfig(
  tenant: string,
  version: number,
  overrides: Partial<DesiredConfig> = {},
): Promise<DesiredConfig> {
  return {
    schema: 4,
    tenant,
    version,
    issuedAt: new Date().toISOString(),
    status: "active",
    plan: "free",
    limits: {
      eventsPerMonth: 1000,
      sources: 10,
      subscribers: 10,
      retentionDays: 3,
      ratePerSourcePerMinute: 600,
      overLimit: "refuse",
      delivery: { modes: ["all", "one"], receipts: true, maxInstances: 10, maxInFlight: 100 },
    },
    projects: [
      {
        name: "acme-shop",
        sources: [
          {
            name: "github",
            adapter: "github",
            options: { auth: { kind: "token", token: "ghp_example" } },
            secrets: [{ value: GITHUB_SECRET, expiresAt: null }],
          },
        ],
        routes: [],
      },
    ],
    subscribers: [
      {
        id: "sub_integration",
        name: "example-server",
        project: "acme-shop",
        tokenSha256: await sha256Hex(SUBSCRIBER_TOKEN),
        filters: [],
        delivery: { mode: "all", receipts: null },
        endpoint: null,
      },
    ],
    ...overrides,
  };
}

/** A GitHub delivery signed with the source's secret: the adapter's own sample. */
export async function githubDelivery(
  event?: string,
): Promise<{ headers: Record<string, string>; body: string }> {
  const sample = github.samples?.find((each) => event === undefined || each.event === event);
  if (sample === undefined) {
    throw new Error(`no github sample ${String(event)}`);
  }
  const delivery = await sample.delivery({
    secret: GITHUB_SECRET,
    now: Date.now(),
    id: crypto.randomUUID(),
  });
  return { headers: { ...delivery.headers }, body: delivery.body };
}
