import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { credentialsOf } from "./connect";
import { login, loginCommand } from "./login";
import { pendingPath, pendingStore } from "./pending-login";
import { loginLines, type LoginFlags } from "./sign-in";
import { storedTarget } from "./targets";
import { harness, json, on, type Harness } from "./test-kit";

const URL_A = "https://a.example";
const TOKENS = { access_token: "acc", token_type: "Bearer", expires_in: 60, refresh_token: "ref" };
const SIGNED_IN = {
  status: "signed_in",
  ...TOKENS,
  tenant: "default",
  welcome: "welcome to briefkasten cloud [free plan]",
};
const STARTED = {
  login_id: "r1",
  email: "me@a.example",
  expires_in: 600,
  message: "we've sent you an email with an auth code [expires in 10m]",
};

function methods(h: Harness, offered: readonly string[]): void {
  h.routes.push(
    on("GET", "/api/v1/auth/methods", () => json({ instance: "cloud", methods: offered })),
  );
}

const OLD = {
  terms_url: "https://a.example/legal/terms",
  privacy_url: "https://a.example/legal/privacy",
  terms_version: "2026-11-01",
  privacy_version: "2026-11-01",
};
const CURRENT = { ...OLD, terms_version: "2026-12-04", privacy_version: "2026-12-04" };

interface Cloud {
  /** What `auth.methods` lists; none when false. */
  readonly listed?: typeof OLD | false;
  /** The versions the cloud holds current; `next` makes them change after each refusal. */
  readonly current?: typeof OLD;
  readonly next?: (current: typeof OLD) => typeof OLD;
  /** Whether a refusal names the documents in its details. */
  readonly details?: boolean;
}

/**
 * A cloud with terms, as briefkasten cloud answers: a verify that would make an account without
 * `accept_terms` is `400 terms_not_accepted`, one with versions that are not the current ones
 * `400 terms_version_mismatch`, both with the current documents in `details`; the same code then
 * signs in. The bodies sent are in `h.requests`.
 */
function withTerms(h: Harness, cloud: Cloud = {}): void {
  let current = cloud.current ?? CURRENT;
  const listed = cloud.listed ?? current;
  h.routes.push(
    on("GET", "/api/v1/auth/methods", () =>
      json({
        instance: "cloud",
        methods: ["email_code"],
        ...(listed === false ? {} : { legal: listed }),
      }),
    ),
  );
  h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
  h.routes.push(async (request) => {
    if (new URL(request.url).pathname !== "/api/v1/auth/email/verify") {
      return undefined;
    }
    const body: unknown = await request.clone().json();
    const sent = typeof body === "object" && body !== null ? body : {};
    const refuse = (code: string): Response => {
      const details = cloud.details === false ? {} : { details: current };
      current = cloud.next?.(current) ?? current;
      return json({ error: { code, message: `refused: ${code}`, ...details } }, 400);
    };
    if (Reflect.get(sent, "accept_terms") !== true) {
      return refuse("terms_not_accepted");
    }
    const version: unknown = Reflect.get(sent, "terms_version");
    if (version !== undefined && version !== current.terms_version) {
      return refuse("terms_version_mismatch");
    }
    return json(SIGNED_IN);
  });
}

/** The bodies of the verify requests sent. */
function verifies(h: Harness): Promise<unknown[]> {
  const sent = h.requests.filter(
    (request) => new URL(request.url).pathname === "/api/v1/auth/email/verify",
  );
  return Promise.all(sent.map((request) => request.clone().json()));
}

const EMAIL = { email: "me@a.example", url: URL_A };
const ACCEPTED = { accept_terms: true, terms_version: "2026-12-04", privacy_version: "2026-12-04" };

/** Signs in by email in one run: the code is typed at the prompt. */
async function codeLogin(h: Harness, flags: Partial<LoginFlags> = {}): Promise<string> {
  h.io.answers.push("C");
  return loginLines(await login(h.deps, EMAIL, { device: false, wait: true, ...flags })).join("\n");
}

/** The sign-in that waits, as the CLI keeps it. */
function pendingOf(h: Harness): ReturnType<typeof pendingStore> {
  return pendingStore(pendingPath(h.deps.env, h.deps.home));
}

/** An instance that signs in by email and answers a verify with `answer`. */
function emailInstance(h: Harness, answer: () => Response): void {
  methods(h, ["email_code"]);
  h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
  h.routes.push(on("POST", "/api/v1/auth/email/verify", answer));
}

