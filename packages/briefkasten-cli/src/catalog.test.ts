import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { EVENTS, GROUPS, USAGE, WHOAMI } from "./catalog";
import { printer } from "./print";
import type { Io } from "./deps";
import { opCommand, type OpSpec } from "./ops";
import { harness, whoami } from "./test-kit";

function capture(): { readonly io: Io; readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    io: {
      out: (line) => lines.push(line),
      err: (line) => lines.push(`err ${line}`),
      prompt: () => Promise.resolve(undefined),
      acceptTerms: () => Promise.resolve("no-terminal"),
      exit: () => undefined,
    },
  };
}

function spec(group: keyof typeof GROUPS, name: string): OpSpec {
  const found = GROUPS[group].specs.find((each) => each.name === name);
  if (found === undefined) {
    throw new Error(`no ${group} ${name}`);
  }
  return found;
}

function show(each: OpSpec, output: unknown): string[] {
  const { io, lines } = capture();
  each.print?.(output, io);
  return lines;
}

const SOURCE = {
  project: "acme-shop",
  name: "github",
  adapter: "github",
  options: {},
  hookUrl: "https://h.example/hooks/acme-shop/github",
};
const TENANT = {
  name: "acme",
  status: "active",
  plan: "free",
  limits: {
    eventsPerMonth: null,
    sources: null,
    subscribers: null,
    retentionDays: 3,
    ratePerSourcePerMinute: null,
    overLimit: "refuse",
  },
  version: 2,
  projects: 1,
};
const EVENT = {
  id: "e1",
  project: "acme-shop",
  adapter: "github",
  source: "github",
  event: "push",
  target: "o/r:refs/heads/main",
  at: "2026-12-03T10:00:00Z",
  sizeBytes: 10,
  verification: { ok: true, method: "github", reason: null },
  held: false,
  test: false,
  deliveries: { delivered: 1, failed: 0, pending: 0 },
  latencyMs: 3,
};

describe("printer", () => {
  it("falls back to JSON for an unexpected answer", () => {
    const { io, lines } = capture();
    printer("projects.list", () => undefined)({ nope: 1 }, io);
    expect(lines).toEqual([JSON.stringify({ nope: 1 }, null, 2)]);
  });
});

