import { describe, expect, it } from "vitest";
import {
  DEAD_LETTERS_GROUP,
  EVENT_GROUP,
  endpointLine,
  marks,
  policyLine,
  statusLine,
  SUBSCRIBER_GROUP,
} from "./catalog-delivery";
import type { Io } from "./deps";

const RECEIPTS = {
  timeoutSeconds: 30,
  attempts: 5,
  backoff: { kind: "exponential", initialSeconds: 5, maxSeconds: 600 },
  errors: true,
} as const;

describe("the delivery commands", () => {
  it("say a policy in a few words", () => {
    expect(policyLine({ mode: "all", receipts: null })).toBe("all, no receipts");
    expect(
      policyLine({
        mode: "one",
        strategy: { kind: "sticky", key: "{target}" },
        prefetch: 10,
        receipts: RECEIPTS,
      }),
    ).toBe("one, sticky {target}, prefetch 10, receipts 30s ×5");
    expect(
      policyLine({
        mode: "one",
        strategy: { kind: "round-robin" },
        prefetch: null,
        receipts: { ...RECEIPTS, errors: false },
      }),
    ).toBe("one, round-robin, receipts 30s ×5 (no errors)");
  });

  it("say where a push subscriber's events go, and why not", () => {
    const endpoint = {
      id: "ep_1",
      url: "https://app.example.com/hook",
      status: "disabled",
      disabledReason: null,
      disabledAt: null,
      liveSecrets: 1,
      publicKey: null,
    } as const;
    expect(endpointLine(endpoint)).toBe(
      "POSTs to https://app.example.com/hook (disabled since -: -)",
    );
  });

  it("say an event's outcomes in a few words", () => {
    expect(statusLine({ delivered: 0, done: 0, failed: 0, pending: 0, dead: 0 })).toBe(
      "no deliveries",
    );
    expect(statusLine({ delivered: 1, done: 2, failed: 1, pending: 0, dead: 1 })).toBe(
      "1 delivered, 2 done, 1 failed, 1 dead-lettered",
    );
  });

  it("name their commands", () => {
    expect(SUBSCRIBER_GROUP.specs.map((each) => each.name)).toEqual(["status", "enable", "verify"]);
    expect(DEAD_LETTERS_GROUP.specs.map((each) => each.name)).toEqual(["list", "replay", "drop"]);
  });

  it("mark an event's outcomes, and show an event without a target", () => {
    const ok = { ok: true, method: "github", reason: null };
    expect(marks({ verification: ok, held: false, test: false })).toBe("");
    expect(
      marks({
        verification: { ...ok, ok: false },
        held: true,
        test: true,
        deliveries: { done: 2, failed: 1, dead: 1 },
      }),
    ).toBe(" (unverified) (held) (test) ✓2 ✗1 ☠1");
    const lines: string[] = [];
    const io: Io = {
      out: (line) => {
        lines.push(line);
      },
      err: () => undefined,
      prompt: () => Promise.resolve(undefined),
      acceptTerms: () => Promise.reject(new Error("not asked")),
      exit: () => undefined,
    };
    EVENT_GROUP.specs[0].print?.(
      {
        id: "evt_1",
        project: "default",
        adapter: "github",
        source: "gh",
        event: "push",
        target: null,
        at: "2026-12-06T10:00:00.000Z",
        sizeBytes: 2,
        verification: ok,
        held: false,
        test: false,
        deliveries: { delivered: 0, done: 0, failed: 0, pending: 0, dead: 0 },
        latencyMs: null,
        headers: {},
        body: {},
        deliveryLog: [],
      },
      io,
    );
    expect(lines[0]).toBe("evt_1 default/gh push -");
  });
});
