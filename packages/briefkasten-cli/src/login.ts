import {
  createApiClient,
  DEVICE_GRANT,
  DeviceFlowError,
  recordOf,
  type ApiCaller,
  type Tokens,
} from "briefkasten";
import type { CommandDef } from "citty";
import { credentialsOf, givenToken } from "./connect";
import type { Deps } from "./deps";
import { finishCode, finishMfa, startEmail, waitingFor } from "./email-login";
import { need, paramsOf, text, cliCommand } from "./ops";
import { guarded, pretty } from "./output";
import {
  CLIENT_NAME,
  loginLines,
  signedIn,
  type LoginArgs,
  type LoginFlags,
  type LoginResult,
  type Say,
  type Signed,
} from "./sign-in";
import { cloudUrl, isUrl, LOCAL, normalizeUrl, resolveTarget, storeTarget } from "./targets";

/**
 * `briefkasten login [<email>] [<url>]`: signs in to a target and keeps the session in the
 * credentials file. The instance says which ways it offers (`auth.methods`): an emailed code
 * (default with an address), a device code (RFC 8628, a browser elsewhere), or a token.
 *
 * An emailed code can be given in a later run: the sign-in waits in `login.json` (mode 600)
 * until `briefkasten login --code <code>` finishes it, and so does a second factor
 * (`briefkasten login --mfa <code>`). Without a terminal to ask in, or with `--no-wait`, the run
 * that mails the code stops there and says how to finish.
 */

/** How much longer to wait between polls when the instance says `slow_down` (RFC 8628 §3.5). */
const SLOW_DOWN_S = 5;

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

async function deviceLogin(deps: Deps, caller: ApiCaller, url: string, say: Say): Promise<Signed> {
  const start = await caller.call("auth.device.start", { client_name: CLIENT_NAME });
  say(`Open ${start.verification_uri} and enter the code ${start.user_code}`);
  say(`  (or open ${start.verification_uri_complete})`);
  const tokens = await pollDevice(
    deps,
    caller,
    start.device_code,
    start.interval,
    start.expires_in,
  );
  const client = createApiClient({
    url,
    fetch: deps.fetch,
    token: () => Promise.resolve(tokens.access_token),
  });
  const who = await client.call("whoami", {});
  return {
    tokens,
    tenant: who.tenant?.id ?? null,
    message: "the device sign-in was approved",
    legal: who.legal,
  };
}

/** Signs in and stores the session, or takes a waiting sign-in one step on. */
export async function login(deps: Deps, args: LoginArgs, flags: LoginFlags): Promise<LoginResult> {
  const say: Say = (line) => {
    if (flags.json === true) {
      deps.io.err(line);
    } else {
      deps.io.out(line);
    }
  };
  if (flags.code !== undefined) {
    return await finishCode(deps, await waitingFor(deps, "code", args), flags.code, flags, say);
  }
  if (flags.mfa !== undefined && args.email === undefined && flags.approve === undefined) {
    return await finishMfa(deps, await waitingFor(deps, "mfa", args), flags.mfa);
  }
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
    return { status: "approved", url, user_code: flags.approve };
  }
  if (flags.token !== undefined) {
    const token = flags.token;
    const caller = createApiClient({ url, fetch: deps.fetch, token: () => Promise.resolve(token) });
    const who = await caller.call("whoami", {});
    await store.set(url, { access_token: token, tenant: who.tenant?.id ?? null });
    await storeTarget(deps, url);
    return {
      status: "signed_in",
      url,
      tenant: who.tenant?.id ?? null,
      ...(who.account?.email === undefined ? {} : { email: who.account.email }),
      message: `the token is valid (${who.account?.email ?? `${who.principal.kind} token`})`,
      ...(who.legal === undefined ? {} : { legal: who.legal }),
    };
  }
  const caller = createApiClient({ url, fetch: deps.fetch });
  const { methods } = await caller.call("auth.methods", {});
  if (flags.device || (args.email === undefined && methods.includes("device_code"))) {
    if (!methods.includes("device_code")) {
      throw new Error(`${url} does not offer device sign-in (it offers: ${methods.join(", ")})`);
    }
    return await signedIn(deps, url, await deviceLogin(deps, caller, url, say), args.email);
  }
  if (args.email !== undefined) {
    if (!methods.includes("email_code")) {
      throw new Error(`${url} does not sign in by email (it offers: ${methods.join(", ")})`);
    }
    return await startEmail(deps, caller, url, args.email, flags, say);
  }
  throw new Error("give your email address (briefkasten login me@example.com), or --token");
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
      code: {
        type: "string",
        description: "The emailed code: finishes the sign-in that waits for it",
      },
      mfa: {
        type: "string",
        description: "The second factor, when the account has one (no prompt)",
      },
      wait: {
        type: "boolean",
        default: true,
        description: "Ask for the emailed code at a prompt",
        negativeDescription:
          "Mail the code and stop; finish later with briefkasten login --code <code>",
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
      json: { type: "boolean", description: "Print the result as JSON (with a status)" },
    },
    run: async ({ args }) => {
      const record = { ...recordOf(args), ...paramsOf(text(recordOf(args), "params")) };
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const result = await login(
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
            wait: record["wait"] !== false,
            json,
          },
        );
        if (json) {
          deps.io.out(pretty(result));
        } else {
          for (const line of loginLines(result)) {
            deps.io.out(line);
          }
        }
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
