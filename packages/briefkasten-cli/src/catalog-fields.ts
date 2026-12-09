import { DEFAULT_PROJECT } from "briefkasten";
import type { Field } from "./ops";
import { durationOf } from "./values";

/** The flags several commands share: the project, and a rotation's grace. */

const MS_PER_SECOND = 1000;

/** How long a rotated-out secret keeps verifying: `--grace 1h`, or `0` to drop it now. */
export const grace: Field = {
  arg: "grace",
  description: "How long the old secrets keep verifying, e.g. 1h, or 0 (default: 1d)",
  kind: "string",
};

/** `--grace` as the API's `graceSeconds`. */
export function withGrace(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { grace: given, ...rest } = input;
  if (typeof given !== "string") {
    return rest;
  }
  const seconds = given === "0" ? 0 : Math.round(durationOf(given, "grace") / MS_PER_SECOND);
  return { ...rest, graceSeconds: seconds };
}

/** The project a command acts on; the API takes the tenant's default project when none is given. */
export const project: Field = {
  arg: "project",
  description: `The project (default: ${DEFAULT_PROJECT}, which every tenant has)`,
  kind: "string",
};
/** Only this project's: every project's when none is given. */
export const onlyProject: Field = {
  arg: "project",
  description: "Only this project (default: every project)",
  kind: "string",
};
