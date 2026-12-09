import { describe, expect, it } from "vitest";
import {
  ALL_DELIVERY,
  Backoff,
  DEFAULT_DELIVERY,
  Endpoint,
  endpointPolicyRefusal,
  DeliveryLimits,
  DeliveryPolicy,
  Limits,
  NO_LIMITS,
  deliveryRefusal,
  Name,
  Route,
  TenantId,
  Token,
  isName,
  withDefaultProject,
  type Receipts,
} from "./model";
import { PUSH_DELIVERY } from "./endpoint";

const issues = (value: unknown): string[] =>
  DeliveryPolicy.safeParse(value).error?.issues.map((each) => each.message) ?? [];

describe("Name", () => {
  it("accepts a URL segment and refuses anything else", () => {
    expect(isName("acme-shop-2")).toBe(true);
    expect(isName("Acme")).toBe(false);
    expect(isName("-a")).toBe(false);
    expect(Name.safeParse("a".repeat(49)).success).toBe(false);
  });
});

describe("the defaults", () => {
  it("has no limits but a retention", () => {
    expect(Limits.parse(NO_LIMITS)).toEqual(NO_LIMITS);
    expect(NO_LIMITS.eventsPerMonth).toBeNull();
    expect(NO_LIMITS.retentionDays).toBe(3);
  });
});

describe("Route and Token", () => {
  it("parse the control plane's shapes", () => {
    expect(Route.parse({ match: { source: "gh" }, to: ["ada"] }).to).toEqual(["ada"]);
    const token = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "a".repeat(64),
      createdAt: "",
      delivery: DEFAULT_DELIVERY,
      endpoint: null,
    };
    expect(Token.parse(token).scope).toBe("subscribe");
    expect(Token.safeParse({ ...token, tokenSha256: "A".repeat(64) }).success).toBe(false);
    expect(Token.safeParse({ ...token, delivery: null }).error?.issues[0]?.path).toEqual([
      "delivery",
    ]);
    expect(Token.safeParse({ ...token, scope: "manage" }).success).toBe(false);
    expect(Token.safeParse({ ...token, scope: "manage", delivery: null }).success).toBe(true);
  });

  it("give a push subscriber an endpoint, mode one with receipts, and nobody else one", () => {
    const endpoint = {
      id: "ep_1",
      url: "https://app.example.com/hook",
      secrets: [{ value: "whsec_x", expiresAt: null }],
    };
    const push = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "a".repeat(64),
      createdAt: "",
      delivery: PUSH_DELIVERY,
      endpoint,
    };
    expect(Token.parse(push).endpoint).toEqual(endpoint);
    expect(Token.safeParse({ ...push, delivery: DEFAULT_DELIVERY }).error?.issues[0]?.path).toEqual(
      ["endpoint"],
    );
    expect(endpointPolicyRefusal(endpoint, null)).toBe("only a subscriber has an endpoint");
    expect(endpointPolicyRefusal(undefined, null)).toBeUndefined();
    expect(Endpoint.safeParse({ ...endpoint, id: "ep.1" }).success).toBe(false);
    expect(Endpoint.safeParse({ ...endpoint, url: "ftp://app.example.com" }).success).toBe(false);
  });
});

describe("Backoff", () => {
  it("is fixed, exponential, or a schedule of waits with a jitter", () => {
    expect(Backoff.parse({ kind: "schedule", seconds: [5, 300], jitter: 0.1 }).kind).toBe(
      "schedule",
    );
    expect(Backoff.safeParse({ kind: "schedule", seconds: [], jitter: 0.1 }).success).toBe(false);
    expect(Backoff.safeParse({ kind: "schedule", seconds: [5], jitter: 2 }).success).toBe(false);
    expect(Backoff.parse({ kind: "fixed", initialSeconds: 1, maxSeconds: 5 }).kind).toBe("fixed");
  });
});

describe("delivery policies", () => {
  const receipts: Receipts = {
    timeoutSeconds: 30,
    attempts: 5,
    backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
    errors: true,
  };

  it("take every mode and strategy, a sticky key over the event", () => {
    for (const strategy of [
      { kind: "round-robin" },
      { kind: "random" },
      { kind: "sticky", key: "{target}" },
      { kind: "sticky", key: "{json:pull_request.number|issue.number|target}" },
    ]) {
      expect(
        DeliveryPolicy.safeParse({ mode: "one", strategy, prefetch: null, receipts: null }).success,
      ).toBe(true);
    }
    expect(DeliveryPolicy.parse({ mode: "all", receipts })).toEqual({ mode: "all", receipts });
  });

  it("refuse least-busy and a prefetch without receipts, and a key that reads a request", () => {
    expect(
      issues({ mode: "one", strategy: { kind: "least-busy" }, prefetch: 2, receipts: null }),
    ).toEqual([
      expect.stringContaining("least-busy needs receipts"),
      expect.stringContaining("prefetch needs receipts"),
    ]);
    expect(
      issues({ mode: "one", strategy: { kind: "least-busy" }, prefetch: 2, receipts }),
    ).toEqual([]);
    expect(
      issues({
        mode: "one",
        strategy: { kind: "sticky", key: "{header:x}" },
        prefetch: null,
        receipts: null,
      })[0],
    ).toContain("has no {header}");
    expect(
      issues({
        mode: "one",
        strategy: { kind: "sticky", key: "{oops" },
        prefetch: null,
        receipts: null,
      })[0],
    ).toContain("missing }");
  });

  it("say which policies a plan refuses, at their field", () => {
    const limits: DeliveryLimits = {
      modes: ["all"],
      receipts: false,
      maxInstances: 2,
      maxInFlight: 5,
    };
    const one = { mode: "one", strategy: { kind: "round-robin" }, prefetch: 10, receipts } as const;
    expect(deliveryRefusal(DEFAULT_DELIVERY, limits)).toBeUndefined();
    expect(deliveryRefusal(one, limits)?.field).toBe("delivery.mode");
    expect(deliveryRefusal({ mode: "all", receipts }, limits)?.field).toBe("delivery.receipts");
    expect(deliveryRefusal(one, { ...ALL_DELIVERY, maxInFlight: 5 })).toEqual({
      field: "delivery.prefetch",
      message: "the plan allows at most 5 events in flight per instance",
    });
    expect(
      deliveryRefusal({ ...one, prefetch: null }, { ...ALL_DELIVERY, maxInFlight: 5 }),
    ).toBeUndefined();
    expect(DeliveryLimits.safeParse({ ...ALL_DELIVERY, modes: ["one"] }).success).toBe(false);
  });
});

describe("TenantId", () => {
  it("is a URL segment: a control plane's t_ ids and plain names", () => {
    expect(TenantId.safeParse("t_hyc93ahxacw4").success).toBe(true);
    expect(TenantId.safeParse("default").success).toBe(true);
    expect(TenantId.safeParse("_t").success).toBe(false);
    expect(TenantId.safeParse("T_1").success).toBe(false);
    expect(TenantId.safeParse("a/b").success).toBe(false);
  });
});

describe("withDefaultProject", () => {
  it("gives a tenant its default project first, empty, and leaves one that has it alone", () => {
    const shape = { projects: { web: { sources: {}, routes: [] } }, tokens: {} };
    expect(Object.keys(withDefaultProject(shape).projects)).toEqual(["default", "web"]);
    const has = withDefaultProject(shape);
    expect(withDefaultProject(has)).toBe(has);
  });
});
