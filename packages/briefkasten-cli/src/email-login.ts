import {
  BriefkastenError,
  createApiClient,
  LegalDocuments,
  recordOf,
  type ApiCaller,
  type SignIn,
} from "briefkasten";
import type { Deps } from "./deps";
import type { PendingLogin, PendingStore } from "./pending-login";
import { normalizeUrl } from "./targets";
import {
  CLIENT_NAME,
  NEXT,
  pendingOf,
  signedIn,
  type LoginArgs,
  type LoginFlags,
  type LoginResult,
  type Say,
} from "./sign-in";

/**
 * Signing in with an emailed code, in one run or across several: the code is mailed and the
 * sign-in waits in `login.json` for it (`startEmail`), the code finishes it (`finishCode`), and an
 * account with a second factor then waits for that (`finishMfa`). The instance's limits hold: a
 * code expires (10 minutes on the hosted service), allows a few wrong tries, and a new sign-in
 * voids the one before.
 */
/** What a person types at a prompt, trimmed; nothing when there is no terminal or no answer. */
async function asked(deps: Deps, question: string): Promise<string | undefined> {
  const answer = (await deps.io.prompt(question))?.trim();
  return answer === undefined || answer === "" ? undefined : answer;
}

/**
 * The person accepts the instance's terms, or the sign-in stops: their URLs, then one keypress
 * (Enter or y accepts; Esc, q or n quits). Without a terminal it stops with `terms_not_accepted`,
 * the documents in its details, and names --accept-terms; a waiting sign-in still waits.
 */
async function agreeToTerms(
  deps: Deps,
  legal: LegalDocuments | undefined,
  say: Say,
): Promise<void> {
  if (legal === undefined) {
    say("This instance asks a new account to accept its terms.");
  } else {
    say(`A new account accepts the terms (${legal.terms_version}): ${legal.terms_url}`);
    say(`and the privacy policy (${legal.privacy_version}): ${legal.privacy_url}`);
  }
  const answer = await deps.io.acceptTerms();
  if (answer === "no-terminal") {
    const documents =
      legal === undefined
        ? "its terms"
        : `the terms (${legal.terms_url}) and the privacy policy (${legal.privacy_url})`;
    throw new BriefkastenError(
      "terms_not_accepted",
      `a new account must accept ${documents}, and there is no terminal to ask in: pass --accept-terms to accept them (${NEXT.code} --accept-terms)`,
      legal,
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
  say: Say,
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
        await agreeToTerms(deps, shown, say);
      }
      accepted = shown;
    }
  }
}

/**
 * Whether a waiting sign-in can still be finished after this refusal: a wrong code with tries
 * left (`attemptsLeft`), a rate limit (`retryAfter`), terms still to accept, or a failure that
 * never reached the instance. A code that expired, was used up or tried too often cannot.
 */
function stillWaits(error: unknown): boolean {
  if (!(error instanceof BriefkastenError)) {
    return true;
  }
  if (error.code === "terms_not_accepted" || error.code === "terms_version_mismatch") {
    return true;
  }
  const details = recordOf(error.details);
  const left = details["attemptsLeft"];
  return (typeof left === "number" && left > 0) || typeof details["retryAfter"] === "number";
}

/** Runs one step of a waiting sign-in; one that can no longer be finished is forgotten. */
async function step<T>(pending: PendingStore, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!stillWaits(error)) {
      await pending.clear();
    }
    throw error;
  }
}

/** Signs in with a second factor, for a sign-in that waits for one. */
export async function finishMfa(
  deps: Deps,
  waiting: Extract<PendingLogin, { step: "mfa" }>,
  code: string,
): Promise<LoginResult> {
  const pending = pendingOf(deps);
  const caller = createApiClient({ url: waiting.url, fetch: deps.fetch });
  const signed = await step(pending, () =>
    caller.call("auth.mfa", { mfa_token: waiting.mfa_token, code }),
  );
  return await signedIn(
    deps,
    waiting.url,
    { tokens: signed, tenant: signed.tenant, message: signed.welcome, legal: signed.legal },
    waiting.email,
  );
}

/**
 * Verifies the emailed code of a waiting sign-in, accepting the terms when a new account needs
 * them. An account with a second factor then waits for it: asked now when there is a terminal
 * (or given with --mfa), else finished later with `login --mfa`.
 */
