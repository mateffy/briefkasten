import { openLocal, serveInstance } from "@briefkasten/server/node";
import { webSocketConnector } from "briefkasten";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { Deps, OpenLocal, ServeInstance } from "./deps";
import { readTermsKey, type TermsAnswer } from "./terms";

/** The real world for the CLI: this process's terminal, environment, network and signals. */

export interface Terminal {
  readonly stdin: NodeJS.ReadableStream & {
    readonly isTTY?: boolean;
    readonly isRaw?: boolean;
    /** A terminal's: reads key by key, with no line editing. */
    setRawMode?: (raw: boolean) => unknown;
  };
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
}

/**
 * A reader that stops early (`briefkasten events | head`) is not an error: the process ends with
 * 0 when its output's pipe closes. Any other error of the output is thrown.
 */
export function exitOnClosedPipe(output: NodeJS.EventEmitter, exit: (code: number) => void): void {
  output.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      throw error;
    }
    exit(0);
  });
}

/**
 * The local instances the CLI opens (`--config`) and serves (`briefkasten server`): briefkasten's
 * Node server, which resolves a config's adapters from `adapterDirs` too.
 */
export function localInstances(adapterDirs: readonly string[]): {
  readonly openLocal: OpenLocal;
  readonly serveInstance: ServeInstance;
} {
  return {
    openLocal: (path) => openLocal(path, adapterDirs),
    serveInstance: (options) => serveInstance({ ...options, adapterDirs }),
  };
}

/** Asks one question on the terminal; nothing when standard input is not a terminal. */
export async function ask(terminal: Terminal, question: string): Promise<string | undefined> {
  if (terminal.stdin.isTTY !== true) {
    return undefined;
  }
  const reader = createInterface({ input: terminal.stdin, output: terminal.stdout });
  try {
    return await new Promise<string>((resolve) => {
      reader.question(question, resolve);
    });
  } finally {
    reader.close();
  }
}

/** The terms prompt on this terminal: one key in raw mode; none when it cannot read keys. */
export function acceptTerms(terminal: Terminal): Promise<TermsAnswer> {
  const { stdin } = terminal;
  const setRawMode = stdin.setRawMode;
  if (setRawMode === undefined) {
    return Promise.resolve("no-terminal");
  }
  return readTermsKey(
    {
      isTTY: stdin.isTTY === true,
      isRaw: stdin.isRaw === true,
      setRawMode: (raw) => setRawMode.call(stdin, raw),
      on: (event, listener) => stdin.on(event, listener),
      off: (event, listener) => stdin.off(event, listener),
      resume: () => stdin.resume(),
      pause: () => stdin.pause(),
    },
    (text) => terminal.stdout.write(text),
  );
}

/** Waits `ms`, or until `abort` aborts. */
export function pause(ms: number, abort?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    abort?.addEventListener("abort", done);
  });
}

/** The parts of the process the CLI uses. */
export interface ProcessLike {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
  cwd(): string;
  exitCode?: number | string | null | undefined;
}

/** A signal aborted on SIGINT or SIGTERM. */
export function stopSignal(process: Pick<ProcessLike, "once">): AbortSignal {
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return controller.signal;
}

export function nodeDeps(options: {
  readonly terminal: Terminal;
  readonly process: ProcessLike;
  readonly openLocal: OpenLocal;
  readonly serveInstance: ServeInstance;
  readonly version: string;
  readonly skill: string;
}): Deps {
  const { terminal, process } = options;
  let signal: AbortSignal | undefined;
  return {
    io: {
      out: (line) => terminal.stdout.write(`${line}\n`),
      err: (line) => terminal.stderr.write(`${line}\n`),
      prompt: (question) => ask(terminal, question),
      acceptTerms: () => acceptTerms(terminal),
      exit: (code) => {
        process.exitCode = code;
      },
    },
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    fetch: (request) => fetch(request),
    connect: webSocketConnector(),
    openLocal: options.openLocal,
    serveInstance: options.serveInstance,
    now: () => Date.now(),
    sleep: (ms, abort) => pause(ms, abort),
    timeout: (ms) => AbortSignal.timeout(ms),
    random: () => Math.random(),
    stopped: () => {
      signal ??= stopSignal(process);
      return signal;
    },
    lines: () => createInterface({ input: terminal.stdin, crlfDelay: Infinity }),
    version: options.version,
    skill: options.skill,
  };
}
