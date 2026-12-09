import {
  PUSH_DELIVERY,
  canonicalJson,
  toBase64Url,
  type DesiredConfig,
  type Token,
} from "briefkasten";
import { describe, expect, it } from "vitest";
import { pulledConfigSource, storeConfigSource } from "./config-store";
import { UNLIMITED, settingsFor, tenant } from "./test-kit";
import { memoryStores } from "./memory";

function config(name: string, version = 1): DesiredConfig {
  return {
    schema: 4,
    tenant: name,
    version,
    issuedAt: "2026-12-03T09:00:00.000Z",
    status: "active",
    plan: "free",
    limits: UNLIMITED,
    projects: [{ name: "shop", sources: [], routes: [] }],
    subscribers: [],
  };
}

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("Ed25519 makes a key pair");
  }
  const publicKey = toBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  );
  const envelope = async (desired: DesiredConfig) => ({
    config: desired,
    signature: {
      alg: "Ed25519" as const,
      keyId: "k1",
      value: toBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            new TextEncoder().encode(canonicalJson(desired)),
          ),
        ),
      ),
    },
  });
  return { publicKey, envelope };
}

describe("tenants the instance keeps itself", () => {
  it("are created, changed through mutations and the admin, replaced and deleted", async () => {
    const settings = await settingsFor({ mode: "multi" });
    const { kv } = memoryStores();
    const source = storeConfigSource({ settings: () => Promise.resolve(settings), kv });
    const admin = source.tenants;
    expect(await source.readOnly()).toBeUndefined();
    await admin?.create(tenant("t_a"));
    await source.apply("t_a", { kind: "project.create", project: "web" });
    await source.apply("t_a", {
      kind: "source.create",
      project: "web",
      source: "gh",
      adapter: "github",
      options: {},
      secret: "s",
      at: 0,
    });
    const token: Token = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "0".repeat(64),
      createdAt: "now",
      endpoint: null,
      delivery: { mode: "all", receipts: null },
    };
    await source.apply("t_a", { kind: "token.create", name: "laptop", token });
    await admin?.update("t_a", { plan: "pro" });
    expect((await source.load()).tenants).toMatchObject([
      {
        name: "t_a",
        plan: "pro",
        version: 5,
        projects: { web: { sources: { gh: { secrets: [{ value: "s", expiresAt: null }] } } } },
        tokens: { laptop: token },
      },
    ]);
    const one = {
      mode: "one",
      strategy: { kind: "random" },
      prefetch: null,
      receipts: null,
    } as const;
    await source.apply("t_a", { kind: "token.update", name: "laptop", delivery: one });
    expect((await source.load()).tenants[0]?.tokens["laptop"]?.delivery).toEqual(one);
    await source.apply("t_a", {
      kind: "token.update",
      name: "laptop",
      delivery: PUSH_DELIVERY,
      endpoint: {
        kind: "set",
        id: "ep_a",
        url: "https://app.example.com/hook",
        secret: "w1",
        at: 0,
      },
    });
    await source.apply("t_a", {
      kind: "token.update",
      name: "laptop",
      endpoint: { kind: "change", rotate: { secret: "w2", graceSeconds: 60, at: 1000 } },
    });
    expect((await source.load()).tenants[0]?.tokens["laptop"]?.endpoint).toEqual({
      id: "ep_a",
      url: "https://app.example.com/hook",
      secrets: [
        { value: "w2", expiresAt: null },
        { value: "w1", expiresAt: new Date(61_000).toISOString() },
      ],
    });
    await source.apply("t_a", {
      kind: "token.update",
      name: "laptop",
      endpoint: { kind: "remove" },
    });
    expect((await source.load()).tenants[0]?.tokens["laptop"]?.endpoint).toBeNull();
    expect(await admin?.replace(config("t_b", 7))).toBe(7);
    await admin?.delete("t_a");
    expect((await source.load()).tenants.map((each) => each.name)).toEqual(["t_b"]);
    await expect(source.apply("t_a", { kind: "project.create", project: "web" })).rejects.toThrow(
      "no tenant t_a",
    );
    await kv.put("tenant:t_broken", JSON.stringify({ name: 1 }));
    expect((await source.load()).tenants.map((each) => each.name)).toEqual(["t_b"]);
    await expect(admin?.update("t_broken", { plan: "x" })).rejects.toThrow("no tenant t_broken");
  });
});

describe("tenants pulled from a control plane", () => {
  it("are the signed ones it answers; one it no longer names is dropped", async () => {
    const keys = await signer();
    const settings = await settingsFor({
      mode: "multi",
      controlPlane: { keys: { k1: keys.publicKey } },
    });
    const { kv } = memoryStores();
    let answer: unknown = {
      tenants: [await keys.envelope(config("t_a")), await keys.envelope(config("t_b"))],
    };
    const seen: Request[] = [];
    const logs: string[] = [];
    const source = pulledConfigSource({
      settings: () => Promise.resolve(settings),
      kv,
      url: "https://control.example/tenants",
      token: "pull-token",
      fetch: (request) => {
        seen.push(request);
        return Promise.resolve(Response.json(answer));
      },
      log: (line) => logs.push(line),
    });
    expect((await source.load()).tenants.map((each) => each.name)).toEqual(["t_a", "t_b"]);
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer pull-token");
    answer = { tenants: [await keys.envelope(config("t_b", 2))] };
    expect((await source.load()).tenants).toMatchObject([{ name: "t_b", version: 2 }]);
    expect(await source.readOnly()).toBe(
      "this instance's tenants come from its control plane: change them there",
    );
    await expect(source.apply("t_b", { kind: "project.create", project: "x" })).rejects.toThrow(
      "change them there",
    );
    expect(logs).toEqual([]);
  });

  it("keep routing on the last accepted ones when the control plane is away or answers wrong", async () => {
    const keys = await signer();
    const settings = await settingsFor({
      mode: "multi",
      controlPlane: { keys: { k1: keys.publicKey } },
    });
    const { kv } = memoryStores();
    let status = 200;
    const logs: string[] = [];
    const source = pulledConfigSource({
      settings: () => Promise.resolve(settings),
      kv,
      url: "https://control.example/tenants",
      fetch: async (request) => {
        expect(request.headers.get("authorization")).toBeNull();
        return status === 200
          ? Response.json({ tenants: [await keys.envelope(config("t_a"))] })
          : new Response("down", { status });
      },
      log: (line) => logs.push(line),
    });
    await source.load();
    status = 503;
    expect((await source.load()).tenants.map((each) => each.name)).toEqual(["t_a"]);
    expect(logs).toEqual([
      "pulling tenants from https://control.example/tenants failed, keeping the last ones: the control plane answered 503",
    ]);
    const keyless = pulledConfigSource({
      settings: () => settingsFor({ mode: "multi" }),
      kv: memoryStores().kv,
      url: "https://control.example/tenants",
      fetch: async () => Response.json({ tenants: [await keys.envelope(config("t_a"))] }),
      log: (line) => logs.push(line),
    });
    expect((await keyless.load()).tenants).toEqual([]);
    expect(logs.at(-1)).toContain("unknown signing key k1");
    const unreachable = pulledConfigSource({
      settings: () => settingsFor({ mode: "multi" }),
      kv: memoryStores().kv,
      url: "http://127.0.0.1:1/tenants",
      log: (line) => logs.push(line),
    });
    expect((await unreachable.load()).tenants).toEqual([]);
    expect(logs.at(-1)).toContain("pulling tenants from http://127.0.0.1:1/tenants failed");
  });
});