describe("accepting the terms", () => {
  it("prints the terms a refusal names, accepts on the key, and sends the same code with the versions shown", async () => {
    const h = await harness();
    withTerms(h, { listed: OLD });
    h.io.terms.push("accept");
    expect(await codeLogin(h)).toContain("signed in to");
    expect(h.io.out).toContain(
      `A new account accepts the terms (2026-12-04): ${CURRENT.terms_url}`,
    );
    expect(h.io.out).toContain(`and the privacy policy (2026-12-04): ${CURRENT.privacy_url}`);
    expect(await verifies(h)).toEqual([
      { login_id: "r1", code: "C", client_name: expect.any(String) },
      { login_id: "r1", code: "C", client_name: expect.any(String), ...ACCEPTED },
    ]);
  });

  it("shows the terms again when they changed in between, and stops asking after that", async () => {
    const h = await harness();
    withTerms(h, { current: OLD, next: () => CURRENT });
    h.io.terms.push("accept", "accept");
    await codeLogin(h);
    expect(await verifies(h)).toEqual([
      expect.not.objectContaining({ accept_terms: true }),
      expect.objectContaining({ terms_version: "2026-11-01" }),
      expect.objectContaining(ACCEPTED),
    ]);
    expect(h.io.out.filter((line) => line.startsWith("A new account"))).toHaveLength(2);

    const moving = await harness();
    withTerms(moving, {
      current: OLD,
      next: (current) => ({ ...current, terms_version: `${current.terms_version}+` }),
    });
    moving.io.terms.push("accept", "accept", "accept");
    await expect(codeLogin(moving)).rejects.toThrow("refused: terms_version_mismatch");
    expect(await verifies(moving)).toHaveLength(3);
  });

  it("stops with a clear message when the person quits", async () => {
    const h = await harness();
    withTerms(h, { listed: false, details: false });
    h.io.terms.push("quit");
    await expect(codeLogin(h)).rejects.toThrow("the terms were not accepted: no account was made");
    expect(h.io.out).toContain("This instance asks a new account to accept its terms.");
    expect(await storedTarget(h.deps)).toBeUndefined();
  });

  it("names --accept-terms and the documents without a terminal, and the sign-in still waits", async () => {
    const h = await harness();
    withTerms(h);
    await expect(codeLogin(h)).rejects.toMatchObject({
      code: "terms_not_accepted",
      message: `a new account must accept the terms (${CURRENT.terms_url}) and the privacy policy (${CURRENT.privacy_url}), and there is no terminal to ask in: pass --accept-terms to accept them (briefkasten login --code <code> --accept-terms)`,
      details: CURRENT,
    });
    expect(await pendingOf(h).get()).toMatchObject({ step: "code", login_id: "r1" });
    await login(h.deps, {}, { device: false, wait: false, code: "C", acceptTerms: true });
    expect(await pendingOf(h).get()).toBeUndefined();
    expect(await storedTarget(h.deps)).toBe(URL_A);
    const unnamed = await harness();
    withTerms(unnamed, { listed: false, details: false });
    await expect(codeLogin(unnamed)).rejects.toThrow("a new account must accept its terms");
  });

  it("accepts up front with --accept-terms, or acceptTerms in --params, with no prompt", async () => {
    const h = await harness();
    withTerms(h);
    await codeLogin(h, { acceptTerms: true });
    expect(await verifies(h)).toEqual([expect.objectContaining(ACCEPTED)]);
    const params = await harness();
    withTerms(params);
    await runCommand(loginCommand(params.deps), { rawArgs: ["me@a.example", URL_A, "--no-wait"] });
    await runCommand(loginCommand(params.deps), {
      rawArgs: ["--params", '{"code":"C","acceptTerms":true}'],
    });
    expect(await verifies(params)).toEqual([expect.objectContaining({ code: "C", ...ACCEPTED })]);
    const flag = await harness();
    withTerms(flag);
    await runCommand(loginCommand(flag.deps), { rawArgs: ["me@a.example", URL_A, "--no-wait"] });
    await runCommand(loginCommand(flag.deps), {
      rawArgs: ["me@a.example", "--code", "C", "--accept-terms"],
    });
    expect(await verifies(flag)).toEqual([expect.objectContaining(ACCEPTED)]);
  });

  it("with --accept-terms, accepts the current versions when the listed ones are stale, without a prompt", async () => {
    const h = await harness();
    withTerms(h, { listed: OLD });
    await codeLogin(h, { acceptTerms: true });
    expect(await verifies(h)).toEqual([
      expect.objectContaining({ terms_version: "2026-11-01" }),
      expect.objectContaining(ACCEPTED),
    ]);
    const unlisted = await harness();
    withTerms(unlisted, { listed: false });
    await codeLogin(unlisted, { acceptTerms: true });
    expect(await verifies(unlisted)).toEqual([
      { login_id: "r1", code: "C", client_name: expect.any(String), accept_terms: true },
    ]);
  });

  it("passes on another refusal as it is, and a terms refusal when the terms were accepted already", async () => {
    const h = await harness();
    h.routes.push(
      on("GET", "/api/v1/auth/methods", () => json({ instance: "cloud", methods: ["email_code"] })),
    );
    h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    h.routes.push(
      on("POST", "/api/v1/auth/email/verify", () =>
        json({ error: { code: "unauthorized", message: "the code is wrong" } }, 401),
      ),
    );
    h.io.terms.push("accept");
    await expect(codeLogin(h)).rejects.toThrow("the code is wrong");
    expect(h.io.terms).toEqual(["accept"]);
    const refused = await harness();
    refused.routes.push(
      on("GET", "/api/v1/auth/methods", () => json({ instance: "cloud", methods: ["email_code"] })),
    );
    refused.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    refused.routes.push(
      on("POST", "/api/v1/auth/email/verify", () =>
        json({ error: { code: "terms_not_accepted", message: "accept the terms first" } }, 400),
      ),
    );
    await expect(codeLogin(refused, { acceptTerms: true })).rejects.toThrow(
      "accept the terms first",
    );
  });

  it("notes terms that changed since the account accepted them, without blocking", async () => {
    const h = await harness();
    methods(h, ["email_code"]);
    h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    h.routes.push(
      on("POST", "/api/v1/auth/email/verify", () =>
        json({ ...SIGNED_IN, legal: { ...CURRENT, accepted: null, needs_acceptance: true } }),
      ),
    );
    const message = await codeLogin(h);
    expect(message).toContain(
      `The terms changed since you accepted them: ${CURRENT.terms_url} (2026-12-04) and ${CURRENT.privacy_url} (2026-12-04).`,
    );
    expect(await storedTarget(h.deps)).toBe(URL_A);
  });
});

