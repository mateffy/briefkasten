import { recordOf } from "./object";

/** A config that cannot be used, with what is wrong in words. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** The management API's error codes, each with its HTTP status. */
export const ERROR_STATUS = {
  bad_request: 400,
  /** A control plane's config whose signature does not verify (or names an unknown key). */
  bad_signature: 400,
  unauthorized: 401,
  forbidden: 403,
  /** The tenant is suspended: its hooks and streams are refused. */
  tenant_suspended: 403,
  /** A sign-in that would make an account needs the terms accepted (`accept_terms`). */
  terms_not_accepted: 400,
  /** The terms or privacy versions accepted are not the current ones. */
  terms_version_mismatch: 400,
  not_found: 404,
  conflict: 409,
  /** The config cannot be written here: a TypeScript config, a read-only file, a pulled store. */
  read_only: 409,
  /** Over a tenant's limit (sources, subscribers, events per month). */
  limit: 403,
  too_large: 413,
  rate_limited: 429,
  /** A stream of a subscriber with delivery receipts, opened without declaring them (`receipts=1`). */
  receipts_required: 400,
  /** The instance lacks what the request needs (no mail adapter, no control-plane key). */
  unavailable: 501,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

/** A refusal the API answers as `{ error: { code, message } }` with the code's status. */
export class BriefkastenError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** What the error's body adds (`error.details`), e.g. the current terms. */
    readonly details?: unknown,
    /** The HTTP status: the code's, or the one an answer came with (a 503 is `bad_request`'s 503). */
    readonly status: number = ERROR_STATUS[code],
  ) {
    super(message);
    this.name = "BriefkastenError";
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(ERROR_STATUS, value);
}

/** The API error an answer's body describes, for a client that got a failure. */
export function apiErrorOf(status: number, body: unknown): BriefkastenError {
  const error = recordOf(recordOf(body)["error"]);
  const code = isErrorCode(error["code"]) ? error["code"] : codeOfStatus(status);
  const message = typeof error["message"] === "string" ? error["message"] : `HTTP ${status}`;
  return new BriefkastenError(code, message, error["details"], status);
}

function codeOfStatus(status: number): ErrorCode {
  const found = Object.entries(ERROR_STATUS).find(([, each]) => each === status)?.[0];
  return isErrorCode(found) ? found : "bad_request";
}

/** Human-readable summary of a zod error's issues. */
export function zodErrorSummary(error: unknown): string {
  // A ZodError's `issues` is not an own enumerable property, so it is read with `in`.
  const issues: unknown =
    typeof error === "object" && error !== null && "issues" in error ? error.issues : undefined;
  if (!Array.isArray(issues)) {
    return "invalid input";
  }
  const list: readonly unknown[] = issues;
  return list
    .map((issue) => {
      const record = recordOf(issue);
      const path: unknown = record["path"];
      const message: unknown = record["message"];
      const joined = Array.isArray(path) && path.length > 0 ? `${path.join(".")}: ` : "";
      return `${joined}${typeof message === "string" ? message : "invalid"}`;
    })
    .join("; ");
}
