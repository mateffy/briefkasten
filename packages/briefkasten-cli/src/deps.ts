import type { ApiCaller, SocketConnector } from "briefkasten";
import type { TermsAnswer } from "./terms";

/**
 * What the CLI needs from the world, passed in, so every command runs in a test against fakes:
 * its output, prompts, environment, the network, the local gateway, and the clock.
 */

export interface Io {
  /** A line on standard output. */
  out(line: string): void;
  /** A line on standard error. */
  err(line: string): void;
  /** Asks a question on the terminal; `undefined` when standard input is not a terminal. */
  prompt(question: string): Promise<string | undefined>;
  /** Asks to accept terms with one keypress (`TERMS_PROMPT`). */
  acceptTerms(): Promise<TermsAnswer>;
  /** Ends with this exit code once the command returns. */
  exit(code: number): void;
}

/** The local target: an in-process gateway over a config file. */
export type OpenLocal = (configPath: string) => Promise<{
  readonly caller: ApiCaller;
  /** A source's secret, read from the config (`briefkasten send`). */
  secret(project: string, source: string): Promise<string | undefined>;
  close(): Promise<void>;
}>;

export interface ServeOptions {
  readonly configPath: string;
  readonly port?: number;
  readonly host?: string;
  readonly webhookPort?: number;
  readonly webhookHost?: string;
  readonly log?: (line: string) => void;
}

export interface ServedInstance {
  readonly main: { readonly port: number; readonly host: string };
  readonly webhooks?: { readonly port: number; readonly host: string };
  readonly hooks: readonly {
    readonly project: string;
    readonly source: string;
    readonly adapter: string;
    readonly hookUrl: string;
  }[];
  close(): Promise<void>;
}

export type ServeInstance = (options: ServeOptions) => Promise<ServedInstance>;

export interface Deps {
  readonly io: Io;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly home: string;
  readonly fetch: (request: Request) => Promise<Response>;
  /** The addresses a host name resolves to; none when it does not resolve. */
  readonly resolve: (host: string) => Promise<readonly string[]>;
  /**
   * Calls `changed` once a file has been written or replaced and has settled (a burst of writes
   * is one change); the function it returns stops watching.
   */
  readonly watch: (path: string, changed: () => void) => () => void;
  /** Opens a WebSocket (`--transport websocket`). */
  readonly connect: SocketConnector;
  readonly openLocal: OpenLocal;
  readonly serveInstance: ServeInstance;
  readonly now: () => number;
  /** Waits; resolves early when `signal` aborts. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A signal that aborts after this long, and keeps no process alive meanwhile (`--timeout`). */
  readonly timeout: (ms: number) => AbortSignal;
  /** A number in [0, 1), for simulated traffic (`send --random`). */
  readonly random: () => number;
  /** Resolves when the person asks the process to stop (Ctrl-C, SIGTERM). */
  readonly stopped: () => AbortSignal;
  /** Standard input, line by line (the MCP server reads its messages from it). */
  readonly lines: () => AsyncIterable<string>;
  readonly version: string;
  /** The agent skill, as the package ships it (`SKILL.md`): `briefkasten skill` prints it. */
  readonly skill: string;
}
