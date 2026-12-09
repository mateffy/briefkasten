import { describe, expect, it } from "vitest";
import type { DeliveryPolicy, Tenant } from "briefkasten";
import { tenant, UNLIMITED } from "../test-kit";
import { capacityOf, dispatched, graceMs, leaseMs, policyOf } from "./policy";

const receipts = {
  timeoutSeconds: 30,
  attempts: 5,
  backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
  errors: true,
} as const;
const one: DeliveryPolicy = {
  mode: "one",
  strategy: { kind: "round-robin" },
  prefetch: 10,
  receipts,
};

function withTokens(tokens: Tenant["tokens"]): Tenant {
  return tenant("acme", { limits: UNLIMITED, tokens });
}

describe("delivery policies", () => {
  it("reads a subscriber's policy, and nobody else's", () => {
    const sub: Tenant["tokens"][string] = {
      scope: "subscribe",
      project: null,
      filters: [],
      tokenSha256: "a".repeat(64),
      createdAt: "",
      endpoint: null,
      delivery: one,
    };
    const manage: Tenant["tokens"][string] = { ...sub, scope: "manage", delivery: null };
    const acme = withTokens({ workers: sub, ci: manage });
    expect(policyOf(acme, "workers")).toBe(one);
    expect(policyOf(acme, "ci")).toBeUndefined();
    expect(policyOf(acme, "nobody")).toBeUndefined();
    expect(policyOf(undefined, "workers")).toBeUndefined();
  });

  it("dispatches a `one` subscriber or one with receipts, nobody else", () => {
    expect(dispatched(one)).toBe(true);
    expect(dispatched({ mode: "all", receipts })).toBe(true);
    expect(dispatched({ mode: "all", receipts: null })).toBe(false);
  });

  it("holds an event for the timeout, and a dropped connection for 10 s or the timeout", () => {
    expect(leaseMs(one)).toBe(30_000);
    expect(leaseMs({ mode: "all", receipts: null })).toBe(0);
    expect(graceMs(one)).toBe(10_000);
    expect(graceMs({ mode: "all", receipts: { ...receipts, timeoutSeconds: 3 } })).toBe(3000);
    expect(graceMs({ mode: "all", receipts: null })).toBe(10_000);
  });

  it("caps what an instance holds by the policy, the connection and the plan", () => {
    expect(capacityOf(one, null, null)).toBe(10);
    expect(capacityOf(one, 2, null)).toBe(2);
    expect(capacityOf(one, null, 4)).toBe(4);
    expect(capacityOf({ ...one, prefetch: null }, null, null)).toBeNull();
    expect(capacityOf({ mode: "all", receipts }, 2, 3)).toBeNull();
    expect(
      capacityOf(
        { mode: "one", strategy: { kind: "random" }, prefetch: null, receipts: null },
        2,
        3,
      ),
    ).toBeNull();
  });
});
