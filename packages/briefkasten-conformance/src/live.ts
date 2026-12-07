import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { adapterRegistry } from "@briefkasten/presets";
import { createGateway, memoryStores } from "@briefkasten/server";
import {
  documentConfigSource,
  envSecrets,
  serveNode,
  upgradeHandler,
  type DocumentStore,
  type RunningServer,
} from "@briefkasten/server/node";
import { API, STREAM_PATH, parseDocument, requestFor, type ConfigDocument } from "briefkasten";
import { z } from "zod";
import { isRecord, match } from "./matchers";
import {
  clientFor,
  type ClientSpec,
  type LiveScenario,
  type LiveStep,
  type Transport,
} from "./scenario";
import {
  checkAgent,
  compareReport,
  Transcript,
  type Report,
  type Result,
  type Session,
} from "./session";

/**
 * A live session: a real gateway (`createGateway` over memory stores, served by `serveNode`) for
 * one scenario, with a `generic` source `ci` and a subscriber `workers` whose delivery policy the
 * scenario sets. Its script posts webhooks and reads the management API, so a client is checked
 * against the real dispatcher, not only against the scripted gateway.
 */

export const MANAGE_TOKEN = "bk_pat_conformance_manage_0123456789";
export const SUBSCRIBER_TOKEN = "bk_sub_conformance_workers_0123456789";
export const HOOK_SECRET = "conformance-hook-secret-0123456789";
const STEP_MS = 10_000;
/** The input of a management call. */
const Input = z.record(z.string(), z.unknown());
/** The newest event of `events.list`. */
const Newest = z.object({ events: z.tuple([z.object({ id: z.string() })], z.unknown()) });
const POLL_MS = 100;
/** After its connections opened, how long a gateway gets to register them. */
const SETTLE_MS = 300;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The live gateway's config: one source, a manage token, and the subscriber. */
export function liveDocument(scenario: LiveScenario): ConfigDocument {
  return parseDocument(
    {
      mode: "single",
      sources: { ci: { adapter: "generic", secrets: [HOOK_SECRET] } },
      tokens: {
        ops: { scope: "manage", token: MANAGE_TOKEN },
        workers: {
          scope: "subscribe",
          token: SUBSCRIBER_TOKEN,
          delivery: scenario.gateway.delivery,
        },
      },
    },
    "conformance",
  );
}

/** A config document and secrets kept in memory. */
/** A config document kept in memory; its one secret is in the document itself. */
function memoryDocument(document: ConfigDocument): DocumentStore {
  let current = document;
  return {
    where: "memory",
    read: () => Promise.resolve({ document: current, adapters: [] }),
    readOnly: () => Promise.resolve(undefined),
    write: (written) => {
      current = written;
      return Promise.resolve();
    },
  };
}

/** A value with every `"$id:<name>"` replaced by the id of the event the script named so. */
export function withIds(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string" && value.startsWith("$id:")) {
    return ids.get(value.slice("$id:".length)) ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((each: unknown) => withIds(each, ids));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, withIds(each, ids)]));
}

function isOperation(id: string): id is keyof typeof API {
  return Object.hasOwn(API, id);
}

/** The gateway's log: the transcript says what matters. */
function quiet(): void {
  // Nothing: the session's transcript has what a run needs.
}

/** What the live gateway's listener sees of the client: its stream connections. */
interface Seen {
  readonly log: Transcript;
  connections: number;
}

export class LiveSession implements Session {
  readonly client: ClientSpec;
  readonly token = SUBSCRIBER_TOKEN;
  private readonly ids = new Map<string, string>();
  private readonly stepMs: number;
  private readonly done: Promise<void>;

  private constructor(
    readonly id: string,
    readonly url: string,
    private readonly scenario: LiveScenario,
    transport: Transport,
    private readonly seen: Seen,
    private readonly server: RunningServer,
    private readonly gateway: { close(): Promise<void> },
  ) {
    this.client = clientFor(scenario, { url, token: SUBSCRIBER_TOKEN, transport });
    this.stepMs = scenario.stepMs ?? STEP_MS;
    this.done = this.run();
  }

  private get log(): Transcript {
    return this.seen.log;
  }

