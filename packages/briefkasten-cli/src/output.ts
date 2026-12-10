import { BriefkastenError, DeviceFlowError, messageOf } from "briefkasten";
import type { Io } from "./deps";

/** A refusal's code: an API error's, a device sign-in's, or `error`. */
export function codeOf(error: unknown): string {
  if (error instanceof BriefkastenError || error instanceof DeviceFlowError) {
    return error.code;
  }
  return "error";
}

/** A status line on stderr: its type and fields as JSON, or a sentence with `--format text`. */
export type Notice = (type: string, words: string, fields?: Record<string, unknown>) => void;

/**
 * Runs a command's work; a failure is printed (`error: …`, or `{ "error": { code, message,
 * details? } }` with `--json`) and the process ends with exit code 1, never with a stack trace.
 */
export async function guarded(io: Io, json: boolean, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (json) {
      const details = error instanceof BriefkastenError ? error.details : undefined;
      io.out(
        JSON.stringify({
          error: {
            code: codeOf(error),
            message: messageOf(error),
            ...(details === undefined ? {} : { details }),
          },
        }),
      );
    } else {
      io.err(`error: ${messageOf(error)}`);
    }
    io.exit(1);
  }
}

/** A value as indented JSON. */
export function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Lines in aligned columns. */
export function table(rows: readonly (readonly string[])[]): readonly string[] {
  const width = (index: number): number => Math.max(...rows.map((row) => row[index]?.length ?? 0));
  return rows.map((row) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(width(index))))
      .join("  "),
  );
}
