import { exec, execFile } from "node:child_process";
import type { BriefkastenEvent } from "./events";

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Aborting kills the child process; the result is `ok: false`. */
  readonly signal?: AbortSignal;
  /** What the child reads on standard input, which then ends (nothing by default). */
  readonly input?: string;
}

export const EVENT_ENV_VARS: readonly string[] = [
  "BRIEFKASTEN_EVENT",
  "BRIEFKASTEN_EVENT_ID",
  "BRIEFKASTEN_TYPE",
  "BRIEFKASTEN_SOURCE",
  "BRIEFKASTEN_TENANT",
  "BRIEFKASTEN_PROJECT",
  "BRIEFKASTEN_ADAPTER",
  "BRIEFKASTEN_TARGET",
  "BRIEFKASTEN_AT",
];

export function eventEnv(event: BriefkastenEvent): Readonly<Record<string, string>> {
  return {
    BRIEFKASTEN_EVENT: JSON.stringify(event),
    BRIEFKASTEN_EVENT_ID: event.id,
    BRIEFKASTEN_TYPE: event.event,
    BRIEFKASTEN_SOURCE: event.source,
    BRIEFKASTEN_TENANT: event.tenant,
    BRIEFKASTEN_PROJECT: event.project,
    BRIEFKASTEN_ADAPTER: event.adapter,
    BRIEFKASTEN_TARGET: event.target,
    BRIEFKASTEN_AT: event.at,
  };
}

/** execFile defaults to utf8 output; the type is a union, so normalize. */
function toText(value: string | NonSharedBuffer): string {
  return typeof value === "string" ? value : new TextDecoder().decode(value);
}

function exitCodeOf(error: unknown): number {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return -1;
  }
  const code: unknown = error.code;
  return typeof code === "number" ? code : -1;
}

type Env = Readonly<Record<string, string | undefined>>;

function runWithEnv(
  command: string | readonly string[],
  env: Env,
  options: RunOptions,
): Promise<RunResult> {
  const baseOptions: {
    readonly env: Env;
    readonly cwd?: string;
    readonly timeout?: number;
    readonly signal?: AbortSignal;
  } = {
    env,
    ...(options.cwd === undefined ? undefined : { cwd: options.cwd }),
    ...(options.timeoutMs === undefined ? undefined : { timeout: options.timeoutMs }),
    ...(options.signal === undefined ? undefined : { signal: options.signal }),
  };
  return new Promise<RunResult>((resolve) => {
    const done = (
      error: unknown,
      stdout: string | NonSharedBuffer,
      stderr: string | NonSharedBuffer,
    ): void => {
      if (error === null) {
        resolve({ exitCode: 0, stdout: toText(stdout), stderr: toText(stderr), ok: true });
        return;
      }
      const exitCode = exitCodeOf(error);
      resolve({ exitCode, stdout: toText(stdout), stderr: toText(stderr), ok: exitCode === 0 });
    };
    // Standard input always ends, so a command that reads it never waits forever.
    const child =
      typeof command === "string"
        ? exec(command, baseOptions, done)
        : execFile(command[0] ?? "", command.slice(1), baseOptions, done);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

/**
 * Runs a subprocess and captures its output. `command` may be a shell
 * command string (exec) or an array form `[executable, ...args]` executed
 * directly without a shell (execFile). The current environment is merged
 * with `options.env`; a non-zero exit code is returned, not thrown.
 */
export function run(
  command: string | readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return runWithEnv(command, { ...process.env, ...(options.env ?? undefined) }, options);
}

/**
 * Like {@link run} but also merges the standard BRIEFKASTEN_* environment
 * variables describing the triggering event, and gives the event as JSON on
 * standard input.
 */
export function runForEvent(
  command: string | readonly string[],
  event: BriefkastenEvent,
  options: RunOptions = {},
): Promise<RunResult> {
  const env = { ...process.env, ...eventEnv(event), ...(options.env ?? undefined) };
  return runWithEnv(command, env, { input: JSON.stringify(event), ...options });
}
