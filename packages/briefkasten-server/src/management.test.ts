import { adapterRegistry } from "@briefkasten/presets";
import {
  DeviceFlowError,
  PUSH_DELIVERY,
  WEBHOOK_HEADERS,
  canonicalJson,
  verifyWebhook,
  toBase64Url,
  type ConfigSource,
  type DesiredConfig,
  type Principal,
} from "briefkasten";
import { describe, expect, it, vi } from "vitest";
import { Login } from "./auth";
import {
  NOW,
  UNLIMITED,
  delivery,
  echoAdapter,
  loose,
  multi,
  outbox,
  personal,
  tenant,
  memoryConfig,
  settingsFor,
  tokenFor,
  world,
  type World,
} from "./test-kit";
import { Ingest } from "./ingest";
import { Budget, RateLimiter } from "./limits";
import { createHandlers } from "./management";
import type { Handlers } from "./management-scope";
import { memoryStores } from "./memory";
import { Instances, stateOf } from "./state";
import { createDispatcher } from "./delivery/dispatcher";
import { deliveryDriver } from "./delivery/driver";
import { pushEndpoints } from "./delivery/endpoints";
import { offlinePush } from "./test/dispatch-kit";
import { Fanout } from "./stream";

/** The handlers on their own, for what the gateway never lets through to them. */
async function handlers(): Promise<Handlers> {
  const settings = await settingsFor({ mode: "personal", auth: { device: true } });
  const config = memoryConfig(settings, [tenant("default")]);
  const state = stateOf(await config.load());
  const { events, kv, delivery: deliveryStore } = memoryStores();
  const runtime = { now: () => NOW, random: (size: number) => new Uint8Array(size) };
  const instances = new Instances(adapterRegistry([]), Date.now);
  const fanout = new Fanout();
  const budget = new Budget(events, runtime.now);
  const driver = deliveryDriver({
    dispatcher: createDispatcher({
      store: deliveryStore,
      events,
      runtime,
      tenant: (name) => state.tenants.get(name),
    }),
    events,
    wakeAt: () => undefined,
    log: () => undefined,
  });
  const push = offlinePush(runtime);
  return createHandlers({
    state: () => state,
    config,
    reload: () => Promise.resolve(),
    instances,
    adapters: adapterRegistry([]),
    store: events,
    delivery: deliveryStore,
    fanout,
    driver,
    endpoints: pushEndpoints({
      driver,
      store: deliveryStore,
      push,
      tenant: (name) => state.tenants.get(name),
      log: () => undefined,
    }),
    push,
    ingest: new Ingest({
      state: () => state,
      instances,
      store: events,
      kv,
      fanout,
      driver,
      limiter: new RateLimiter(runtime.now),
      budget,
      runtime,
      log: () => undefined,
    }),
    login: new Login({ kv, runtime, state: () => state }),
    budget,
    runtime,
    startSource: () => Promise.resolve(),
  });
}

describe("a handler called without what the gateway checks first", () => {
  it("needs a caller, and a grant's own field", async () => {
    const all = await handlers();
    expect(() => all.whoami({}, {})).toThrow("a bearer token is required");
    await expect(all["auth.token"]({ grant_type: "refresh_token" }, {})).rejects.toThrow(
      "the session ended",
    );
    await expect(
      all["auth.token"]({ grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, {}),
    ).rejects.toBeInstanceOf(DeviceFlowError);
  });
});

const ADMIN: Principal = { kind: "admin", name: "root" };
const MANAGER: Principal = {
  kind: "tenant",
  tenant: "default",
  scope: "manage",
  name: "admin",
  project: null,
  filters: [],
};
const LIMITED: Principal = { ...MANAGER, project: "web" };
const ACME: Principal = { ...MANAGER, tenant: "t_acme", name: "ops" };

function hook(on: World, path: string, events: unknown, secret = "s3cret"): Promise<Response> {
  const sent = delivery(secret, events);
  return on.gateway.publicFetch(
    new Request(`https://hooks.example.com${path}`, {
      method: "POST",
      headers: sent.headers,
      body: sent.body,
    }),
  );
}

async function keyPair(): Promise<{
  readonly publicKey: string;
  sign(config: DesiredConfig): Promise<string>;
}> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("Ed25519 makes a key pair");
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    publicKey: toBase64Url(raw),
    sign: async (config) =>
      toBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            new TextEncoder().encode(canonicalJson(config)),
          ),
        ),
      ),
  };
}

function desired(version: number, more: Partial<DesiredConfig> = {}): DesiredConfig {
  return {
    schema: 4,
    tenant: "t_new",
    version,
    issuedAt: "2026-12-03T09:00:00.000Z",
    status: "active",
    plan: "free",
    limits: UNLIMITED,
    projects: [
      {
        name: "shop",
        sources: [
          {
            name: "github",
            adapter: "echo",
            options: {},
            secrets: [{ value: "whsec_x", expiresAt: null }],
          },
        ],
        routes: [],
      },
    ],
    subscribers: [],
    ...more,
  };
}

/** Limits that hold events over the month's budget. */
function holding(eventsPerMonth: number | null): typeof UNLIMITED {
  return { ...UNLIMITED, eventsPerMonth, overLimit: "hold" };
}

/** A personal instance whose tenant has one event a month, already used. */
async function budgeted(overLimit: "hold" | "refuse"): Promise<World> {
  const spent = await personal({
    tenants: [
      tenant("default", {
        limits: { ...UNLIMITED, eventsPerMonth: 1, overLimit },
        projects: {
          web: {
            sources: {
              hook: {
                adapter: "echo",
                options: {},
                secrets: [{ value: "s3cret", expiresAt: null }],
              },
            },
            routes: [],
          },
        },
        tokens: { watcher: await tokenFor("sub-token", "subscribe") },
      }),
    ],
  });
  await hook(spent, "/hooks/web/hook", { event: "ping", target: "first" });
  return spent;
}

