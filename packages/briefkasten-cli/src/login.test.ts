import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { credentialsOf } from "./connect";
import { login, loginArgs, loginCommand, logoutCommand, useCommand } from "./login";
import { storedTarget } from "./targets";
import { harness, json, on, whoami, type Harness } from "./test-kit";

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
const DEVICE = {
  device_code: "dev",
  user_code: "ABCD-EFGH",
  verification_uri: `${URL_A}/device`,
  verification_uri_complete: `${URL_A}/device?code=ABCD-EFGH`,
  expires_in: 60,
  interval: 5,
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

describe("accepting the terms", () => {
  it("prints the terms a refusal names, accepts on the key, and sends the same code with the versions shown", async () => {
    const h = await harness();
    withTerms(h, { listed: OLD });
    h.io.terms.push("accept");
    expect(await login(h.deps, EMAIL, { device: false, code: "C" })).toContain("signed in to");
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
    await login(h.deps, EMAIL, { device: false, code: "C" });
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
    await expect(login(moving.deps, EMAIL, { device: false, code: "C" })).rejects.toThrow(
      "refused: terms_version_mismatch",
    );
    expect(await verifies(moving)).toHaveLength(3);
  });

  it("stops with a clear message when the person quits", async () => {
    const h = await harness();
    withTerms(h, { listed: false, details: false });
    h.io.terms.push("quit");
    await expect(login(h.deps, EMAIL, { device: false, code: "C" })).rejects.toThrow(
      "the terms were not accepted: no account was made",
    );
    expect(h.io.out).toContain("This instance asks a new account to accept its terms.");
    expect(await storedTarget(h.deps)).toBeUndefined();
  });

  it("names --accept-terms without a terminal, instead of waiting", async () => {
    const h = await harness();
    withTerms(h);
    await expect(login(h.deps, EMAIL, { device: false, code: "C" })).rejects.toThrow(
      "pass --accept-terms",
    );
  });

  it("accepts up front with --accept-terms, or acceptTerms in --params, with no prompt", async () => {
    const h = await harness();
    withTerms(h);
    await login(h.deps, EMAIL, { device: false, code: "C", acceptTerms: true });
    expect(await verifies(h)).toEqual([expect.objectContaining(ACCEPTED)]);
    const params = await harness();
    withTerms(params);
    await runCommand(loginCommand(params.deps), {
      rawArgs: ["me@a.example", URL_A, "--params", '{"code":"C","acceptTerms":true}'],
    });
    expect(await verifies(params)).toEqual([expect.objectContaining({ code: "C", ...ACCEPTED })]);
    const flag = await harness();
    withTerms(flag);
    await runCommand(loginCommand(flag.deps), {
      rawArgs: ["me@a.example", URL_A, "--code", "C", "--accept-terms"],
    });
    expect(await verifies(flag)).toEqual([expect.objectContaining(ACCEPTED)]);
  });

  it("with --accept-terms, accepts the current versions when the listed ones are stale, without a prompt", async () => {
    const h = await harness();
    withTerms(h, { listed: OLD });
    await login(h.deps, EMAIL, { device: false, code: "C", acceptTerms: true });
    expect(await verifies(h)).toEqual([
      expect.objectContaining({ terms_version: "2026-11-01" }),
      expect.objectContaining(ACCEPTED),
    ]);
    const unlisted = await harness();
    withTerms(unlisted, { listed: false });
    await login(unlisted.deps, EMAIL, { device: false, code: "C", acceptTerms: true });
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
    await expect(login(h.deps, EMAIL, { device: false, code: "C" })).rejects.toThrow(
      "the code is wrong",
    );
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
    await expect(
      login(refused.deps, EMAIL, { device: false, code: "C", acceptTerms: true }),
    ).rejects.toThrow("accept the terms first");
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
    const message = await login(h.deps, EMAIL, { device: false, code: "C" });
    expect(message).toContain(
      `The terms changed since you accepted them: ${CURRENT.terms_url} (2026-12-04) and ${CURRENT.privacy_url} (2026-12-04).`,
    );
    expect(await storedTarget(h.deps)).toBe(URL_A);
  });
});

describe("loginArgs", () => {
  it("tells the email from the URL in either order", () => {
    expect(loginArgs(["me@a.example", URL_A])).toEqual({ email: "me@a.example", url: URL_A });
    expect(loginArgs([URL_A, "me@a.example"])).toEqual({ email: "me@a.example", url: URL_A });
    expect(loginArgs([undefined, ""])).toEqual({ email: undefined, url: undefined });
    expect(() => loginArgs(["nonsense"])).toThrow(/neither/);
  });
});

describe("login", () => {
  it("signs in with an emailed code given as a flag, and makes the target current", async () => {
    const h = await harness();
    methods(h, ["token", "email_code"]);
    h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    h.routes.push(on("POST", "/api/v1/auth/email/verify", () => json(SIGNED_IN)));
    const message = await login(
      h.deps,
      { email: "me@a.example", url: URL_A },
      { device: false, code: " XSU1-SI2A " },
    );
    expect(message).toBe(
      `welcome to briefkasten cloud [free plan]\nsigned in to ${URL_A} (tenant default); it is now the current target`,
    );
    expect(h.io.out).toEqual([STARTED.message]);
    expect(await h.requests[2]?.json()).toEqual({
      login_id: "r1",
      code: "XSU1-SI2A",
      client_name: "briefkasten CLI",
    });
    expect(await credentialsOf(h.deps).get(URL_A)).toEqual({
      access_token: "acc",
      refresh_token: "ref",
      expires_at: h.clock.now + 60_000,
      tenant: "default",
      email: "me@a.example",
    });
    expect(await storedTarget(h.deps)).toBe(URL_A);
  });

  it("prompts for the code, and names the flag when it cannot", async () => {
    const h = await harness();
    methods(h, ["email_code"]);
    h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    h.routes.push(on("POST", "/api/v1/auth/email/verify", () => json(SIGNED_IN)));
    h.io.answers.push("CODE");
    await login(h.deps, { email: "me@a.example", url: URL_A }, { device: false });
    await expect(
      login(h.deps, { email: "me@a.example", url: URL_A }, { device: false }),
    ).rejects.toThrow(/--code/);
  });

  it("asks for the second factor when the account has one", async () => {
    const h = await harness();
    methods(h, ["email_code"]);
    h.routes.push(on("POST", "/api/v1/auth/email/start", () => json(STARTED)));
    h.routes.push(
      on("POST", "/api/v1/auth/email/verify", () =>
        json({
          status: "mfa_required",
          mfa_token: "m1",
          expires_in: 300,
          methods: ["totp", "recovery_code"],
        }),
      ),
    );
    h.routes.push(on("POST", "/api/v1/auth/mfa", () => json(SIGNED_IN)));
    h.io.answers.push("123456");
    expect(
      await login(h.deps, { email: "me@a.example", url: URL_A }, { device: false, code: "C" }),
    ).toMatch(/^welcome/);
    expect(await h.requests.at(-1)?.json()).toEqual({ mfa_token: "m1", code: "123456" });
    await login(
      h.deps,
      { email: "me@a.example", url: URL_A },
      { device: false, code: "C", mfa: "654321" },
    );
    expect(await h.requests.at(-1)?.json()).toEqual({ mfa_token: "m1", code: "654321" });
    await expect(
      login(h.deps, { email: "me@a.example", url: URL_A }, { device: false, code: "C" }),
    ).rejects.toThrow(/--mfa/);
  });

  it("refuses a way the target does not offer", async () => {
    const h = await harness();
    methods(h, ["token"]);
    await expect(
      login(h.deps, { email: "me@a.example", url: URL_A }, { device: false }),
    ).rejects.toThrow(/email/);
    await expect(login(h.deps, { url: URL_A }, { device: true })).rejects.toThrow(/device/);
    await expect(login(h.deps, { url: URL_A }, { device: false })).rejects.toThrow(/email address/);
  });

  it("signs in with a device code, waiting while it is pending and slowing down when told", async () => {
    const h = await harness();
    methods(h, ["email_code", "device_code"]);
    h.routes.push(on("POST", "/api/v1/auth/device", () => json(DEVICE)));
    const answers = [
      json({ error: "authorization_pending" }, 400),
      json({ error: "slow_down" }, 400),
      json(TOKENS),
    ];
    h.routes.push(on("POST", "/api/v1/auth/token", () => answers.shift() ?? json({}, 500)));
    h.routes.push(on("GET", "/api/v1/whoami", () => json(whoami())));
    const start = h.clock.now;
    expect(await login(h.deps, { url: URL_A }, { device: false })).toBe(
      `the device sign-in was approved\nsigned in to ${URL_A} (tenant default); it is now the current target`,
    );
    expect(await credentialsOf(h.deps).get(URL_A)).toMatchObject({
      access_token: "acc",
      tenant: "default",
    });
    h.routes.unshift(on("GET", "/api/v1/whoami", () => json(whoami({ tenant: null }))));
    answers.push(json(TOKENS));
    expect(await login(h.deps, { url: URL_A }, { device: false })).toBe(
      `the device sign-in was approved\nsigned in to ${URL_A}; it is now the current target`,
    );
    expect(h.clock.now - start).toBe(5_000 + 5_000 + 10_000 + 5_000);
    expect(h.io.out.slice(0, 2)).toEqual([
      `Open ${URL_A}/device and enter the code ABCD-EFGH`,
      `  (or open ${URL_A}/device?code=ABCD-EFGH)`,
    ]);
  });

  it("stops on a denied or expired device code, and passes other failures on", async () => {
    const cases: [Response, RegExp][] = [
      [json({ error: "access_denied" }, 400), /denied/],
      [json({ error: "expired_token" }, 400), /expired/],
      [json({ error: "authorization_pending" }, 400), /expired/],
      [json({ error: { code: "unavailable", message: "down" } }, 501), /down/],
    ];
    for (const [answer, message] of cases) {
      const h = await harness();
      methods(h, ["device_code"]);
      h.routes.push(on("POST", "/api/v1/auth/device", () => json(DEVICE)));
      h.routes.push(on("POST", "/api/v1/auth/token", () => answer.clone()));
      await expect(login(h.deps, { url: URL_A }, { device: true })).rejects.toThrow(message);
    }
  });

  it("signs in with a token after checking it", async () => {
    const h = await harness();
    h.routes.push(on("GET", "/api/v1/whoami", () => json(whoami())));
    expect(await login(h.deps, { url: URL_A }, { device: false, token: "bk_tok" })).toBe(
      `signed in to ${URL_A} as ops@a.example`,
    );
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer bk_tok");
    expect(await credentialsOf(h.deps).get(URL_A)).toEqual({
      access_token: "bk_tok",
      tenant: "default",
    });
  });

  it("approves a device sign-in as the signed-in person", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    h.routes.push(on("POST", "/api/v1/auth/device/approve", () => json({ approved: true })));
    await expect(login(h.deps, {}, { device: false, approve: "ABCD-EFGH" })).rejects.toThrow(
      /sign in/,
    );
    await credentialsOf(h.deps).set(URL_A, { access_token: "mine" });
    expect(await login(h.deps, {}, { device: false, approve: "ABCD-EFGH" })).toBe(
      "approved ABCD-EFGH",
    );
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer mine");
    expect(await h.requests[0]?.json()).toEqual({ user_code: "ABCD-EFGH" });
    expect(await login(h.deps, {}, { device: false, approve: "X", token: "given" })).toBe(
      "approved X",
    );
  });

  it("needs no sign-in for the local target", async () => {
    const h = await harness();
    await expect(login(h.deps, {}, { device: false, target: "local" })).rejects.toThrow(/local/);
  });
});

