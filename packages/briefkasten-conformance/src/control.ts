import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { LiveSession } from "./live";
import { ScriptedSession } from "./script";
import {
  Scenario,
  Transport,
  expandRepeats,
  loadEvents,
  loadScenarios,
  type Events,
} from "./scenario";
import type { Session } from "./session";

/**
 * The control API: a runner starts a session per scenario run, gives its client the session's
 * URL and token, and when its client stopped, reports what the app saw and gets the result.
 *
 *   POST   /_conformance/sessions               { name | scenario, transport, sdk }
 *                                              → { id, url, token, client }
 *   GET    /_conformance/sessions/<id>/script?waitMs=…   → { ended }
 *   POST   /_conformance/sessions/<id>/result   { observations, summary?, waitMs? }
 *                                              → { ok, failures, transcript }; the session ends
 *   DELETE /_conformance/sessions/<id>          ends a session early
 *   GET    /_conformance/scenarios              → [{ name, protocol, transports, live, serial, about }]
 */

export const CONTROL_PREFIX = "/_conformance";
/** How long `script` and `result` wait by default. */
const WAIT_MS = 30_000;

const CreateBody = z.object({
  /** A scenario of the gateway's folder by name, or one given whole. */
  name: z.string().optional(),
  scenario: z.unknown().optional(),
  transport: Transport,
  /** The SDK that runs, as it names itself in its User-Agent; `ts` is the reference. */
  sdk: z
    .string()
    .regex(/^[a-z]+$/)
    .default("ts"),
});

const ResultBody = z.object({
  observations: z.array(z.unknown()),
  summary: z.object({ maxConcurrent: z.number().int().nonnegative().optional() }).optional(),
  waitMs: z.number().int().positive().optional(),
});

/** A request the control API refuses, with its status. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text === "" ? {} : JSON.parse(text);
  } catch {
    throw new Refused(400, "the body is not JSON");
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function parsed<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Refused(400, z.prettifyError(result.error));
  }
  return result.data;
}

/** The sessions of one gateway process, and the scenarios it serves by name. */
export class Sessions {
  private readonly sessions = new Map<string, Session>();
  private readonly scenarios: ReadonlyMap<string, Scenario>;
  private readonly events: Events;

  constructor(
    /** The gateway's own URL: a scripted session's base is below it. */
    private readonly base: () => string,
    scenariosDir?: string,
  ) {
    this.scenarios = loadScenarios(scenariosDir);
    this.events = loadEvents(scenariosDir);
  }

  /** A scripted session, by id: the gateway routes its stream requests to it. */
  scripted(id: string): ScriptedSession | undefined {
    const session = this.sessions.get(id);
    return session instanceof ScriptedSession ? session : undefined;
  }

  async create(body: unknown): Promise<Session> {
    const { name, scenario: given, transport, sdk } = parsed(CreateBody, body);
    const scenario =
      given === undefined ? this.scenarios.get(name ?? "") : parsed(Scenario, expandRepeats(given));
    if (scenario === undefined) {
      throw new Refused(404, `no scenario ${name ?? "(none named)"}`);
    }
    if (!scenario.transports.includes(transport)) {
      throw new Refused(400, `${scenario.name} does not run over ${transport}`);
    }
    const id = randomBytes(6).toString("hex");
    const session =
      scenario.live === true
        ? await LiveSession.start(id, scenario, transport, sdk)
        : new ScriptedSession(
            id,
            `${this.base()}/s/${id}`,
            `bk_sub_conformance_${id}`,
            scenario,
            transport,
            sdk,
            this.events,
          );
    this.sessions.set(id, session);
    return session;
  }

  async end(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    await session?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.end(id)));
  }

  /** Answers one control request; `path` is below `/_conformance`. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.slice(CONTROL_PREFIX.length);
    const method = String(request.method);
    if (method === "GET" && path === "/scenarios") {
      sendJson(
        response,
        200,
        [...this.scenarios.values()].map((each) => ({
          name: each.name,
          protocol: each.protocol,
          transports: each.transports,
          live: each.live === true,
          serial: each.serial === true,
          about: each.about,
        })),
      );
      return;
    }
    if (method === "POST" && path === "/sessions") {
      const session = await this.create(await readJson(request));
      sendJson(response, 201, {
        id: session.id,
        url: session.url,
        token: session.token,
        client: session.client,
      });
      return;
    }
    const [, id = "", action = ""] = /^\/sessions\/([^/]+)(?:\/(\w+))?$/.exec(path) ?? [];
    const session = this.sessions.get(id);
    if (session === undefined) {
      throw new Refused(404, `no route ${method} ${url.pathname}`);
    }
    if (method === "GET" && action === "script") {
      const wait = Number(url.searchParams.get("waitMs") ?? WAIT_MS);
      sendJson(response, 200, { ended: await session.scriptEnded(wait) });
    } else if (method === "POST" && action === "result") {
      const report = parsed(ResultBody, await readJson(request));
      const result = await session.result(report, report.waitMs ?? WAIT_MS);
      await this.end(id);
      sendJson(response, 200, result);
    } else if (method === "DELETE" && action === "") {
      await this.end(id);
      response.writeHead(204).end();
    } else {
      throw new Refused(404, `no route ${method} ${url.pathname}`);
    }
  }
}