describe("the tenant a call acts on", () => {
  it("is the token's own, the one an admin names, or the implicit one", async () => {
    const own = await personal();
    expect(await own.gateway.call("projects.list", {}, MANAGER)).toEqual({
      projects: [
        { name: "default", sources: 0 },
        { name: "web", sources: 1 },
      ],
    });
    expect(await own.gateway.call("projects.list", {}, ADMIN)).toEqual({
      projects: [
        { name: "default", sources: 0 },
        { name: "web", sources: 1 },
      ],
    });
    await expect(own.gateway.call("projects.list", {}, MANAGER, "t_other")).rejects.toThrow(
      "this token belongs to another tenant",
    );
    const hosted = await multi();
    await expect(hosted.gateway.call("projects.list", {}, ADMIN)).rejects.toThrow(
      "an admin token names the tenant",
    );
    await expect(hosted.gateway.call("projects.list", {}, ADMIN, "t_none")).rejects.toThrow(
      "no tenant t_none",
    );
    const empty = await world({ document: { mode: "personal" }, tenants: [] });
    await expect(empty.gateway.call("projects.list", {}, ADMIN)).rejects.toThrow(
      "no tenant default",
    );
  });

  it("limits a token limited to one project to that project", async () => {
    const limited = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: { sources: {}, routes: [] },
            api: { sources: {}, routes: [] },
          },
        }),
      ],
    });
    expect(await limited.gateway.call("projects.list", {}, LIMITED)).toEqual({
      projects: [{ name: "web", sources: 0 }],
    });
    await expect(limited.gateway.call("sources.list", { project: "api" }, LIMITED)).rejects.toThrow(
      "this token is limited to project web",
    );
    await expect(
      limited.gateway.call("projects.create", { name: "more" }, LIMITED),
    ).rejects.toThrow("limited to project web");
    await expect(
      limited.gateway.call("sources.list", { project: "none" }, MANAGER),
    ).rejects.toThrow("no project none");
  });
});

describe("signing in", () => {
  it("mails a code to an owner, trades it for a session, refreshes and ends it", async () => {
    const mail = outbox();
    const signing = await personal({
      document: { auth: { email: true } },
      deps: { mailer: mail },
      tenants: [tenant("default", { owners: ["ada@example.com"] })],
    });
    const started = await signing.gateway.call(
      "auth.email.start",
      { email: "ada@example.com" },
      MANAGER,
    );
    const code = /code is (\S+)\./.exec(mail.sent[0]?.text ?? "")?.[1] ?? "";
    const signedIn = await signing.gateway.call(
      "auth.email.verify",
      { login_id: started.login_id, code },
      ADMIN,
    );
    expect(signedIn).toMatchObject({ status: "signed_in", tenant: "default" });
    const refresh = signedIn.status === "signed_in" ? signedIn.refresh_token : "";
    const refreshed = await signing.gateway.call(
      "auth.token",
      { grant_type: "refresh_token", refresh_token: refresh },
      ADMIN,
    );
    expect(refreshed.token_type).toBe("Bearer");
    expect(
      await signing.gateway.call("auth.logout", { refresh_token: refreshed.refresh_token }, ADMIN),
    ).toEqual({
      ok: true,
    });
    await expect(
      signing.gateway.call("auth.mfa", { mfa_token: "m", code: "1" }, ADMIN),
    ).rejects.toThrow("second factor");
  });

  it("signs a device in once a manager approves the code it shows", async () => {
    const devices = await personal({ document: { auth: { device: true } } });
    const device = await devices.gateway.call("auth.device.start", {}, ADMIN);
    expect(
      await devices.gateway.call("auth.device.approve", { user_code: device.user_code }, MANAGER),
    ).toEqual({
      approved: true,
    });
    const tokens = await devices.gateway.call(
      "auth.token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
      },
      ADMIN,
    );
    expect(tokens.access_token).toMatch(/^bka_/);
  });
});

describe("a change", () => {
  it("says so when its tenant is gone by the time the config is read again", async () => {
    const settings = await settingsFor({ mode: "personal" });
    const kept = memoryConfig(settings, [tenant("default")]);
    let gone = false;
    const vanishing: ConfigSource = {
      load: async () => {
        const loaded = await kept.load();
        return gone ? { ...loaded, tenants: [] } : loaded;
      },
      readOnly: () => kept.readOnly(),
      apply: async (name, mutation) => {
        await kept.apply(name, mutation);
        gone = true;
      },
    };
    const self = await world({
      document: { mode: "personal" },
      tenants: [],
      deps: { config: vanishing },
    });
    await expect(self.gateway.call("projects.create", { name: "web" }, MANAGER)).rejects.toThrow(
      "no tenant default",
    );
  });
});

describe("whoami", () => {
  it("says who a token is: an admin, a person signed in, a token from the config", async () => {
    const self = await personal();
    expect(await self.gateway.call("whoami", {}, ADMIN)).toMatchObject({
      instance: {
        kind: "self-hosted",
        mode: "personal",
        url: "https://hooks.example.com",
        hooksUrl: "https://hooks.example.com",
      },
      account: null,
      tenant: null,
      principal: { kind: "admin", scopes: ["admin"] },
    });
    expect(
      await self.gateway.call("whoami", {}, { ...MANAGER, name: "ada@example.com" }),
    ).toMatchObject({
      account: { id: "ada@example.com", email: "ada@example.com" },
      tenant: { id: "default", status: "active" },
      plan: { id: "free", name: "free" },
      limits: UNLIMITED,
    });
    expect(await self.gateway.call("whoami", {}, MANAGER)).toMatchObject({ account: null });
    const bare = await personal({ document: { server: { port: 3000 } } });
    expect(await bare.gateway.call("whoami", {}, ADMIN)).toMatchObject({
      instance: { url: "", hooksUrl: "" },
    });
  });
});

describe("projects", () => {
  it("are created and deleted, except in single mode", async () => {
    const self = await personal();
    expect(await self.gateway.call("projects.create", { name: "api" }, MANAGER)).toEqual({
      name: "api",
    });
    expect(await self.gateway.call("projects.delete", { project: "api" }, MANAGER)).toEqual({
      deleted: true,
    });
    const listed = await self.gateway.call("projects.list", {}, MANAGER);
    expect(listed.projects.map((each) => each.name)).toEqual(["default", "web"]);
    const one = await personal({ document: { mode: "single" } });
    await expect(one.gateway.call("projects.create", { name: "api" }, MANAGER)).rejects.toThrow(
      "single mode has one project",
    );
    await expect(one.gateway.call("projects.delete", { project: "web" }, MANAGER)).rejects.toThrow(
      "cannot be deleted",
    );
  });
});