describe("the login, logout and use commands", () => {
  it("prints the outcome, as JSON when asked", async () => {
    const h = await harness();
    h.routes.push(
      on("GET", "/api/v1/whoami", () =>
        json(
          whoami({
            account: null,
            tenant: null,
            principal: { kind: "admin", scopes: ["admin"], readOnly: false },
          }),
        ),
      ),
    );
    await runCommand(loginCommand(h.deps), { rawArgs: [URL_A, "--token", "t"] });
    await runCommand(loginCommand(h.deps), { rawArgs: [URL_A, "--token", "t", "--json"] });
    expect(h.io.out).toEqual([
      `signed in to ${URL_A} as admin`,
      JSON.stringify({ ok: true, message: `signed in to ${URL_A} as admin` }, null, 2),
    ]);
  });

  it("signs out: ends the session on the target and forgets it", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    h.routes.push(on("POST", "/api/v1/auth/logout", () => json({ ok: true })));
    await credentialsOf(h.deps).set(URL_A, { access_token: "a", refresh_token: "r" });
    await runCommand(logoutCommand(h.deps), { rawArgs: [] });
    expect(await h.requests[0]?.json()).toEqual({ refresh_token: "r" });
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer a");
    expect(await credentialsOf(h.deps).get(URL_A)).toBeUndefined();
    await runCommand(logoutCommand(h.deps), { rawArgs: ["--json"] });
    expect(h.requests).toHaveLength(1);
    expect(h.io.out).toEqual([
      `signed out of ${URL_A}`,
      JSON.stringify({ ok: true, message: `signed out of ${URL_A}` }, null, 2),
    ]);
  });

  it("chooses a target", async () => {
    const h = await harness();
    await runCommand(useCommand(h.deps), { rawArgs: ["local"] });
    expect(await storedTarget(h.deps)).toBe("local");
    await runCommand(useCommand(h.deps), { rawArgs: ["ftp://x"] });
    await runCommand(useCommand(h.deps), { rawArgs: [] });
    expect(h.io.exitCode).toBe(1);
    expect(h.io.err[1]).toBe("error: missing the target: local or a URL");
    expect(h.io.out).toEqual(["now using local"]);
  });
});
