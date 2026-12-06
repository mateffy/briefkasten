import type { LegalStatus, Tokens } from "briefkasten";
import { credentialsOf } from "./connect";
import type { Credential } from "./credentials";
import type { Deps } from "./deps";
import { pendingPath, pendingStore, type PendingStore } from "./pending-login";
import { legalNote } from "./print";
import { storeTarget } from "./targets";

/**
 * What every way of signing in shares (`briefkasten login`): what it is given, what it comes to
 * and how that is printed, and how a finished sign-in is kept.
 */

/** How the instance lists this sign-in among the person's sessions. */
export const CLIENT_NAME = "briefkasten CLI";

/** A finished sign-in: the tokens, whose tenant they act on, and what to print. */
export interface Signed {
  readonly tokens: Tokens;
  readonly tenant: string | null;
  readonly message: string;
  /** The terms, on an instance with terms. */
  readonly legal: LegalStatus | undefined;
}

/** What a sign-in came to; `--json` prints it as it is. */
export type LoginResult =
  | {
      readonly status: "signed_in";
      readonly url: string;
      readonly tenant: string | null;
      readonly email?: string;
      readonly message: string;
      readonly legal?: LegalStatus;
    }
  | {
      /** The code was mailed; the sign-in waits for it. */
      readonly status: "code_sent";
      readonly url: string;
      readonly email: string;
      readonly expires_at: string;
      readonly message: string;
      /** The command that finishes it. */
      readonly next: string;
    }
  | {
      /** The code was right; the account has a second factor, and the sign-in waits for it. */
      readonly status: "mfa_required";
      readonly url: string;
      readonly email: string;
      readonly expires_at: string;
      readonly next: string;
    }
  | { readonly status: "approved"; readonly url: string; readonly user_code: string };

/** The command that finishes a waiting sign-in. */
export const NEXT = {
  code: "briefkasten login --code <code>",
  mfa: "briefkasten login --mfa <code>",
} as const;

/** A sign-in's result as lines for a person. */
export function loginLines(result: LoginResult): string[] {
  if (result.status === "signed_in") {
    return [
      result.message,
      `signed in to ${result.url}${result.tenant === null ? "" : ` (tenant ${result.tenant})`}; it is now the current target`,
      ...legalNote(result.legal),
    ];
  }
  if (result.status === "code_sent") {
    return [
      `The sign-in waits for the code until ${result.expires_at}. Finish it with:`,
      `  ${result.next}`,
    ];
  }
  if (result.status === "mfa_required") {
    return [
      `The account has a second factor; the sign-in waits for it until ${result.expires_at}. Finish it with:`,
      `  ${result.next}`,
    ];
  }
  return [`approved ${result.user_code}`];
}

export interface LoginArgs {
  readonly email?: string | undefined;
  readonly url?: string | undefined;
}

export interface LoginFlags {
  /** The emailed code: finishes the sign-in that waits for it. */
  readonly code?: string | undefined;
  /** The second factor, for an account that has one. */
  readonly mfa?: string | undefined;
  readonly device: boolean;
  readonly token?: string | undefined;
  readonly approve?: string | undefined;
  readonly target?: string | undefined;
  /** Accepts the instance's terms without a prompt (agents, scripts). */
  readonly acceptTerms?: boolean | undefined;
  /** Asks for the code at a prompt (default); `--no-wait` mails it and stops. */
  readonly wait: boolean;
  /** Prints JSON: what goes on is said on standard error. */
  readonly json?: boolean | undefined;
}

/** Where a sign-in says what goes on: standard output, or standard error when it prints JSON. */
export type Say = (line: string) => void;

function credentialOf(deps: Deps, signed: Signed, email: string | undefined): Credential {
  return {
    access_token: signed.tokens.access_token,
    refresh_token: signed.tokens.refresh_token,
    expires_at: deps.now() + signed.tokens.expires_in * 1000,
    tenant: signed.tenant,
    ...(email === undefined ? {} : { email }),
  };
}

export function pendingOf(deps: Deps): PendingStore {
  return pendingStore(pendingPath(deps.env, deps.home));
}

/** Stores the session, makes the target current, and forgets the waiting sign-in. */
export async function signedIn(
  deps: Deps,
  url: string,
  signed: Signed,
  email: string | undefined,
): Promise<LoginResult> {
  await credentialsOf(deps).set(url, credentialOf(deps, signed, email));
  await storeTarget(deps, url);
  await pendingOf(deps).clear();
  return {
    status: "signed_in",
    url,
    tenant: signed.tenant,
    ...(email === undefined ? {} : { email }),
    message: signed.message,
    ...(signed.legal === undefined ? {} : { legal: signed.legal }),
  };
}