  /** Starts the scenario's gateway on a free port, and its script. */
  static async start(
    id: string,
    scenario: LiveScenario,
    transport: Transport,
    sdk: string,
  ): Promise<LiveSession> {
    const store = memoryDocument(liveDocument(scenario));
    const stores = memoryStores();
    const gateway = await createGateway({
      config: documentConfigSource({ store, secrets: envSecrets({}), env: {} }),
      store: stores.events,
      kv: stores.kv,
      delivery: stores.delivery,
      adapters: adapterRegistry(),
      log: quiet,
    });
    await gateway.start();
    const upgrade = upgradeHandler(gateway, quiet);
    const seen: Seen = { log: new Transcript(), connections: 0 };
    /** A stream connection opened: counted for `connected`, its User-Agent checked. */
    const counted = (agent: string | undefined, line: string): void => {
      checkAgent(seen.log, sdk, agent, "stream user-agent");
      seen.connections += 1;
      seen.log.log(`← ${line}`);
    };
    const server = await serveNode(
      async (request) => {
        const path = new URL(request.url).pathname;
        const response = await gateway.fetch(request);
        if (path.endsWith(STREAM_PATH) && request.method === "GET" && response.ok) {
          counted(String(request.headers.get("user-agent")), `GET ${path}`);
        }
        return response;
      },
      {
        port: 0,
        hostname: "127.0.0.1",
        upgrade: (message: IncomingMessage, socket: Duplex, head: Buffer) => {
          counted(message.headers["user-agent"], `upgrade ${String(message.url)}`);
          upgrade(message, socket, head);
        },
      },
    );
    return new LiveSession(
      id,
      `http://127.0.0.1:${server.port}`,
      scenario,
      transport,
      seen,
      server,
      gateway,
    );
  }

  private async run(): Promise<void> {
    try {
      for (const [index, step] of this.scenario.script.entries()) {
        await this.step(step, `${index} ${String(Object.keys(step)[0])}`);
      }
    } catch (error) {
      this.log.fail("script", "to run", String(error));
    }
    this.log.log("· script ended");
  }

  private async call(id: string, input: unknown): Promise<unknown> {
    if (!isOperation(id)) {
      throw new Error(`no operation ${id}`);
    }
    const request = requestFor(API[id], Input.parse(input), this.url, undefined);
    request.headers.set("authorization", `Bearer ${MANAGE_TOKEN}`);
    const response = await fetch(request);
    return response.json();
  }

  private async step(step: LiveStep, name: string): Promise<void> {
    if ("connected" in step) {
      const deadline = Date.now() + this.stepMs;
      while (this.seen.connections < step.connected && Date.now() < deadline) {
        await sleep(POLL_MS);
      }
      if (this.seen.connections < step.connected) {
        this.log.fail(name, `${step.connected} connections`, this.seen.connections);
        return;
      }
      await sleep(SETTLE_MS);
    } else if ("post" in step) {
      const response = await fetch(`${this.url}/hooks/ci`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${HOOK_SECRET}`,
          "content-type": "application/json",
          "x-briefkasten-event": step.post.event,
          "x-briefkasten-target": step.post.target,
          ...step.post.headers,
        },
        body: JSON.stringify(step.post.body ?? {}),
      });
      this.log.log(`→ webhook ${step.post.event} ${step.post.target}: ${response.status}`);
      if (!response.ok) {
        this.log.fail(name, "the webhook accepted", response.status);
        return;
      }
      if (step.as !== undefined) {
        const page = Newest.parse(await this.call("events.list", { source: "ci", limit: 1 }));
        this.ids.set(step.as, page.events[0].id);
        this.log.log(`· ${step.as} is ${page.events[0].id}`);
      }
    } else if ("api" in step) {
      const { call, input, expect, untilMs } = step.api;
      const deadline = Date.now() + (untilMs ?? this.stepMs);
      for (;;) {
        const got = await this.call(call, withIds(input, this.ids));
        const wanted = withIds(expect ?? { $any: true }, this.ids);
        if (match(wanted, got).length === 0) {
          this.log.log(`→ ${call}: as expected`);
          return;
        }
        if (Date.now() >= deadline) {
          this.log.fail(name, wanted, got);
          return;
        }
        await sleep(POLL_MS);
      }
    } else {
      await sleep(step.wait);
    }
  }

  scriptEnded(ms: number): Promise<boolean> {
    return Promise.race([this.done.then(() => true), sleep(ms).then(() => false)]);
  }

  async result(report: Report, ms: number): Promise<Result> {
    if (!(await this.scriptEnded(ms))) {
      this.log.fail("script", `to end within ${ms} ms of the report`, "still running");
    }
    const observe = withIds(this.scenario.observe, this.ids);
    return this.log.resultWith(compareReport({ ...this.scenario, observe }, report));
  }

  async close(): Promise<void> {
    await this.server.close();
    await this.gateway.close();
  }
}