describe("the default project", () => {
  it("every tenant has, a pushed one and a new one too; it takes a source named nowhere else, and stays", async () => {
    const self = await personal({ tenants: [tenant("default")] });
    expect((await self.gateway.call("projects.list", {}, MANAGER)).projects).toEqual([
      { name: "default", sources: 0 },
    ]);
    const made = await self.gateway.call("sources.create", { adapter: "echo" }, MANAGER);
    expect(made).toMatchObject({
      project: "default",
      hookUrl: "https://hooks.example.com/hooks/default/echo",
    });
    expect(
      (await self.gateway.call("sources.test", { source: "echo" }, MANAGER)).event.project,
    ).toBe("default");
    await expect(
      self.gateway.call("projects.delete", { project: "default" }, MANAGER),
    ).rejects.toThrow("the default project always exists");
    await expect(
      self.gateway.call("projects.create", { name: "default" }, MANAGER),
    ).rejects.toThrow("project default exists");
    const hosted = await multi({ tenants: [] });
    await hosted.gateway.call("tenants.create", { name: "t_new" }, ADMIN);
    expect((await hosted.gateway.call("projects.list", {}, ADMIN, "t_new")).projects).toEqual([
      { name: "default", sources: 0 },
    ]);
  });
});

describe("sources", () => {
  it("are added with a generated Standard Webhooks secret or the provider's, and answer their hook URL", async () => {
    const started: string[] = [];
    const self = await personal({ adapters: [echoAdapter(started), loose] });
    const made = await self.gateway.call(
      "sources.create",
      { project: "web", adapter: "echo" },
      MANAGER,
    );
    expect(made).toEqual({
      project: "web",
      name: "echo",
      adapter: "echo",
      options: {},
      hookUrl: "https://hooks.example.com/hooks/web/echo",
      secret: expect.stringMatching(/^whsec_[A-Za-z0-9+/]{43}=$/),
    });
    const given = await self.gateway.call(
      "sources.create",
      {
        project: "web",
        adapter: "echo",
        name: "linear",
        options: { label: "x" },
        secret: "lin_wh_given_example",
      },
      MANAGER,
    );
    expect(given.secret).toBe("lin_wh_given_example");
    await expect(
      self.gateway.call(
        "sources.create",
        { project: "web", adapter: "echo", name: "short", secret: "too-short" },
        MANAGER,
      ),
    ).rejects.toThrow();
    expect(started).toEqual([
      "echo:https://hooks.example.com/hooks/web/echo",
      "linear:https://hooks.example.com/hooks/web/linear",
    ]);
    expect(
      (await self.gateway.call("sources.list", { project: "web" }, MANAGER)).sources.map(
        (each) => each.name,
      ),
    ).toEqual(["hook", "echo", "linear"]);
    const anything = await self.gateway.call(
      "sources.create",
      { project: "web", adapter: "loose", name: "any", options: { apiToken: "t", region: "eu" } },
      MANAGER,
    );
    expect(anything.options).toEqual({ apiToken: "(hidden)", region: "eu" });
    await expect(
      self.gateway.call(
        "sources.create",
        { project: "web", adapter: "echo", options: { label: 1 } },
        MANAGER,
      ),
    ).rejects.toThrow("invalid options for echo");
    await expect(
      self.gateway.call("sources.create", { project: "web", adapter: "nope" }, MANAGER),
    ).rejects.toThrow("unknown adapter nope: install @briefkasten/adapter-nope");
  });

  it("are refused over the plan's limit, and twice by name when hook URLs name only the source", async () => {
    const limited = await personal({
      tenants: [
        tenant("default", {
          limits: { ...UNLIMITED, sources: 1 },
          projects: {
            web: {
              sources: {
                hook: { adapter: "echo", options: {}, secrets: [{ value: "a", expiresAt: null }] },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    await expect(
      limited.gateway.call("sources.create", { project: "web", adapter: "echo" }, MANAGER),
    ).rejects.toThrow("the plan allows 1 sources");
    const flat = await personal({
      document: { server: { port: 3000, hookPath: "/webhooks/:source" } },
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                hook: { adapter: "echo", options: {}, secrets: [{ value: "a", expiresAt: null }] },
              },
              routes: [],
            },
            api: { sources: {}, routes: [] },
          },
        }),
      ],
    });
    await expect(
      flat.gateway.call(
        "sources.create",
        { project: "api", adapter: "echo", name: "hook" },
        MANAGER,
      ),
    ).rejects.toThrow(
      "source hook exists in project web, and hook URLs (/webhooks/:source) name only the source",
    );
    expect(
      await flat.gateway.call(
        "sources.create",
        { project: "api", adapter: "echo", name: "other" },
        MANAGER,
      ),
    ).toMatchObject({
      hookUrl: "/webhooks/other",
    });
  });

  it("keep their old secret verifying for the grace window of a rotation, and drop it with none", async () => {
    const self = await personal();
    const post = (secret: string): Promise<Response> =>
      self.gateway.publicFetch(
        new Request("https://hooks.example.com/hooks/web/hook", {
          method: "POST",
          headers: { "x-signature": secret },
          body: JSON.stringify({ event: "ping", target: "a", body: {} }),
        }),
      );
    const rotated = await self.gateway.call(
      "sources.update",
      { project: "web", source: "hook", rotateSecret: true, graceSeconds: 3600 },
      MANAGER,
    );
    expect((await post(rotated.secret ?? "")).status).toBe(202);
    expect((await post("s3cret")).status).toBe(202);
    await self.gateway.call(
      "sources.update",
      { project: "web", source: "hook", secret: "another-secret-0001", graceSeconds: 0 },
      MANAGER,
    );
    expect((await post("another-secret-0001")).status).toBe(202);
    expect((await post(rotated.secret ?? "")).status).toBe(401);
  });

  it("send no sample when every secret expired", async () => {
    const self = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                hook: {
                  adapter: "echo",
                  options: {},
                  secrets: [{ value: "old", expiresAt: "2000-01-01T00:00:00.000Z" }],
                },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    await expect(
      self.gateway.call("sources.test", { project: "web", source: "hook" }, MANAGER),
    ).rejects.toThrow("hook has no live secret: rotate it");
  });

  it("change their options, rotate or set their secret, and are removed", async () => {
    const self = await personal();
    const rotated = await self.gateway.call(
      "sources.update",
      { project: "web", source: "hook", rotateSecret: true },
      MANAGER,
    );
    expect(rotated.secret).toMatch(/^whsec_/);
    const set = await self.gateway.call(
      "sources.update",
      { project: "web", source: "hook", options: { label: "l" }, secret: "given-secret-0001" },
      MANAGER,
    );
    expect(set).toMatchObject({ options: { label: "l" }, secret: null });
    const optionsOnly = await self.gateway.call(
      "sources.update",
      { project: "web", source: "hook", options: {} },
      MANAGER,
    );
    expect(optionsOnly).toMatchObject({ options: {}, secret: null });
    await expect(
      self.gateway.call(
        "sources.update",
        { project: "web", source: "hook", options: { label: 2 } },
        MANAGER,
      ),
    ).rejects.toThrow("invalid options");
    expect(
      await self.gateway.call("sources.delete", { project: "web", source: "hook" }, MANAGER),
    ).toEqual({ deleted: true });
    await expect(
      self.gateway.call("sources.delete", { project: "web", source: "hook" }, MANAGER),
    ).rejects.toThrow("no source hook in project web");
  });
});

describe("a source's test", () => {
  it("sends the adapter's sample through the ingest path, marked as a test", async () => {
    const self = await personal();
    const { event } = await self.gateway.call(
      "sources.test",
      { project: "web", source: "hook" },
      MANAGER,
    );
    expect(event).toMatchObject({
      adapter: "echo",
      event: "ping",
      target: "sample",
      test: true,
      held: false,
    });
    // Its fixed delivery id makes no repeat: a second test is published too, and the provider's
    // own delivery of that id is not dropped.
    const again = await self.gateway.call(
      "sources.test",
      { project: "web", source: "hook" },
      MANAGER,
    );
    expect(again.event.id).not.toBe(event.id);
    const real = delivery("s3cret", {
      event: "ping",
      target: "a",
      body: {},
      dedupe: { id: "sample-1", ttlSeconds: 60 },
    });
    const posted = await self.gateway.publicFetch(
      new Request("https://hooks.example.com/hooks/web/hook", {
        method: "POST",
        headers: real.headers,
        body: real.body,
      }),
    );
    expect(posted.status).toBe(202);
    expect((await self.store.list("default", { limit: 10 })).map((each) => each.target)).toEqual([
      "a",
      "sample",
      "sample",
    ]);
    await expect(
      self.gateway.call(
        "sources.test",
        { project: "web", source: "hook", event: "nothing" },
        MANAGER,
      ),
    ).rejects.toThrow("echo made no event of the sample nothing");
    await expect(
      self.gateway.call("sources.test", { project: "web", source: "hook", event: "push" }, MANAGER),
    ).rejects.toThrow("echo has no sample push; it has: ping, nothing");
  });

  it("says when an adapter has no samples, and follows the tenant's budget", async () => {
    const plain = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                any: { adapter: "loose", options: {}, secrets: [{ value: "a", expiresAt: null }] },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    await expect(
      plain.gateway.call("sources.test", { project: "web", source: "any" }, MANAGER),
    ).rejects.toThrow("loose has no samples");
    const spent = await budgeted("refuse");
    await expect(
      spent.gateway.call("sources.test", { project: "web", source: "hook" }, MANAGER),
    ).rejects.toThrow("this tenant used its events for the month");
    const held = await budgeted("hold");
    const { event } = await held.gateway.call(
      "sources.test",
      { project: "web", source: "hook" },
      MANAGER,
    );
    expect(event.held).toBe(true);
  });
});

describe("adapters", () => {
  it("lists those the instance can load, with their samples", async () => {
    const some = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                any: { adapter: "loose", options: {}, secrets: [{ value: "a", expiresAt: null }] },
                gone: { adapter: "gone", options: {}, secrets: [{ value: "b", expiresAt: null }] },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    const { adapters } = await some.gateway.call("adapters.list", {}, MANAGER);
    expect(adapters.map((each) => each.id)).toEqual(["echo", "loose"]);
    expect(adapters[0]).toMatchObject({
      id: "echo",
      name: "Echo",
      category: "generic",
      secret: { origin: "generated", format: "whsec" },
      samples: [
        { event: "ping", title: "A ping" },
        { event: "nothing", title: "A delivery that makes no event" },
      ],
    });
  });
});

describe("routes", () => {
  it("are read and replaced", async () => {
    const self = await personal();
    const routes = [{ match: { event: "ping" }, to: ["watcher"] }];
    expect(await self.gateway.call("routes.put", { project: "web", routes }, MANAGER)).toEqual({
      routes,
    });
    expect(await self.gateway.call("routes.get", { project: "web" }, MANAGER)).toEqual({ routes });
  });
});

describe("tokens", () => {
  it("are made by kind, shown once, listed and revoked by id", async () => {
    const self = await personal();
    const subscriber = await self.gateway.call(
      "tokens.create",
      { kind: "subscriber", name: "laptop", project: "web", filters: ["web:**"] },
      MANAGER,
    );
    expect(subscriber).toEqual({
      id: "laptop",
      kind: "subscriber",
      delivery: { mode: "all", receipts: null },
      name: "laptop",
      project: "web",
      filters: ["web:**"],
      createdAt: new Date(NOW).toISOString(),
      token: expect.stringMatching(/^bk_sub_[0-9A-Za-z]{40}$/),
      streamUrl: "https://hooks.example.com/api/v1/stream",
      endpoint: null,
      endpointSecret: null,
    });
    const management = await self.gateway.call(
      "tokens.create",
      { kind: "management", name: "ci" },
      MANAGER,
    );
    expect(management).toMatchObject({
      id: "ci",
      kind: "management",
      scopes: ["manage"],
      token: expect.stringMatching(/^bk_pat_/),
    });
    await expect(
      self.gateway.call(
        "tokens.create",
        { kind: "management", name: "reader", scopes: ["read"] },
        MANAGER,
      ),
    ).rejects.toThrow("give no scopes, or read and write");
    await expect(
      self.gateway.call(
        "tokens.create",
        { kind: "management", name: "ci", scopes: ["read", "write"] },
        MANAGER,
      ),
    ).rejects.toThrow("a token named ci exists");
    const all = await self.gateway.call("tokens.list", {}, MANAGER);
    expect(all.tokens.map((each) => `${each.kind}:${each.id}`)).toEqual([
      "management:admin",
      "subscriber:watcher",
      "subscriber:laptop",
      "management:ci",
    ]);
    const subscribers = await self.gateway.call("tokens.list", { kind: "subscriber" }, MANAGER);
    expect(subscribers.tokens.map((each) => each.id)).toEqual(["watcher", "laptop"]);
    expect(await self.gateway.call("tokens.delete", { id: "ci" }, MANAGER)).toEqual({
      deleted: true,
    });
    await expect(self.gateway.call("tokens.delete", { id: "ci" }, MANAGER)).rejects.toThrow(
      "no token ci",
    );
    await expect(
      self.gateway.call("tokens.create", { kind: "subscriber", name: "laptop" }, MANAGER),
    ).rejects.toThrow("a token named laptop exists");
    await expect(
      self.gateway.call(
        "tokens.create",
        { kind: "subscriber", name: "x", project: "none" },
        MANAGER,
      ),
    ).rejects.toThrow("no project none");
  });

  it("answer a multi tenant's subscriber where it connects out, and keep to the plan's subscribers", async () => {
    const hosted = await multi({
      tenants: [tenant("t_acme", { limits: { ...UNLIMITED, subscribers: 1 } })],
    });
    const made = await hosted.gateway.call(
      "tokens.create",
      { kind: "subscriber", name: "laptop" },
      ACME,
    );
    expect(made).toMatchObject({
      project: null,
      filters: [],
      streamUrl: "https://hooks.example.com/t/t_acme/api/v1/stream",
    });
    await expect(
      hosted.gateway.call("tokens.create", { kind: "subscriber", name: "more" }, ACME),
    ).rejects.toThrow("the plan allows 1 subscribers");
    expect(
      await hosted.gateway.call("tokens.create", { kind: "management", name: "ci" }, ACME),
    ).toMatchObject({
      kind: "management",
    });
    const bare = await multi({ document: { server: { port: 3000 } }, tenants: [tenant("t_acme")] });
    expect(
      await bare.gateway.call("tokens.create", { kind: "subscriber", name: "l" }, ACME),
    ).toMatchObject({
      streamUrl: "/t/t_acme/api/v1/stream",
    });
  });
});

/** A personal instance whose endpoints answer with the statuses queued, 200 once none are. */
async function pushing(): Promise<{ self: World; requests: Request[]; answers: number[] }> {
  const requests: Request[] = [];
  const answers: number[] = [];
  const self = await personal({
    deps: {
      outbound: (request) => {
        requests.push(request);
        return Promise.resolve(new Response(null, { status: answers.shift() ?? 200 }));
      },
    },
  });
  return { self, requests, answers };
}

describe("push endpoints", () => {
  const URL_A = "https://app.example.com/hook";

  it("are given to a subscriber with a secret shown once, and POSTed each event, signed", async () => {
    const { self, requests } = await pushing();
    const made = await self.gateway.call(
      "tokens.create",
      { kind: "subscriber", name: "hooks", endpoint: { url: URL_A } },
      MANAGER,
    );
    expect(made).toMatchObject({
      delivery: PUSH_DELIVERY,
      streamUrl: null,
      endpointSecret: expect.stringMatching(/^whsec_/),
      endpoint: {
        id: expect.stringMatching(/^ep_/),
        url: URL_A,
        status: "active",
        disabledReason: null,
        disabledAt: null,
        liveSecrets: 1,
        publicKey: null,
      },
    });
    const secret = made.kind === "subscriber" ? (made.endpointSecret ?? "") : "";
    await hook(self, "/hooks/web/hook", [{ event: "ping", target: "a" }]);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    const [request] = requests;
    const body = (await request?.text()) ?? "";
    expect(JSON.parse(body)).toMatchObject({ type: "hook.ping", data: { target: "a" } });
    expect(
      await verifyWebhook(request?.headers ?? new Headers(), body, {
        secrets: [secret],
        now: self.clock.now,
      }),
    ).toMatchObject({ ok: true });
    const listed = await self.gateway.call("tokens.list", { kind: "subscriber" }, MANAGER);
    expect(listed.tokens.find((each) => each.id === "hooks")).toMatchObject({
      endpoint: { url: URL_A },
    });
    await expect(
      self.gateway.call(
        "tokens.create",
        { kind: "subscriber", name: "own", endpoint: { url: URL_A, secret } },
        MANAGER,
      ),
    ).resolves.toMatchObject({ endpointSecret: secret });
  });

  it("are disabled by a 410, shown so, and enabled again", async () => {
    const { self, requests, answers } = await pushing();
    await self.gateway.call(
      "tokens.create",
      { kind: "subscriber", name: "hooks", endpoint: { url: URL_A } },
      MANAGER,
    );
    answers.push(410);
    await hook(self, "/hooks/web/hook", [{ event: "ping", target: "a" }]);
    await vi.waitFor(async () => {
      const status = await self.gateway.call("delivery.status", { subscriber: "hooks" }, MANAGER);
      expect(status.endpoint).toMatchObject({
        status: "disabled",
        disabledReason: "the endpoint answered 410 Gone",
        disabledAt: new Date(self.clock.now).toISOString(),
      });
    });
    expect(requests).toHaveLength(1);
    expect(
      await self.gateway.call("subscribers.enableEndpoint", { subscriber: "hooks" }, MANAGER),
    ).toMatchObject({ enabled: true, endpoint: { status: "active" } });
    expect(
      await self.gateway.call("subscribers.verifyEndpoint", { subscriber: "hooks" }, MANAGER),
    ).toEqual({
      verified: false,
      status: 200,
      error: "the answer has no webhook-challenge-response header",
    });
    expect(requests.at(-1)?.headers.get(WEBHOOK_HEADERS.challenge)).toBeTruthy();
    await expect(
      self.gateway.call("subscribers.enableEndpoint", { subscriber: "watcher" }, MANAGER),
    ).rejects.toThrow("subscriber watcher has no endpoint");
    await expect(
      self.gateway.call("subscribers.verifyEndpoint", { subscriber: "watcher" }, MANAGER),
    ).rejects.toThrow("subscriber watcher has no endpoint");
  });

  it("are moved, have their secret rotated with a grace window, and are taken away", async () => {
    const { self } = await pushing();
    await self.gateway.call(
      "tokens.create",
      { kind: "subscriber", name: "hooks", endpoint: { url: URL_A } },
      MANAGER,
    );
    const rotated = await self.gateway.call(
      "tokens.update",
      { id: "hooks", rotateSecret: true, graceSeconds: 3600 },
      MANAGER,
    );
    expect(rotated).toMatchObject({
      endpointSecret: expect.stringMatching(/^whsec_/),
      endpoint: { liveSecrets: 2 },
    });
    const moved = await self.gateway.call(
      "tokens.update",
      { id: "hooks", endpoint: { url: "https://app.example.com/v2" }, rotateSecret: true },
      MANAGER,
    );
    expect(moved).toMatchObject({
      endpointSecret: expect.stringMatching(/^whsec_/),
      endpoint: { url: "https://app.example.com/v2", liveSecrets: 3 },
    });
    expect(
      await self.gateway.call(
        "tokens.update",
        { id: "hooks", endpoint: { url: "https://app.example.com/v3" } },
        MANAGER,
      ),
    ).toMatchObject({ endpointSecret: null, endpoint: { url: "https://app.example.com/v3" } });
    await expect(
      self.gateway.call(
        "tokens.update",
        { id: "hooks", endpoint: null, rotateSecret: true },
        MANAGER,
      ),
    ).rejects.toThrow("rotateSecret: the endpoint is being removed");
    expect(
      await self.gateway.call("tokens.update", { id: "hooks", endpoint: null }, MANAGER),
    ).toMatchObject({ endpoint: null, endpointSecret: null, delivery: PUSH_DELIVERY });
    expect(
      await self.gateway.call("tokens.update", { id: "hooks", endpoint: null }, MANAGER),
    ).toMatchObject({ endpoint: null });
    await expect(
      self.gateway.call("tokens.update", { id: "watcher", rotateSecret: true }, MANAGER),
    ).rejects.toThrow("subscriber watcher has no endpoint");
    expect(
      await self.gateway.call(
        "tokens.update",
        { id: "watcher", endpoint: { url: URL_A } },
        MANAGER,
      ),
    ).toMatchObject({
      delivery: PUSH_DELIVERY,
      endpointSecret: expect.stringMatching(/^whsec_/),
      endpoint: { url: URL_A, liveSecrets: 1 },
    });
    await expect(
      self.gateway.call(
        "tokens.update",
        { id: "watcher", delivery: { mode: "all", receipts: null } },
        MANAGER,
      ),
    ).rejects.toThrow("endpoint: ");
  });

  it("are https to the internet on the hosted service, and only with mode one and receipts", async () => {
    const hosted = await multi();
    await expect(
      hosted.gateway.call(
        "tokens.create",
        { kind: "subscriber", name: "h", endpoint: { url: "http://app.example.com/hook" } },
        ACME,
      ),
    ).rejects.toThrow("endpoint: an endpoint is an https URL");
    await expect(
      hosted.gateway.call(
        "tokens.create",
        { kind: "subscriber", name: "h", endpoint: { url: "https://10.0.0.5/hook" } },
        ACME,
      ),
    ).rejects.toThrow("10.0.0.5");
    await expect(
      hosted.gateway.call(
        "tokens.create",
        {
          kind: "subscriber",
          name: "h",
          endpoint: { url: URL_A },
          delivery: { mode: "all", receipts: null },
        },
        ACME,
      ),
    ).rejects.toThrow("endpoint: ");
  });
});

describe("events", () => {
  it("are listed newest first in pages, filtered, and read one at a time with their deliveries", async () => {
    const self = await personal();
    await hook(self, "/hooks/web/hook", [
      { event: "ping", target: "a" },
      { event: "ping", target: "b" },
      { event: "pong", target: "c" },
    ]);
    self.clock.now += 1000;
    await hook(self, "/hooks/web/hook", { event: "ping", target: "x" }, "wrong");
    const page = await self.gateway.call("events.list", { limit: 2 }, MANAGER);
    expect(page.events.map((each) => each.target)).toEqual([null, "c"]);
    expect(page.next).toBe(page.events[1]?.id);
    const verified = await self.gateway.call(
      "events.list",
      { project: "web", source: "hook", event: "ping", verified: "true", since: "0", before: "z" },
      MANAGER,
    );
    expect(verified.events.map((each) => each.target)).toEqual(["b", "a"]);
    expect(verified.next).toBeNull();
    const refused = await self.gateway.call("events.list", { verified: "false" }, MANAGER);
    expect(refused.events[0]).toMatchObject({
      event: "unverified",
      verification: { ok: false, reason: "bad signature" },
    });
    const id = verified.events[0]?.id ?? "";
    await self.store.recordDelivery("default", id, {
      id: null,
      instance: null,
      durationMs: null,
      subscriber: "watcher",
      attempt: 1,
      at: "2026-12-03T10:00:01.000Z",
      status: "delivered",
      latencyMs: 12,
      error: null,
      redelivery: false,
    });
    await self.store.recordDelivery("default", id, {
      id: "dl_1",
      instance: "a",
      durationMs: 3,
      subscriber: "other",
      attempt: 1,
      at: "2026-12-03T10:00:01.000Z",
      status: "failed",
      latencyMs: null,
      error: { message: "gone" },
      redelivery: false,
    });
    expect(await self.gateway.call("events.get", { id }, LIMITED)).toMatchObject({
      deliveries: { delivered: 1, done: 0, failed: 1, pending: 0, dead: 0 },
      latencyMs: 12,
      headers: { "x-signature": "s3cret" },
      deliveryLog: [{ subscriber: "watcher" }, { subscriber: "other" }],
    });
    expect(
      (await self.gateway.call("events.get", { id: verified.events[1]?.id ?? "" }, MANAGER))
        .deliveries,
    ).toEqual({
      delivered: 0,
      done: 0,
      failed: 0,
      pending: 1,
      dead: 0,
    });
    await expect(self.gateway.call("events.get", { id: "none" }, MANAGER)).rejects.toThrow(
      "no event none",
    );
    await expect(self.gateway.call("events.list", {}, LIMITED)).rejects.toThrow(
      "limited to project web",
    );
    expect(
      (await self.gateway.call("events.list", { project: "web" }, LIMITED)).events,
    ).toHaveLength(4);
  });

  it("are sent again to open sessions, held ones released, a refused delivery never", async () => {
    const spent = await budgeted("hold");
    await hook(spent, "/hooks/web/hook", { event: "ping", target: "held" });
    const { events } = await spent.gateway.call("events.list", {}, MANAGER);
    const held = events.find((each) => each.held);
    const opening = await spent.gateway.openStream(
      new Request("https://hooks.example.com/api/v1/stream", {
        headers: { authorization: "Bearer sub-token" },
      }),
    );
    expect(await spent.gateway.call("events.redeliver", { id: held?.id ?? "" }, MANAGER)).toEqual({
      queued: 1,
    });
    expect(await spent.store.held("default", 10)).toEqual([]);
    const first = events.find((each) => each.target === "first");
    expect(
      await spent.gateway.call(
        "events.redeliver",
        { id: first?.id ?? "", subscriber: "nobody" },
        MANAGER,
      ),
    ).toEqual({ queued: 0 });
    if (opening.kind === "session") {
      opening.session.close();
    }
    await hook(spent, "/hooks/web/hook", { event: "ping", target: "x" }, "wrong");
    const refused = (await spent.gateway.call("events.list", { verified: "false" }, MANAGER))
      .events[0];
    await expect(
      spent.gateway.call("events.redeliver", { id: refused?.id ?? "" }, MANAGER),
    ).rejects.toThrow("a delivery that failed verification is never handed out");
  });

  it("are published as if a source had received them, within the adapter's events and the budget", async () => {
    const self = await personal({
      tenants: [
        tenant("default", {
          projects: {
            web: {
              sources: {
                hook: { adapter: "echo", options: {}, secrets: [{ value: "a", expiresAt: null }] },
                any: { adapter: "loose", options: {}, secrets: [{ value: "b", expiresAt: null }] },
              },
              routes: [],
            },
          },
        }),
      ],
    });
    const { id } = await self.gateway.call(
      "events.emit",
      { project: "web", source: "hook", event: "ping", target: "t" },
      MANAGER,
    );
    expect(await self.gateway.call("events.get", { id }, MANAGER)).toMatchObject({
      verification: { method: "emit" },
      body: {},
    });
    await self.gateway.call(
      "events.emit",
      { project: "web", source: "any", event: "whatever", target: "t", body: { a: 1 } },
      MANAGER,
    );
    await expect(
      self.gateway.call(
        "events.emit",
        { project: "web", source: "hook", event: "push", target: "t" },
        MANAGER,
      ),
    ).rejects.toThrow("echo has no event push (it has ping)");
    const spent = await budgeted("refuse");
    await expect(
      spent.gateway.call(
        "events.emit",
        { project: "web", source: "hook", event: "ping", target: "t" },
        MANAGER,
      ),
    ).rejects.toThrow("used its events for the month");
    const held = await budgeted("hold");
    const kept = await held.gateway.call(
      "events.emit",
      { project: "web", source: "hook", event: "ping", target: "t" },
      MANAGER,
    );
    expect((await held.gateway.call("events.get", { id: kept.id }, MANAGER)).held).toBe(true);
  });
});

describe("usage", () => {
  it("is a tenant's counts between two times, grouped", async () => {
    const self = await personal();
    await hook(self, "/hooks/web/hook", { event: "ping", target: "a" });
    expect(await self.gateway.call("usage", { by: ["source", "day"] }, MANAGER)).toEqual({
      tenant: "default",
      from: "2026-12-01T00:00:00.000Z",
      to: new Date(NOW).toISOString(),
      by: ["day", "source"],
      rows: [
        expect.objectContaining({
          bucket: "2026-12-03",
          source: "hook",
          events: 1,
          latencyP50Ms: null,
        }),
      ],
    });
    const window = await self.gateway.call(
      "usage",
      { from: "2026-11-01", to: "2026-11-30" },
      MANAGER,
    );
    expect(window.rows).toEqual([]);
    await expect(self.gateway.call("usage", { from: "yesterday" }, MANAGER)).rejects.toThrow(
      "from: not a date or time: yesterday",
    );
  });

  it("is every tenant's at once for a control plane, each row naming its tenant", async () => {
    const hosted = await multi({ tenants: [tenant("t_a"), tenant("t_b")] });
    await hosted.store.meter({
      tenant: "t_a",
      at: NOW,
      project: "p",
      source: "s",
      event: "e",
      subscriber: "",
      counts: { events: 2 },
    });
    await hosted.store.meter({
      tenant: "t_b",
      at: NOW,
      project: "p",
      source: "s",
      event: "e",
      subscriber: "",
      counts: { events: 3 },
    });
    const all = await hosted.gateway.call("tenants.usage", { by: ["day"] }, ADMIN);
    expect(all.rows.map((row) => `${row.tenant}:${row.events}`)).toEqual(["t_a:2", "t_b:3"]);
    const one = await hosted.gateway.call("tenants.usage", { tenant: "t_b" }, ADMIN);
    expect(one).toMatchObject({ by: [], rows: [{ tenant: "t_b", events: 3 }] });
    const self = await personal();
    await expect(self.gateway.call("tenants.usage", {}, ADMIN)).rejects.toThrow(
      "tenants exist only in multi mode",
    );
  });
});

describe("tenants", () => {
  it("are created, listed, changed and deleted by an admin", async () => {
    const hosted = await multi({ tenants: [] });
    expect(
      await hosted.gateway.call(
        "tenants.create",
        { name: "t_new", owners: ["a@example.com"] },
        ADMIN,
      ),
    ).toEqual({
      name: "t_new",
      status: "active",
      plan: "default",
      limits: expect.objectContaining({ retentionDays: 3 }),
      version: 1,
      projects: 1,
    });
    await expect(hosted.gateway.call("tenants.create", { name: "t_new" }, ADMIN)).rejects.toThrow(
      "tenant t_new exists",
    );
    const changed = await hosted.gateway.call(
      "tenants.update",
      { tenant: "t_new", plan: "pro", limits: { ...UNLIMITED, sources: 5 } },
      ADMIN,
    );
    expect(changed).toMatchObject({ plan: "pro", limits: { sources: 5 }, version: 2 });
    expect(
      await hosted.gateway.call(
        "tenants.create",
        { name: "t_two", plan: "pro", limits: UNLIMITED },
        ADMIN,
      ),
    ).toMatchObject({
      plan: "pro",
    });
    expect((await hosted.gateway.call("tenants.list", {}, ADMIN)).tenants).toHaveLength(2);
    expect(await hosted.gateway.call("tenants.delete", { tenant: "t_new" }, ADMIN)).toEqual({
      deleted: true,
    });
    await expect(hosted.gateway.call("tenants.delete", { tenant: "t_new" }, ADMIN)).rejects.toThrow(
      "no tenant t_new",
    );
    await expect(
      hosted.gateway.call("tenants.update", { tenant: "t_new", status: "active" }, ADMIN),
    ).rejects.toThrow("no tenant t_new");
    const self = await personal();
    await expect(self.gateway.call("tenants.create", { name: "t_x" }, ADMIN)).rejects.toThrow(
      "only in multi mode",
    );
  });

  it("hand out what they held once a new limit makes room, and keep holding when it does not", async () => {
    const hosted = await multi({
      tenants: [
        tenant("t_acme", {
          limits: { ...UNLIMITED, eventsPerMonth: 1, overLimit: "hold" },
          projects: {
            shop: {
              sources: {
                github: {
                  adapter: "echo",
                  options: {},
                  secrets: [{ value: "s3cret", expiresAt: null }],
                },
              },
              routes: [],
            },
          },
          tokens: { laptop: await tokenFor("acme-sub", "subscribe") },
        }),
      ],
    });
    for (const target of ["one", "two", "three"]) {
      await hook(hosted, "/t/t_acme/hooks/shop/github", { event: "ping", target });
    }
    const opening = await hosted.gateway.openStream(
      new Request("https://hooks.example.com/t/t_acme/api/v1/stream", {
        headers: { authorization: "Bearer acme-sub" },
      }),
    );
    const items =
      opening.kind === "session" ? opening.session.items[Symbol.asyncIterator]() : undefined;
    await hosted.gateway.call("tenants.update", { tenant: "t_acme", limits: holding(2) }, ADMIN);
    expect(await hosted.store.held("t_acme", 10)).toHaveLength(2);
    await hosted.gateway.call("tenants.update", { tenant: "t_acme", limits: holding(null) }, ADMIN);
    expect(await hosted.store.held("t_acme", 10)).toHaveLength(0);
    expect((await items?.next())?.value).toMatchObject({ kind: "event", event: { target: "two" } });
    if (opening.kind === "session") {
      opening.session.close();
    }
  });

  it("take a control plane's signed config: create, keep the newer, refuse a bad signature, suspend", async () => {
    const keys = await keyPair();
    const hosted = await multi({
      document: { controlPlane: { keys: { k1: keys.publicKey } } },
      tenants: [],
    });
    const signature = async (config: DesiredConfig) => ({
      alg: "Ed25519" as const,
      keyId: "k1",
      value: await keys.sign(config),
    });
    const put = async (config: DesiredConfig) =>
      hosted.gateway.call(
        "tenants.config",
        { tenant: config.tenant, config, signature: await signature(config) },
        ADMIN,
      );
    expect(await put(desired(3))).toEqual({ version: 3 });
    expect(hosted.gateway.hooks()).toMatchObject([
      { tenant: "t_new", hookUrl: "https://hooks.example.com/t/t_new/hooks/shop/github" },
    ]);
    expect(await put(desired(2))).toEqual({ version: 3 });
    expect(await put(desired(3))).toEqual({ version: 3 });
    const newer = desired(4);
    const signed = await signature(newer);
    await expect(
      hosted.gateway.call(
        "tenants.config",
        { tenant: "t_new", config: { ...newer, plan: "pro" }, signature: signed },
        ADMIN,
      ),
    ).rejects.toMatchObject({ code: "bad_signature" });
    await expect(
      hosted.gateway.call(
        "tenants.config",
        { tenant: "t_other", config: newer, signature: signed },
        ADMIN,
      ),
    ).rejects.toThrow("the config is for tenant t_new, not t_other");
    const opening = await hosted.gateway.openStream(
      new Request("https://hooks.example.com/api/v1/stream", {
        headers: { authorization: "Bearer admin-token", "briefkasten-tenant": "t_new" },
      }),
    );
    expect(await put(desired(5, { status: "suspended" }))).toEqual({ version: 5 });
    expect(
      opening.kind === "session" &&
        (await opening.session.items[Symbol.asyncIterator]().next()).done,
    ).toBe(true);
    const refused = await hook(
      hosted,
      "/t/t_new/hooks/shop/github",
      { event: "ping", target: "a" },
      "whsec_x",
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: { code: "tenant_suspended", message: "this tenant is suspended" },
    });
  });

  it("refuse a control plane's config when the instance has no key for one", async () => {
    const hosted = await multi({ tenants: [] });
    await expect(
      hosted.gateway.call(
        "tenants.config",
        {
          tenant: "t_new",
          config: desired(1),
          signature: { alg: "Ed25519", keyId: "k1", value: "x" },
        },
        ADMIN,
      ),
    ).rejects.toThrow("set controlPlane.keys to accept a control plane's configs");
  });
});
