import {
  BriefkastenError,
  createApiClient,
  DEVICE_GRANT,
  DeviceFlowError,
  recordOf,
  type ApiCaller,
  LegalDocuments,
  type LegalStatus,
  type SignIn,
  type SignedIn,
  type Tokens,
} from "briefkasten";
import type { CommandDef } from "citty";
import { credentialsOf, givenToken } from "./connect";
import type { Credential } from "./credentials";
import type { Deps } from "./deps";
import { need, paramsOf, text, cliCommand } from "./ops";
import { guarded, pretty } from "./output";
import { legalNote } from "./print";
import { cloudUrl, isUrl, LOCAL, normalizeUrl, resolveTarget, storeTarget } from "./targets";

/**
 * `briefkasten login [<email>] [<url>]`: signs in to a target and keeps the session in the
 * credentials file. The instance says which ways it offers (`auth.methods`): an emailed code
 * (default with an address), a device code (RFC 8628, a browser elsewhere), or a token.
 */

/** How much longer to wait between polls when the instance says `slow_down` (RFC 8628 §3.5). */
const SLOW_DOWN_S = 5;
/** How the instance lists this sign-in among the person's sessions. */
const CLIENT_NAME = "briefkasten CLI";

/** A finished sign-in: the tokens, whose tenant they act on, and what to print. */
interface Signed {
  readonly tokens: Tokens;
  readonly tenant: string | null;
  readonly message: string;
  /** The terms, on an instance with terms. */
  readonly legal: LegalStatus | undefined;
}

export interface LoginArgs {
  readonly email?: string | undefined;
  readonly url?: string | undefined;
}

/** Sorts the two optional arguments: the one with an `@` is the email, a URL is the target. */
export function loginArgs(values: readonly (string | undefined)[]): LoginArgs {
  let email: string | undefined;
  let url: string | undefined;
  for (const value of values) {
    if (value === undefined || value === "") {
      continue;
    }
    if (isUrl(value)) {
      url = value;
    } else if (value.includes("@")) {
      email = value;
    } else {
      throw new Error(`${value} is neither an email address nor a URL`);
    }
  }
  return { email, url };
}

function credentialOf(deps: Deps, signed: Signed, email: string | undefined): Credential {
  return {
    access_token: signed.tokens.access_token,
    refresh_token: signed.tokens.refresh_token,
    expires_at: deps.now() + signed.tokens.expires_in * 1000,
    tenant: signed.tenant,
    ...(email === undefined ? {} : { email }),
  };
}

/** The target to sign in to: the URL given, else the current one (never `local`). */
async function loginUrl(
  deps: Deps,
  given: string | undefined,
  flag: string | undefined,
): Promise<string> {
  if (given !== undefined) {
    return normalizeUrl(given);
  }
  const target = await resolveTarget({ env: deps.env, home: deps.home, cwd: deps.cwd, flag });
  if (target.kind === "local") {
    throw new Error("the local target needs no sign-in: it edits the config file directly");
  }
  return target.url;
}

/** Polls a device sign-in until it is approved, denied or expired. */
export async function pollDevice(
  deps: Deps,
  caller: ApiCaller,
  deviceCode: string,
  interval: number,
  expiresIn: number,
): Promise<Tokens> {
  let wait = interval;
  const deadline = deps.now() + expiresIn * 1000;
  while (deps.now() < deadline) {
    await deps.sleep(wait * 1000);
    try {
      return await caller.call("auth.token", {
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
      });
    } catch (error) {
      if (!(error instanceof DeviceFlowError)) {
        throw error;
      }
      if (error.code === "slow_down") {
        wait += SLOW_DOWN_S;
      } else if (error.code === "access_denied") {
        throw new Error("the sign-in was denied", { cause: error });
      } else if (error.code === "expired_token") {
        break;
      }
    }
  }
  throw new Error("the code expired before it was approved: run briefkasten login again");
}

async function deviceLogin(deps: Deps, caller: ApiCaller, url: string): Promise<Signed> {
  const start = await caller.call("auth.device.start", { client_name: CLIENT_NAME });
  deps.io.out(`Open ${start.verification_uri} and enter the code ${start.user_code}`);
  deps.io.out(`  (or open ${start.verification_uri_complete})`);
  const tokens = await pollDevice(
    deps,
    caller,
    start.device_code,
    start.interval,
    start.expires_in,
  );
  const signedIn = createApiClient({
    url,
    fetch: deps.fetch,
    token: () => Promise.resolve(tokens.access_token),
  });
  const who = await signedIn.call("whoami", {});
  return {
    tokens,
    tenant: who.tenant?.id ?? null,
    message: "the device sign-in was approved",
    legal: who.legal,
  };
}

/** What a person types at a prompt; refused when there is nothing. */
async function typed(
  deps: Deps,
  given: string | undefined,
  question: string,
  flag: string,
): Promise<string> {
  const answer = given ?? (await deps.io.prompt(question));
  if (answer === undefined || answer.trim() === "") {
    throw new Error(`no code: pass it with ${flag}`);
  }
  return answer.trim();
}