export async function finishCode(
  deps: Deps,
  waiting: Extract<PendingLogin, { step: "code" }>,
  code: string,
  flags: LoginFlags,
  say: Say,
): Promise<LoginResult> {
  const pending = pendingOf(deps);
  const caller = createApiClient({ url: waiting.url, fetch: deps.fetch });
  const answer = await step(pending, async () => {
    const { legal } = await caller.call("auth.methods", {});
    return await verifyAccepting(
      deps,
      (accepted) =>
        caller.call("auth.email.verify", {
          login_id: waiting.login_id,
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
      legal,
      say,
    );
  });
  if (answer.status === "signed_in") {
    return await signedIn(
      deps,
      waiting.url,
      { tokens: answer, tenant: answer.tenant, message: answer.welcome, legal: answer.legal },
      waiting.email,
    );
  }
  const second: Extract<PendingLogin, { step: "mfa" }> = {
    step: "mfa",
    url: waiting.url,
    email: waiting.email,
    mfa_token: answer.mfa_token,
    expires_at: deps.now() + answer.expires_in * 1000,
  };
  await pending.set(second);
  const given =
    flags.mfa ??
    (flags.wait
      ? await asked(deps, "Second factor (authenticator or recovery code): ")
      : undefined);
  if (given === undefined) {
    return {
      status: "mfa_required",
      url: waiting.url,
      email: waiting.email,
      expires_at: new Date(second.expires_at).toISOString(),
      next: NEXT.mfa,
    };
  }
  return await finishMfa(deps, second, given);
}

/** Mails a code and keeps the sign-in waiting for it; asks for it now when it may. */
export async function startEmail(
  deps: Deps,
  caller: ApiCaller,
  url: string,
  email: string,
  flags: LoginFlags,
  say: Say,
): Promise<LoginResult> {
  const start = await caller.call("auth.email.start", { email });
  say(start.message);
  const waiting: Extract<PendingLogin, { step: "code" }> = {
    step: "code",
    url,
    email: start.email,
    login_id: start.login_id,
    expires_at: deps.now() + start.expires_in * 1000,
  };
  await pendingOf(deps).set(waiting);
  const code = flags.wait ? await asked(deps, "Code: ") : undefined;
  if (code === undefined) {
    return {
      status: "code_sent",
      url,
      email: start.email,
      expires_at: new Date(waiting.expires_at).toISOString(),
      message: start.message,
      next: NEXT.code,
    };
  }
  return await finishCode(deps, waiting, code, flags, say);
}

/** The same address, as the instance compares them. */
function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The sign-in that waits for this step (`code` or `mfa`): it must be there, be for the address
 * and URL given, if any, and not have expired; an expired one is forgotten.
 */
export async function waitingFor<S extends PendingLogin["step"]>(
  deps: Deps,
  stepName: S,
  args: LoginArgs,
): Promise<Extract<PendingLogin, { step: S }>> {
  const pending = pendingOf(deps);
  const waiting = await pending.get();
  const what = stepName === "code" ? "an emailed code" : "a second factor";
  const again = `start again with briefkasten login ${args.email ?? waiting?.email ?? "you@example.com"} --no-wait`;
  if (waiting === undefined) {
    throw new Error(`no sign-in waits for ${what}: ${again}`);
  }
  if (!isStep(waiting, stepName)) {
    throw new Error(
      `the sign-in of ${waiting.email} waits for ${waiting.step === "code" ? "the emailed code (--code)" : "the second factor (--mfa)"}`,
    );
  }
  const url = args.url === undefined ? undefined : normalizeUrl(args.url);
  if (
    (args.email !== undefined && !sameEmail(args.email, waiting.email)) ||
    (url !== undefined && url !== waiting.url)
  ) {
    throw new Error(
      `the sign-in that waits is for ${waiting.email} at ${waiting.url}: finish that one, or ${again}`,
    );
  }
  if (waiting.expires_at <= deps.now()) {
    await pending.clear();
    throw new Error(`the sign-in of ${waiting.email} expired: ${again}`);
  }
  return waiting;
}

function isStep<S extends PendingLogin["step"]>(
  waiting: PendingLogin,
  stepName: S,
): waiting is Extract<PendingLogin, { step: S }> {
  return waiting.step === stepName;
}
