import { describe, expect, it } from "vitest";
import { connect, credentialsOf, givenToken, tokenSource, withConnection } from "./connect";
import { harness, json, on } from "./test-kit";

const URL_A = "https://a.example";
const SESSION = {
  access_token: "new-access",
  token_type: "Bearer",
  expires_in: 3600,
  refresh_token: "new-refresh",
};

describe("givenToken", () => {
  it("prefers --token, then BRIEFKASTEN_TOKEN", async () => {
    const { deps } = await harness({ BRIEFKASTEN_TOKEN: "env" });
    expect(givenToken(deps, "flag")).toBe("flag");
    expect(givenToken(deps, "")).toBe("env");
    const bare = await harness();
    expect(givenToken(bare.deps, undefined)).toBeUndefined();
  });
});

describe("tokenSource", () => {
  it("answers a given token, nothing without credentials, and a fresh stored one as is", async () => {
    const { deps, clock } = await harness();
    const store = credentialsOf(deps);
    expect(await tokenSource(deps, URL_A, "given", store)()).toBe("given");
    expect(await tokenSource(deps, URL_A, undefined, store)()).toBeUndefined();
    await store.set(URL_A, {
      access_token: "kept",
      expires_at: clock.now + 120_000,
      refresh_token: "r",
    });
    expect(await tokenSource(deps, URL_A, undefined, store)()).toBe("kept");
    await store.set(URL_A, { access_token: "forever" });
    expect(await tokenSource(deps, URL_A, undefined, store)()).toBe("forever");
    await store.set(URL_A, { access_token: "stale", expires_at: 0 });
    expect(await tokenSource(deps, URL_A, undefined, store)()).toBe("stale");
  });

  it("refreshes an expired token and stores the rotated one", async () => {
    const { deps, routes, clock, requests } = await harness();
    routes.push(on("POST", "/api/v1/auth/token", () => json(SESSION)));
    const store = credentialsOf(deps);
    await store.set(URL_A, {
      access_token: "old",
      expires_at: clock.now,
      refresh_token: "old-refresh",
      tenant: "t1",
      email: "me@x.example",
    });
    expect(await tokenSource(deps, URL_A, undefined, store)()).toBe("new-access");
    expect(await requests[0]?.json()).toEqual({
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
    });
    expect(await store.get(URL_A)).toEqual({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_at: clock.now + 3_600_000,
      tenant: "t1",
      email: "me@x.example",
    });
  });
});

describe("connect", () => {
  it("opens the local gateway for the local target and closes it", async () => {
    const harnessed = await harness({ BRIEFKASTEN_URL: "local" });
    harnessed.local.answer = () => ({ projects: [] });
    const result = await withConnection(harnessed.deps, {}, async (connection) => {
      expect(connection.target.kind).toBe("local");
      expect(await connection.token()).toBeUndefined();
      return await connection.caller.call("projects.list", {});
    });
    expect(result).toEqual({ projects: [] });
    expect(harnessed.local.closed).toBe(1);
  });

  it("calls a remote target with the token, as a tenant when asked", async () => {
    const { deps, routes, requests } = await harness();
    routes.push(on("GET", "/api/v1/projects", () => json({ projects: [] })));
    const connection = await connect(deps, { target: URL_A, token: "tok", tenant: "t_acme" });
    expect(await connection.caller.call("projects.list", {})).toEqual({ projects: [] });
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer tok");
    expect(requests[0]?.headers.get("briefkasten-tenant")).toBe("t_acme");
    expect(await connection.token()).toBe("tok");
    await connection.close();
    const plain = await connect(deps, { target: URL_A });
    expect(plain.target).toEqual({ kind: "remote", url: URL_A });
  });
});