/**
 * The person accepts the instance's terms, or the sign-in stops: their URLs, then one keypress
 * (Enter or y accepts; Esc, q or n quits). Without a terminal it stops and names --accept-terms.
 */
async function agreeToTerms(deps: Deps, legal: LegalDocuments | undefined): Promise<void> {
  if (legal === undefined) {
    deps.io.out("This instance asks a new account to accept its terms.");
  } else {
    deps.io.out(`A new account accepts the terms (${legal.terms_version}): ${legal.terms_url}`);
    deps.io.out(`and the privacy policy (${legal.privacy_version}): ${legal.privacy_url}`);
  }
  const answer = await deps.io.acceptTerms();
  if (answer === "no-terminal") {
    throw new Error(
      "a new account must accept the terms, and there is no terminal to ask in: pass --accept-terms to accept them",
    );
  }
  if (answer === "quit") {
    throw new Error("the terms were not accepted: no account was made");
  }
}

/** The documents a terms refusal names in its details, if it names them. */
function documentsOf(error: BriefkastenError): LegalDocuments | undefined {
  const parsed = LegalDocuments.safeParse(error.details);
  return parsed.success ? parsed.data : undefined;
}

/** How many times a sign-in asks: once for the terms, once more if they changed meanwhile. */
const TERMS_ROUNDS = 2;

/**
 * Verifies the code, accepting the terms when a new account needs them: asked with one keypress
 * (or accepted up front with --accept-terms), then the same code again with `accept_terms` and
 * the versions shown. Terms that changed in between (`terms_version_mismatch`) are shown and
 * accepted once more.
 */
async function verifyAccepting(
  deps: Deps,
  verify: (accepted: LegalDocuments | undefined | false) => Promise<SignIn>,
  upFront: boolean,
  listed: LegalDocuments | undefined,
): Promise<SignIn> {
  let accepted: LegalDocuments | undefined | false = upFront ? listed : false;
  for (let round = 0; ; round += 1) {
    try {
      return await verify(accepted);
    } catch (error) {
      const asks =
        error instanceof BriefkastenError &&
        round < TERMS_ROUNDS &&
        ((error.code === "terms_not_accepted" && accepted === false) ||
          error.code === "terms_version_mismatch");
      if (!asks) {
        throw error;
      }
      const shown = documentsOf(error) ?? listed;
      if (!upFront) {
        await agreeToTerms(deps, shown);
      }
      accepted = shown;
    }
  }
}

async function emailLogin(
  deps: Deps,
  caller: ApiCaller,
  email: string,
  flags: Pick<LoginFlags, "code" | "mfa" | "acceptTerms">,
  listed: LegalDocuments | undefined,
): Promise<Signed> {
  const start = await caller.call("auth.email.start", { email });
  deps.io.out(start.message);
  const code = await typed(deps, flags.code, "Code: ", "--code");
  const answer = await verifyAccepting(
    deps,
    (accepted) =>
      caller.call("auth.email.verify", {
        login_id: start.login_id,
        code,
        client_name: CLIENT_NAME,
        ...(accepted === false
          ? {}
          : {
              accept_terms: true,
              ...(accepted === undefined
                ? {}
                : {
                    terms_version: accepted.terms_version,
                    privacy_version: accepted.privacy_version,
                  }),
            }),
      }),
    flags.acceptTerms === true,
    listed,
  );
  let signed: SignedIn;
  if (answer.status === "signed_in") {
    signed = answer;
  } else {
    const second = await typed(
      deps,
      flags.mfa,
      "Second factor (authenticator or recovery code): ",
      "--mfa",
    );
    signed = await caller.call("auth.mfa", { mfa_token: answer.mfa_token, code: second });
  }
  return { tokens: signed, tenant: signed.tenant, message: signed.welcome, legal: signed.legal };
}

export interface LoginFlags {
  readonly code?: string | undefined;
  /** The second factor, for an account that has one. */
  readonly mfa?: string | undefined;
  readonly device: boolean;
  readonly token?: string | undefined;
  readonly approve?: string | undefined;
  readonly target?: string | undefined;
  /** Accepts the instance's terms without a prompt (agents, scripts). */
  readonly acceptTerms?: boolean | undefined;
}