describe("signing in by email", () => {
  it("signs in with the emailed code typed at the prompt, and makes the target current", async () => {
    const h = await harness();
    emailInstance(h, () => json(SIGNED_IN));
    h.io.answers.push(" XSU1-SI2A ");
    const result = await login(h.deps, EMAIL, { device: false, wait: true });
    expect(loginLines(result)).toEqual([
      "welcome to briefkasten cloud [free plan]",
      `signed in to ${URL_A} (tenant default); it is now the current target`,
    ]);
    expect(h.io.out).toEqual([STARTED.message]);
    expect(await verifies(h)).toEqual([
      { login_id: "r1", code: "XSU1-SI2A", client_name: "briefkasten CLI" },
    ]);
    expect(await credentialsOf(h.deps).get(URL_A)).toEqual({
      access_token: "acc",
      refresh_token: "ref",
      expires_at: h.clock.now + 60_000,
      tenant: "default",
      email: "me@a.example",
    });
    expect(await storedTarget(h.deps)).toBe(URL_A);
    expect(await pendingOf(h).get()).toBeUndefined();
  });

  it("with --no-wait, or no terminal to ask in, mails the code and keeps the sign-in waiting", async () => {
    const h = await harness();
    emailInstance(h, () => json(SIGNED_IN));
    const expiresAt = new Date(h.clock.now + 600_000).toISOString();
    const sent = {
      status: "code_sent",
      url: URL_A,
      email: "me@a.example",
      expires_at: expiresAt,
      message: STARTED.message,
      next: "briefkasten login --code <code>",
    };
    expect(await login(h.deps, EMAIL, { device: false, wait: false })).toEqual(sent);
    expect(await pendingOf(h).get()).toEqual({
      step: "code",
      url: URL_A,
      email: "me@a.example",
      login_id: "r1",
      expires_at: h.clock.now + 600_000,
    });
    // No terminal: the prompt answers nothing, and the run stops the same way.
    expect(await login(h.deps, EMAIL, { device: false, wait: true })).toEqual(sent);
    expect(loginLines(await login(h.deps, EMAIL, { device: false, wait: false }))).toEqual([
      `The sign-in waits for the code until ${expiresAt}. Finish it with:`,
      "  briefkasten login --code <code>",
    ]);
    // A later run finishes it with the code; the address and URL may be named again.
    const done = await login(
      h.deps,
      { email: " ME@a.example ", url: `${URL_A}/` },
      { device: false, wait: true, code: "C" },
    );
    expect(done).toMatchObject({ status: "signed_in", url: URL_A, email: "me@a.example" });
    expect(await verifies(h)).toEqual([
      { login_id: "r1", code: "C", client_name: "briefkasten CLI" },
    ]);
    expect(await pendingOf(h).get()).toBeUndefined();
  });

  it("finishes only the sign-in that waits, and only before it expires", async () => {
    const h = await harness();
    emailInstance(h, () => json(SIGNED_IN));
    const finish = (args: { email?: string; url?: string } = {}): Promise<unknown> =>
      login(h.deps, args, { device: false, wait: true, code: "C" });
    await expect(finish({ email: "me@a.example" })).rejects.toThrow(
      "no sign-in waits for an emailed code: start again with briefkasten login me@a.example --no-wait",
    );
    await expect(finish()).rejects.toThrow("briefkasten login you@example.com --no-wait");
    await login(h.deps, EMAIL, { device: false, wait: false });
    await expect(finish({ email: "other@a.example" })).rejects.toThrow(
      `the sign-in that waits is for me@a.example at ${URL_A}: finish that one, or start again with briefkasten login other@a.example --no-wait`,
    );
    await expect(finish({ url: "https://b.example" })).rejects.toThrow(
      "the sign-in that waits is for me@a.example",
    );
    await expect(login(h.deps, {}, { device: false, wait: true, mfa: "123456" })).rejects.toThrow(
      "the sign-in of me@a.example waits for the emailed code (--code)",
    );
    h.clock.now += 600_000;
    await expect(finish()).rejects.toThrow(
      "the sign-in of me@a.example expired: start again with briefkasten login me@a.example --no-wait",
    );
    expect(await pendingOf(h).get()).toBeUndefined();
    expect(await verifies(h)).toEqual([]);
  });

  it("keeps the sign-in waiting after a wrong code with tries left, a rate limit or a lost connection; else forgets it", async () => {
    const cases: [() => Response | Promise<Response>, boolean][] = [
      [
        () =>
          json(
            { error: { code: "code_invalid", message: "no match", details: { attemptsLeft: 2 } } },
            400,
          ),
        true,
      ],
      [
        () =>
          json(
            { error: { code: "rate_limited", message: "slow", details: { retryAfter: 30 } } },
            429,
          ),
        true,
      ],
      [() => Promise.reject(new Error("offline")), true],
      [
        () =>
          json(
            { error: { code: "code_invalid", message: "no match", details: { attemptsLeft: 0 } } },
            400,
          ),
        false,
      ],
      [() => json({ error: { code: "code_expired", message: "expired" } }, 400), false],
    ];
    for (const [answer, waits] of cases) {
      const h = await harness();
      methods(h, ["email_code"]);
      h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
      h.routes.push((request) =>
        new URL(request.url).pathname === "/api/v1/auth/email/verify" ? answer() : undefined,
      );
      await login(h.deps, EMAIL, { device: false, wait: false });
      await expect(login(h.deps, {}, { device: false, wait: true, code: "C" })).rejects.toThrow();
      expect((await pendingOf(h).get()) !== undefined).toBe(waits);
    }
  });

  it("asks for the second factor when the account has one, or takes it with --mfa", async () => {
    const h = await harness();
    emailInstance(h, () =>
      json({
        status: "mfa_required",
        mfa_token: "m1",
        expires_in: 300,
        methods: ["totp", "recovery_code"],
      }),
    );
    h.routes.push(on("POST", "/api/v1/auth/mfa", () => json(SIGNED_IN)));
    h.io.answers.push("C", "123456");
    expect(await login(h.deps, EMAIL, { device: false, wait: true })).toMatchObject({
      status: "signed_in",
      message: "welcome to briefkasten cloud [free plan]",
    });
    expect(await h.requests.at(-1)?.json()).toEqual({ mfa_token: "m1", code: "123456" });
    await login(h.deps, EMAIL, { device: false, wait: false });
    await login(h.deps, {}, { device: false, wait: true, code: "C", mfa: "654321" });
    expect(await h.requests.at(-1)?.json()).toEqual({ mfa_token: "m1", code: "654321" });
    expect(await pendingOf(h).get()).toBeUndefined();
  });

  it("keeps a sign-in waiting for its second factor, and finishes it with --mfa in a later run", async () => {
    const h = await harness();
    emailInstance(h, () =>
      json({ status: "mfa_required", mfa_token: "m1", expires_in: 300, methods: ["totp"] }),
    );
    const answers = [
      json(
        { error: { code: "mfa_code_invalid", message: "no match", details: { attemptsLeft: 4 } } },
        400,
      ),
      json(SIGNED_IN),
    ];
    h.routes.push(on("POST", "/api/v1/auth/mfa", () => answers.shift() ?? json({}, 500)));
    await expect(login(h.deps, {}, { device: false, wait: true, mfa: "123456" })).rejects.toThrow(
      "no sign-in waits for a second factor",
    );
    await login(h.deps, EMAIL, { device: false, wait: false });
    const expiresAt = new Date(h.clock.now + 300_000).toISOString();
    const result = await login(h.deps, {}, { device: false, wait: false, code: "C" });
    expect(result).toEqual({
      status: "mfa_required",
      url: URL_A,
      email: "me@a.example",
      expires_at: expiresAt,
      next: "briefkasten login --mfa <code>",
    });
    expect(loginLines(result)).toEqual([
      `The account has a second factor; the sign-in waits for it until ${expiresAt}. Finish it with:`,
      "  briefkasten login --mfa <code>",
    ]);
    await expect(login(h.deps, {}, { device: false, wait: true, code: "C" })).rejects.toThrow(
      "the sign-in of me@a.example waits for the second factor (--mfa)",
    );
    await expect(login(h.deps, {}, { device: false, wait: true, mfa: "000000" })).rejects.toThrow(
      "no match",
    );
    expect(await pendingOf(h).get()).toMatchObject({ step: "mfa", mfa_token: "m1" });
    expect(await login(h.deps, {}, { device: false, wait: true, mfa: "123456" })).toMatchObject({
      status: "signed_in",
      email: "me@a.example",
    });
    expect(await h.requests.at(-1)?.json()).toEqual({ mfa_token: "m1", code: "123456" });
    expect(await pendingOf(h).get()).toBeUndefined();
  });

  it("signs in by email in two runs, as JSON: what goes on on stderr, the result on stdout", async () => {
    const h = await harness();
    withTerms(h);
    await runCommand(loginCommand(h.deps), {
      rawArgs: ["me@a.example", URL_A, "--no-wait", "--json"],
    });
    expect(JSON.parse(h.io.out[0] ?? "")).toEqual({
      status: "code_sent",
      url: URL_A,
      email: "me@a.example",
      expires_at: new Date(h.clock.now + 600_000).toISOString(),
      message: STARTED.message,
      next: "briefkasten login --code <code>",
    });
    expect(h.io.err).toEqual([STARTED.message]);
    // A new account without --accept-terms: the refusal names the documents; the code still waits.
    await runCommand(loginCommand(h.deps), { rawArgs: ["--code", "C", "--json"] });
    expect(JSON.parse(h.io.out[1] ?? "")).toEqual({
      error: {
        code: "terms_not_accepted",
        message: expect.stringContaining("pass --accept-terms"),
        details: CURRENT,
      },
    });
    expect(h.io.exitCode).toBe(1);
    await runCommand(loginCommand(h.deps), {
      rawArgs: ["--code", "C", "--accept-terms", "--json"],
    });
    expect(JSON.parse(h.io.out[2] ?? "")).toEqual({
      status: "signed_in",
      url: URL_A,
      tenant: "default",
      email: "me@a.example",
      message: SIGNED_IN.welcome,
    });
    expect(h.io.err.slice(1)).toEqual([
      `A new account accepts the terms (2026-12-04): ${CURRENT.terms_url}`,
      `and the privacy policy (2026-12-04): ${CURRENT.privacy_url}`,
    ]);
  });
});