describe("the human output", () => {
  it("projects", () => {
    expect(show(spec("project", "add"), { name: "acme-shop" })).toEqual([
      "project acme-shop created",
    ]);
    expect(show(spec("project", "ls"), { projects: [{ name: "acme-shop", sources: 2 }] })).toEqual([
      "acme-shop  2 source(s)",
    ]);
    expect(show(spec("project", "rm"), { deleted: true })).toEqual(["project deleted"]);
  });

  it("sources, with the secret only when there is one", () => {
    expect(show(spec("source", "add"), { ...SOURCE, secret: "whsec_1" })).toEqual([
      "source acme-shop/github (github)",
      "  hook URL: https://h.example/hooks/acme-shop/github",
      "  secret:   whsec_1",
      "  The secret is shown only now: paste it into the provider's webhook settings.",
    ]);
    expect(show(spec("source", "set"), { ...SOURCE, secret: null })).toHaveLength(2);
    expect(show(spec("source", "rotate"), { ...SOURCE, secret: "s" })).toHaveLength(4);
    const rotate = spec("source", "rotate").prepare;
    expect(rotate?.({ source: "gh", grace: "1h" })).toEqual({ source: "gh", graceSeconds: 3600 });
    expect(rotate?.({ source: "gh", grace: "0" })).toEqual({ source: "gh", graceSeconds: 0 });
    expect(rotate?.({ source: "gh" })).toEqual({ source: "gh" });
    expect(() => spec("source", "set").prepare?.({ grace: "soon" })).toThrow(
      "--grace takes a duration",
    );
    expect(show(spec("source", "ls"), { sources: [SOURCE] })).toEqual([
      "acme-shop/github  github  https://h.example/hooks/acme-shop/github",
    ]);
    expect(show(spec("source", "rm"), { deleted: true })).toEqual(["source deleted"]);
    const sent = { event: { ...EVENT, test: true } };
    expect(show(spec("source", "test"), sent)).toEqual([
      "sent push through acme-shop/github: e1",
      "  verified (github), delivered to 1 listener(s)",
    ]);
    expect(
      show(spec("source", "test"), {
        event: {
          ...sent.event,
          verification: { ok: false, method: "github", reason: "bad signature" },
        },
      })[1],
    ).toBe("  refused: bad signature");
    expect(
      show(spec("source", "test"), {
        event: { ...sent.event, verification: { ok: false, method: "github", reason: null } },
      })[1],
    ).toBe("  refused: verification failed");
  });

  it("tokens", () => {
    const token = {
      id: "ci",
      kind: "subscriber",
      name: "ci",
      project: null,
      filters: [],
      createdAt: "t",
    };
    const manager = {
      id: "tok_1",
      kind: "management",
      name: "deploy",
      scopes: ["read", "write"],
      createdAt: "t",
    };
    const stream = "https://hooks.example.com/t/t_1/stream";
    expect(
      show(spec("token", "create"), { ...token, token: "bk_sub_1", streamUrl: stream }),
    ).toEqual([
      "subscriber token ci",
      "  bk_sub_1",
      `  connects out to ${stream}`,
      "  The token is shown only now: store it where its client reads it.",
    ]);
    expect(
      show(spec("token", "create"), {
        ...token,
        project: "acme-shop",
        token: "bk_sub_1",
        streamUrl: stream,
      })[0],
    ).toBe("subscriber token ci (project acme-shop)");
    expect(show(spec("token", "create"), { ...manager, token: "bk_pat_1" })).toEqual([
      "management token deploy (read, write)",
      "  bk_pat_1",
      "  The token is shown only now: store it where its client reads it.",
    ]);
    expect(spec("token", "create").prepare?.({ name: "ci" })).toEqual({
      kind: "subscriber",
      name: "ci",
    });
    expect(spec("token", "create").prepare?.({ name: "ci", kind: "management" })).toEqual({
      kind: "management",
      name: "ci",
    });
    expect(
      show(spec("token", "ls"), {
        tokens: [
          token,
          { ...token, id: "m", name: "m", project: "p", filters: ["a", "b"] },
          manager,
        ],
      }),
    ).toEqual([
      "ci     ci      subscriber  *  -",
      "m      m       subscriber  p  a,b",
      "tok_1  deploy  management  *  read,write",
    ]);
    expect(show(spec("token", "rm"), { deleted: true })).toEqual(["token deleted"]);
  });

  it("events, usage, tenants, whoami", () => {
    expect(show(spec("event", "redeliver"), { queued: 2 })).toEqual([
      "queued for 2 connected subscribers",
    ]);
    expect(show(spec("event", "redeliver"), { queued: 1 })).toEqual([
      "queued for 1 connected subscriber",
    ]);
    // The cloud's answer says it in its own words too; 0 is no error.
    expect(
      show(spec("event", "redeliver"), { queued: 0, message: "no subscriber is connected" }),
    ).toEqual([
      "no subscriber is connected right now; the event is kept, and a server collects it when it connects with since",
    ]);
    expect(
      show(EVENTS, {
        events: [
          EVENT,
          {
            ...EVENT,
            id: "e2",
            target: null,
            verification: { ok: false, method: "github", reason: "sig" },
            held: true,
            test: true,
          },
        ],
        next: "e2",
      }),
    ).toEqual([
      "2026-12-03T10:00:00Z  e1  acme-shop/github  push  o/r:refs/heads/main",
      "2026-12-03T10:00:00Z  e2  acme-shop/github  push  - (unverified) (held) (test)",
      "more: --before e2",
    ]);
    expect(show(EVENTS, { events: [], next: null })).toEqual([]);
    const row = {
      events: 1,
      verificationFailures: 0,
      deliveries: 1,
      deliveryFailures: 0,
      rateLimited: 0,
      bytes: 5,
      latencyP50Ms: null,
      latencyP95Ms: null,
    };
    expect(
      show(USAGE, {
        tenant: "t",
        from: "a",
        to: "b",
        by: ["day"],
        rows: [{ ...row, bucket: "2026-12-03" }, row],
      }),
    ).toEqual([
      "t: a – b",
      "2026-12-03  1 event(s)  1 delivered  5 bytes",
      "total       1 event(s)  1 delivered  5 bytes",
    ]);
    expect(show(spec("tenant", "ls"), { tenants: [TENANT] })).toEqual(["acme  active  free  v2"]);
    expect(show(spec("tenant", "add"), TENANT)).toEqual(["tenant acme created"]);
    expect(show(spec("tenant", "rm"), { deleted: true })).toEqual(["tenant deleted"]);
    expect(show(spec("tenant", "suspend"), { ...TENANT, status: "suspended" })).toEqual([
      "tenant acme suspended",
    ]);
    expect(show(spec("tenant", "resume"), TENANT)).toEqual(["tenant acme active"]);
    expect(show(WHOAMI, whoami())).toEqual([
      "ops@a.example on tenant default (active)",
      "instance: self-hosted, single mode, https://a.example",
      "plan: self-hosted; scopes: manage",
    ]);
    const cloud = whoami({
      instance: { kind: "cloud", mode: "multi", url: "", hooksUrl: "" },
      account: null,
      tenant: null,
      billing: true,
      principal: { kind: "token", scopes: ["read", "write"], readOnly: false },
      legal: {
        terms_url: "https://a.example/legal/terms",
        privacy_url: "https://a.example/legal/privacy",
        terms_version: "2026-12-04",
        privacy_version: "2026-12-04",
        accepted: null,
        needs_acceptance: true,
      },
    });
    expect(show(WHOAMI, cloud)).toEqual([
      "a token token on every tenant",
      "instance: cloud, multi mode",
      "plan: self-hosted; scopes: read, write",
      "billing: briefkasten billing status",
      "The terms changed since you accepted them: https://a.example/legal/terms (2026-12-04) and https://a.example/legal/privacy (2026-12-04).",
      "Accept them in the dashboard; until then everything works as before.",
    ]);
  });
});

describe("token create", () => {
  it("gives a management token the scopes --scope names, checked against the API's list", async () => {
    const { deps, io, local } = await harness({ BRIEFKASTEN_URL: "local" });
    local.answer = (_id, input) => ({
      id: "tok_1",
      kind: "management",
      name: "ci",
      scopes: Reflect.get(Object(input), "scopes"),
      createdAt: "t",
      token: "bk_pat_1",
    });
    const create = opCommand(deps, spec("token", "create"));
    await runCommand(create, {
      rawArgs: ["--name", "ci", "--kind", "management", "--scope", "read", "--scope=write,billing"],
    });
    expect(local.calls.at(-1)?.input).toEqual({
      kind: "management",
      name: "ci",
      scopes: ["read", "write", "billing"],
    });
    expect(io.out[0]).toBe("management token ci (read, write, billing)");
    await runCommand(create, {
      rawArgs: ["--name", "ci", "--kind", "management", "--scope", "admin"],
    });
    expect(io.err.at(-1)).toMatch(
      /^error: scopes\.0: Invalid option: expected one of "read"\|"write"\|"billing"/,
    );
    expect(local.calls).toHaveLength(1);
  });
});
