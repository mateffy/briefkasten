import { READERS, type LegalStatus, type OperationId, type OutputOf } from "briefkasten";
import type { Io } from "./deps";
import type { OpSpec } from "./ops";
import { pretty } from "./output";

/** A command group: its description and its commands. */
export interface Group {
  readonly description: string;
  readonly specs: readonly OpSpec[];
}

/** A human printer for one operation's answer; an unexpected answer is printed as JSON. */
export function printer<K extends OperationId>(
  id: K,
  show: (output: OutputOf<K>, io: Io) => void,
): (output: unknown, io: Io) => void {
  return (output, io) => {
    const parsed = READERS[id].readOutput(output);
    if (parsed.success) {
      show(parsed.data, io);
    } else {
      io.out(pretty(output));
    }
  };
}

/** What a delete prints. */
export const deleted =
  (what: string) =>
  (_output: unknown, io: Io): void =>
    io.out(`${what} deleted`);

/**
 * A short note when the terms changed since the account accepted them: their URLs. It does not
 * block; the person accepts them in the dashboard.
 */
export function legalNote(legal: LegalStatus | undefined): string[] {
  if (legal?.needs_acceptance !== true) {
    return [];
  }
  return [
    `The terms changed since you accepted them: ${legal.terms_url} (${legal.terms_version}) and ${legal.privacy_url} (${legal.privacy_version}).`,
    "Accept them in the dashboard; until then everything works as before.",
  ];
}