/** Signs in and stores the session; answers what to print. */
export async function login(deps: Deps, args: LoginArgs, flags: LoginFlags): Promise<string> {
  const url = await loginUrl(deps, args.url, flags.target);
  const store = credentialsOf(deps);
  if (flags.approve !== undefined) {
    const stored = await store.get(url);
    const token = givenToken(deps, flags.token) ?? stored?.access_token;
    if (token === undefined) {
      throw new Error(`sign in to ${url} first: the approval is made as you`);
    }
    const caller = createApiClient({ url, fetch: deps.fetch, token: () => Promise.resolve(token) });
    await caller.call("auth.device.approve", { user_code: flags.approve });
    return `approved ${flags.approve}`;
  }
  if (flags.token !== undefined) {
    const token = flags.token;
    const caller = createApiClient({ url, fetch: deps.fetch, token: () => Promise.resolve(token) });
    const who = await caller.call("whoami", {});
    await store.set(url, { access_token: token, tenant: who.tenant?.id ?? null });
    await storeTarget(deps, url);
    return [
      `signed in to ${url} as ${who.account?.email ?? who.principal.kind}`,
      ...legalNote(who.legal),
    ].join("\n");
  }
  const caller = createApiClient({ url, fetch: deps.fetch });
  const { methods, legal } = await caller.call("auth.methods", {});
  let signed: Signed;
  if (flags.device || (args.email === undefined && methods.includes("device_code"))) {
    if (!methods.includes("device_code")) {
      throw new Error(`${url} does not offer device sign-in (it offers: ${methods.join(", ")})`);
    }
    signed = await deviceLogin(deps, caller, url);
  } else if (args.email !== undefined) {
    if (!methods.includes("email_code")) {
      throw new Error(`${url} does not sign in by email (it offers: ${methods.join(", ")})`);
    }
    signed = await emailLogin(deps, caller, args.email, flags, legal);
  } else {
    throw new Error("give your email address (briefkasten login me@example.com), or --token");
  }
  await store.set(url, credentialOf(deps, signed, args.email));
  await storeTarget(deps, url);
  return [
    signed.message,
    `signed in to ${url}${signed.tenant === null ? "" : ` (tenant ${signed.tenant})`}; it is now the current target`,
    ...legalNote(signed.legal),
  ].join("\n");
}

/** Ends the session on the target and forgets it here. */
export async function logout(deps: Deps, flag: string | undefined): Promise<string> {
  const url = await loginUrl(deps, undefined, flag);
  const store = credentialsOf(deps);
  const stored = await store.get(url);
  if (stored?.refresh_token !== undefined) {
    const access = stored.access_token;
    await createApiClient({ url, fetch: deps.fetch, token: () => Promise.resolve(access) }).call(
      "auth.logout",
      {
        refresh_token: stored.refresh_token,
      },
    );
  }
  await store.delete(url);
  return `signed out of ${url}`;
}

export function loginCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: {
      name: "login",
      description: `Sign in to a target (default: the hosted service, ${cloudUrl(deps.env)})`,
    },
    args: {
      first: { type: "positional", required: false, description: "Your email address, or the URL" },
      second: {
        type: "positional",
        required: false,
        description: "The URL, or your email address",
      },
      code: { type: "string", description: "The emailed code (no prompt)" },
      mfa: {
        type: "string",
        description: "The second factor, when the account has one (no prompt)",
      },
      device: { type: "boolean", description: "Sign in with a device code in a browser" },
      token: { type: "string", description: "Sign in with a token instead" },
      approve: { type: "string", description: "Approve a device sign-in by its code, as you" },
      target: { type: "string", description: "The target, when no URL is given" },
      "accept-terms": {
        type: "boolean",
        description: "Accept the instance's terms for a new account (no prompt)",
      },
      params: {
        type: "string",
        description: 'The flags as JSON, e.g. \'{"code":"XSU1-SI2A","acceptTerms":true}\'',
      },
      json: { type: "boolean", description: "Print JSON" },
    },
    run: async ({ args }) => {
      const record = { ...recordOf(args), ...paramsOf(text(recordOf(args), "params")) };
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const message = await login(
          deps,
          loginArgs([text(record, "first"), text(record, "second")]),
          {
            code: text(record, "code"),
            mfa: text(record, "mfa"),
            device: record["device"] === true,
            token: text(record, "token"),
            approve: text(record, "approve"),
            target: text(record, "target"),
            acceptTerms: record["accept-terms"] === true || record["acceptTerms"] === true,
          },
        );
        deps.io.out(json ? pretty({ ok: true, message }) : message);
      });
    },
  });
}

export function logoutCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "logout", description: "Sign out of the current target" },
    args: {
      target: { type: "string", description: "The target (default: the current one)" },
      json: { type: "boolean", description: "Print JSON" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const message = await logout(deps, text(record, "target"));
        deps.io.out(json ? pretty({ ok: true, message }) : message);
      });
    },
  });
}

export function useCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "use", description: "Choose the target: local, or an instance's URL" },
    args: {
      target: { type: "positional", required: false, description: `${LOCAL} or a URL` },
    },
    run: async ({ args }) => {
      await guarded(deps.io, false, async () => {
        const chosen = await storeTarget(
          deps,
          need(recordOf(args), "target", "the target: local or a URL"),
        );
        deps.io.out(`now using ${chosen}`);
      });
    },
  });
}
