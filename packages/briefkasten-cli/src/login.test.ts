import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { credentialsOf } from "./connect";
import { login, loginArgs, loginCommand, logoutCommand, useCommand } from "./login";
import { loginLines } from "./sign-in";
import { storedTarget } from "./targets";
import { harness, json, on, whoami, type Harness } from "./test-kit";

const URL_A = "https://a.example";
const TOKENS = { access_token: "acc", token_type: "Bearer", expires_in: 60, refresh_token: "ref" };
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

describe("loginArgs", () => {
  it("tells the email from the URL in either order", () => {
    expect(loginArgs(["me@a.example", URL_A])).toEqual({ email: "me@a.example", url: URL_A });
    expect(loginArgs([URL_A, "me@a.example"])).toEqual({ email: "me@a.example", url: URL_A });
    expect(loginArgs([undefined, ""])).toEqual({ email: undefined, url: undefined });
    expect(() => loginArgs(["nonsense"])).toThrow(/neither/);
  });
});

describe("login", () => {
  it("refuses a way the target does not offer", async () => {
    const h = await harness();
    methods(h, ["token"]);
    await expect(
      login(h.deps, { email: "me@a.example", url: URL_A }, { device: false, wait: true }),
    ).rejects.toThrow(/email/);
    await expect(login(h.deps, { url: URL_A }, { device: true, wait: true })).rejects.toThrow(
      /device/,
    );
    await expect(login(h.deps, { url: URL_A }, { device: false, wait: true })).rejects.toThrow(
      /email address/,
    );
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
    expect(loginLines(await login(h.deps, { url: URL_A }, { device: false, wait: true }))).toEqual([
      "the device sign-in was approved",
      `signed in to ${URL_A} (tenant default); it is now the current target`,
    ]);
    expect(await credentialsOf(h.deps).get(URL_A)).toMatchObject({
      access_token: "acc",
      tenant: "default",
    });
    h.routes.unshift(on("GET", "/api/v1/whoami", () => json(whoami({ tenant: null }))));
    answers.push(json(TOKENS));
    expect(loginLines(await login(h.deps, { url: URL_A }, { device: false, wait: true }))).toEqual([
      "the device sign-in was approved",
      `signed in to ${URL_A}; it is now the current target`,
    ]);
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
      await expect(login(h.deps, { url: URL_A }, { device: true, wait: true })).rejects.toThrow(
        message,
      );
    }
  });

  it("signs in with a token after checking it", async () => {
    const h = await harness();
    h.routes.push(on("GET", "/api/v1/whoami", () => json(whoami())));
    expect(
      await login(h.deps, { url: URL_A }, { device: false, wait: true, token: "bk_tok" }),
    ).toEqual({
      status: "signed_in",
      url: URL_A,
      tenant: "default",
      email: "ops@a.example",
      message: "the token is valid (ops@a.example)",
    });
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer bk_tok");
    const legal = { ...CURRENT, accepted: null, needs_acceptance: true };
    h.routes.unshift(on("GET", "/api/v1/whoami", () => json(whoami({ legal }))));
    expect(
      await login(h.deps, { url: URL_A }, { device: false, wait: true, token: "bk_tok" }),
    ).toMatchObject({ legal });
    expect(await credentialsOf(h.deps).get(URL_A)).toEqual({
      access_token: "bk_tok",
      tenant: "default",
    });
  });

  it("approves a device sign-in as the signed-in person", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    h.routes.push(on("POST", "/api/v1/auth/device/approve", () => json({ approved: true })));
    await expect(
      login(h.deps, {}, { device: false, wait: true, approve: "ABCD-EFGH" }),
    ).rejects.toThrow(/sign in/);
    await credentialsOf(h.deps).set(URL_A, { access_token: "mine" });
    expect(
      loginLines(await login(h.deps, {}, { device: false, wait: true, approve: "ABCD-EFGH" })),
    ).toEqual(["approved ABCD-EFGH"]);
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer mine");
    expect(await h.requests[0]?.json()).toEqual({ user_code: "ABCD-EFGH" });
    expect(
      await login(h.deps, {}, { device: false, wait: true, approve: "X", token: "given" }),
    ).toEqual({ status: "approved", url: URL_A, user_code: "X" });
  });

  it("needs no sign-in for the local target", async () => {
    const h = await harness();
    await expect(login(h.deps, {}, { device: false, wait: true, target: "local" })).rejects.toThrow(
      /local/,
    );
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
      "the token is valid (admin token)",
      `signed in to ${URL_A}; it is now the current target`,
      JSON.stringify(
        {
          status: "signed_in",
          url: URL_A,
          tenant: null,
          message: "the token is valid (admin token)",
        },
        null,
        2,
      ),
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
