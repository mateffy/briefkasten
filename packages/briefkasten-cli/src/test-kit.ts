import { mkdtemp } from "node:fs/promises";
import type { TermsAnswer } from "./terms";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BriefkastenError, READERS, type ApiCaller, type StreamSocket } from "briefkasten";
import type { Deps, ServedInstance, ServeOptions } from "./deps";

/**
 * Fakes for the CLI's tests: a recorded terminal, a scripted network, a fake local gateway, and
 * a clock that moves only when the code sleeps.
 */

export interface FakeIo {
  readonly out: string[];
  readonly err: string[];
  readonly answers: (string | undefined)[];
  /** What the terms prompt answers, in turn; "no-terminal" when none is left. */
  readonly terms: TermsAnswer[];
  exitCode: number;
}

/** One answer of the fake network, or `undefined` to let the next route answer. */
export type Route = (request: Request) => Response | undefined | Promise<Response | undefined>;

/** A JSON answer. */
export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A route answering one method and path (under any host). */
export function on(method: string, path: string, answer: (request: Request) => Response): Route {
  return (request) =>
    request.method === method && new URL(request.url).pathname === path
      ? answer(request)
      : undefined;
}

export interface FakeLocal {
  readonly calls: { readonly id: string; readonly input: unknown }[];
  /** What the fake local gateway answers; must be a valid answer of the operation. */
  answer: (id: string, input: unknown) => unknown;
  closed: number;
  /** The local config's sources' secrets, by `project/source`. */
  readonly secrets: Record<string, string>;
}

export interface Harness {
  readonly deps: Deps;
  readonly io: FakeIo;
  readonly requests: Request[];
  readonly dir: string;
  readonly routes: Route[];
  readonly local: FakeLocal;
  readonly served: { readonly options: ServeOptions[]; closed: number };
  readonly abort: AbortController;
  readonly clock: { now: number; draws: number };
  /** Lines the MCP server reads. */
  readonly input: string[];
  readonly sockets: FakeSockets;
  /** The `--timeout` signals the code asked for: abort one to make its time run out. */
  readonly timeouts: { readonly ms: number; readonly controller: AbortController }[];
  /** What a host name resolves to; a name not here does not resolve. */
  readonly hosts: Record<string, readonly string[]>;
  /** The files the code watches: call `changed` to say one changed. */
  readonly watchers: { readonly path: string; readonly changed: () => void; stopped: boolean }[];
}

/** The fake local gateway: checks each answer against the operation's schema, as a real one would. */
function fakeCaller(local: FakeLocal): ApiCaller {
  return {
    call(id, input) {
      local.calls.push({ id, input });
      const answer = local.answer(id, input);
      if (answer instanceof Error) {
        return Promise.reject(answer);
      }
      const parsed = READERS[id].readOutput(answer);
      if (!parsed.success) {
        return Promise.reject(
          new BriefkastenError("bad_request", `fake local: bad answer for ${id}`),
        );
      }
      return Promise.resolve(parsed.data);
    },
  };
}

/** The WebSockets the code opened, and the sockets it gets, in order (none left: it fails). */
export interface FakeSockets {
  readonly opened: { readonly url: string; readonly protocols: readonly string[] }[];
  readonly answers: StreamSocket[];
}

/** The skill the harness's CLI ships: a small one, ending in one newline as the real one does. */
export const SKILL = "---\nname: briefkasten\n---\n\n# briefkasten\n\nUse `briefkasten listen`.\n";

/** A fresh harness in an empty directory (cwd, home and config dir inside it). */
export async function harness(env: Record<string, string | undefined> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "bk-cli-"));
  const requests: Request[] = [];
  const routes: Route[] = [];
  const sockets: FakeSockets = { opened: [], answers: [] };
  const io: FakeIo = { out: [], err: [], answers: [], terms: [], exitCode: 0 };
  const abort = new AbortController();
  const local: FakeLocal = { calls: [], answer: () => ({}), closed: 0, secrets: {} };
  const served: Harness["served"] = { options: [], closed: 0 };
  const clock = { now: 1_000_000, draws: 0 };
  const input: string[] = [];
  const timeouts: Harness["timeouts"] = [];
  const hosts: Harness["hosts"] = { localhost: ["127.0.0.1", "::1"] };
  const watchers: Harness["watchers"] = [];
  const instance: ServedInstance = {
    main: { port: 3000, host: "127.0.0.1" },
    webhooks: { port: 8443, host: "::" },
    hooks: [
      {
        project: "default",
        source: "ci",
        adapter: "fake",
        hookUrl: "https://hooks.example/hooks/ci",
      },
    ],
    close: () => {
      served.closed++;
      return Promise.resolve();
    },
  };
  const deps: Deps = {
    io: {
      out: (line) => io.out.push(line),
      err: (line) => io.err.push(line),
      prompt: () => Promise.resolve(io.answers.shift()),
      acceptTerms: () => Promise.resolve(io.terms.shift() ?? "no-terminal"),
      exit: (code) => {
        io.exitCode = code;
      },
    },
    env: { BRIEFKASTEN_CONFIG_DIR: join(dir, "config"), ...env },
    cwd: dir,
    home: dir,
    fetch: async (request) => {
      requests.push(request.clone());
      for (const route of routes) {
        const answer = await route(request);
        if (answer !== undefined) {
          return answer;
        }
      }
      return json(
        { error: { code: "not_found", message: `no route ${request.method} ${request.url}` } },
        404,
      );
    },
    resolve: (host) => Promise.resolve(hosts[host] ?? []),
    watch: (path, changed) => {
      const watcher = { path, changed, stopped: false };
      watchers.push(watcher);
      return () => {
        watcher.stopped = true;
      };
    },
    connect: (url, protocols) => {
      sockets.opened.push({ url, protocols });
      const next = sockets.answers.shift();
      return next === undefined
        ? Promise.reject(new Error("no WebSocket here"))
        : Promise.resolve(next);
    },
    openLocal: () =>
      Promise.resolve({
        caller: fakeCaller(local),
        secret: (project, source) => Promise.resolve(local.secrets[`${project}/${source}`]),
        close: () => {
          local.closed++;
          return Promise.resolve();
        },
      }),
    serveInstance: (options) => {
      served.options.push(options);
      return Promise.resolve(instance);
    },
    now: () => clock.now,
    sleep: (ms) => {
      clock.now += ms;
      return Promise.resolve();
    },
    timeout: (ms) => {
      const controller = new AbortController();
      timeouts.push({ ms, controller });
      return controller.signal;
    },
    // A fixed sequence, so random traffic is the same in every run.
    random: () => {
      clock.draws += 1;
      return (((clock.draws * 0.618_033_988_75) % 1) + 1) % 1;
    },
    stopped: () => abort.signal,
    lines: async function* () {
      for (const line of input) {
        yield line;
      }
    },
    version: "9.9.9",
    skill: SKILL,
  };
  return {
    deps,
    io,
    requests,
    dir,
    routes,
    local,
    served,
    abort,
    clock,
    input,
    sockets,
    timeouts,
    hosts,
    watchers,
  };
}

/** A `whoami` answer: a signed-in manager of tenant `default` on a self-hosted instance. */
export function whoami(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    instance: {
      kind: "self-hosted",
      mode: "single",
      url: "https://a.example",
      hooksUrl: "https://a.example",
    },
    account: { id: "acc_1", email: "ops@a.example" },
    tenant: { id: "default", status: "active" },
    plan: { id: "self-hosted", name: "self-hosted" },
    limits: null,
    billing: false,
    principal: { kind: "manage", scopes: ["manage"], readOnly: false },
    ...overrides,
  };
}
