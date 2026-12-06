import { describe, expect, it } from "vitest";
import { envelopeOf, issueEventSchema, typeOf } from "./linear-schemas";

const FULL = {
  action: "created",
  type: "AgentSessionEvent",
  createdAt: "2026-09-27T10:00:00.000Z",
  url: "https://linear.app/acme/issue/ENG-186",
  actor: { id: "user-1", name: "Alice" },
  webhookTimestamp: 1_000,
  data: {
    agentSession: {
      id: "session-1",
      status: "active",
      issue: {
        id: "issue-1",
        identifier: "ENG-186",
        title: "Fix the flaky login",
        team: { id: "team-1", key: "ENG" },
      },
      creator: { id: "user-1", email: "alice@example.com" },
      promptContext: "…",
    },
    agentActivity: { id: "a1", type: "prompt", body: "also handle the retry case" },
  },
};

describe("envelopeOf", () => {
  it("reads a nested delivery and keeps the fields a consumer needs", () => {
    const envelope = envelopeOf(FULL);
    expect(envelope?.action).toBe("created");
    expect(envelope?.webhookTimestamp).toBe(1_000);
    expect(envelope?.actor?.name).toBe("Alice");
    expect(envelope?.type).toBe("AgentSessionEvent");
  });

  it("reads Linear's flat agent delivery, where there is no `data` wrapper at all", () => {
    // This is the shape a real delegation produces, and the one that was refused for hours.
    const flat = {
      type: "AgentSessionEvent",
      action: "created",
      createdAt: "2026-09-27T23:00:00.000Z",
      organizationId: "org-1",
      oauthClientId: "client-1",
      appUserId: "app-1",
      webhookTimestamp: 1_000,
      actor: { id: "u1", name: "Alice", email: "alice@example.com" },
      agentSession: FULL.data.agentSession,
    };
    const envelope = envelopeOf(flat);
    expect(envelope?.type).toBe("AgentSessionEvent");
    expect(envelope?.data["agentSession"]).toBeDefined();
    expect(envelope?.actor?.email).toBe("alice@example.com");
  });

  it("infers the type from the payload when Linear leaves the discriminator out", () => {
    const envelope = envelopeOf({ ...FULL.data, webhookTimestamp: 1_000 });
    expect(envelope?.type).toBe("AgentSessionEvent");
  });

  it("takes a missing timestamp from the header rather than calling a good delivery stale", () => {
    expect(envelopeOf(FULL.data, 2_000)?.webhookTimestamp).toBe(2_000);
  });

  it("is undefined only when the body is not an object at all", () => {
    expect(envelopeOf(undefined)).toBeUndefined();
    expect(envelopeOf("nope")).toBeUndefined();
    expect(envelopeOf([])).toBeUndefined();
    expect(envelopeOf({ ...FULL, somethingNew: true })).toBeDefined();
  });
});

describe("typeOf", () => {
  it("takes Linear's own type when it is there", () => {
    expect(typeOf({ type: "Issue", data: {} })).toBe("Issue");
    expect(typeOf({ type: "AgentSessionEvent", data: {} })).toBe("AgentSessionEvent");
  });

  it("reads it off the payload when Linear leaves it out — which is how agent events arrive", () => {
    expect(typeOf({ data: { agentSession: { id: "s" } } })).toBe("AgentSessionEvent");
    expect(typeOf({ data: { agentActivity: { id: "a" } } })).toBe("AgentSessionEvent");
    expect(typeOf({ data: { notification: { id: "n" } } })).toBe("AppUserNotification");
  });

  it("is empty when there is nothing to go on, so the delivery is ignored rather than guessed", () => {
    expect(typeOf({ data: {} })).toBe("");
    expect(typeOf({ type: "", data: {} })).toBe("");
  });
});

describe("issueEventSchema", () => {
  const ISSUE = { id: "issue-uuid", identifier: "ENG-12", title: "Fix it", team: { key: "ENG" } };

  it("needs the uuid and the non-empty identifier, and keeps the rest", () => {
    const parsed = issueEventSchema.safeParse({ ...ISSUE, number: 12, somethingNew: true });
    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.identifier : undefined).toBe("ENG-12");
    expect(parsed.success ? parsed.data["number"] : undefined).toBe(12);
  });

  it("refuses an issue that is missing what addresses it", () => {
    expect(issueEventSchema.safeParse({ id: "issue-uuid" }).success).toBe(false);
    expect(issueEventSchema.safeParse({ id: "issue-uuid", identifier: "" }).success).toBe(false);
    expect(issueEventSchema.safeParse({ identifier: "ENG-12" }).success).toBe(false);
  });

  it("tolerates a missing title and team, which a removal may not carry", () => {
    expect(issueEventSchema.safeParse({ id: "i", identifier: "ENG-12" }).success).toBe(true);
    expect(
      issueEventSchema.safeParse({ id: "i", identifier: "ENG-12", title: null, team: null })
        .success,
    ).toBe(true);
    expect(
      issueEventSchema.safeParse({ id: "i", identifier: "ENG-12", team: { key: null } }).success,
    ).toBe(true);
  });
});
