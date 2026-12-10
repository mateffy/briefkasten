import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { adapter, linear, toIssueEvent, toLinearEvent } from "./linear";
import { envelopeOf, type LinearEnvelope } from "./linear-schemas";

const SECRET = "linear-webhook-secret";
const WINDOW_MS = 5 * 60_000;

/** HMAC-SHA256 of the raw body, as Linear computes it. */
function signatureOf(secret: string, body: Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** A delivery as Linear sends it, with the signature computed the way Linear does. */
function delivery(
  input: {
    readonly action?: string;
    readonly type?: string;
    readonly timestamp?: number;
    readonly identifier?: string | undefined;
    readonly activity?:
      | { readonly id: string; readonly type: string; readonly body?: string | undefined }
      | { readonly id: string; readonly content: { readonly type: string; readonly body: string } }
      | undefined;
    readonly secret?: string;
  } = {},
): { readonly request: Request; readonly raw: string } {
  const data = {
    agentSession: {
      id: "session-1",
      status: "active",
      ...(input.identifier === undefined
        ? {}
        : {
            issue: {
              id: "issue-1",
              identifier: input.identifier,
              title: "Fix the flaky login",
              description: "It fails on Safari.",
              url: "https://linear.app/acme/issue/ENG-186",
              team: { id: "team-1", key: "ENG", name: "Agenten core" },
            },
          }),
      creator: { id: "user-1", name: "Ada", email: "ada@example.com" },
      promptContext: "…",
    },
    ...(input.activity === undefined ? {} : { agentActivity: input.activity }),
  };
  const raw = JSON.stringify({
    action: input.action ?? "created",
    type: input.type ?? "AgentSessionEvent",
    data,
    createdAt: "2026-09-27T10:00:00.000Z",
    url: "https://linear.app/acme/issue/ENG-186",
    actor: { id: "user-1", name: "Ada" },
    webhookTimestamp: input.timestamp ?? 1_000,
  });
  return {
    raw,
    request: new Request("https://hooks.example.test/webhooks/linear", {
      method: "POST",
      headers: {
        "linear-signature": signatureOf(input.secret ?? SECRET, new TextEncoder().encode(raw)),
        "linear-delivery": "delivery-1",
      },
      body: raw,
    }),
  };
}

/** The normaliser, with a failure that names the payload if it cannot read it. */
function normalised(payload: unknown): LinearEnvelope {
  const envelope = envelopeOf(payload);
  expect(envelope).toBeDefined();
  return (
    envelope ?? { action: "", type: "", data: {}, createdAt: "", url: "", webhookTimestamp: 0 }
  );
}

/** An `Issue` data-change delivery as Linear sends it, signed the way Linear does. */
function issueDelivery(
  input: {
    readonly action?: string;
    readonly type?: string;
    readonly timestamp?: number;
    /** `null` leaves `createdAt` out entirely, the way a delivery may not carry it. */
    readonly createdAt?: string | null;
    readonly data?: Record<string, unknown>;
    readonly secret?: string;
  } = {},
): { readonly request: Request; readonly raw: string } {
  const raw = JSON.stringify({
    action: input.action ?? "remove",
    type: input.type ?? "Issue",
    data: input.data ?? {
      id: "issue-uuid",
      identifier: "ENG-12",
      title: "Fix the flaky login",
      team: { id: "team-1", key: "ENG" },
    },
    ...(input.createdAt === null
      ? {}
      : { createdAt: input.createdAt ?? "2026-09-27T10:00:00.000Z" }),
    url: "https://linear.app/acme/issue/ENG-12",
    webhookTimestamp: input.timestamp ?? 1_000,
  });
  return {
    raw,
    request: new Request("https://hooks.example.test/webhooks/linear", {
      method: "POST",
      headers: {
        "linear-signature": signatureOf(input.secret ?? SECRET, new TextEncoder().encode(raw)),
        "linear-delivery": "delivery-1",
      },
      body: raw,
    }),
  };
}

/** Drive the real adapter, exactly as the server would. */
async function handle(
  request: Request,
): Promise<{ readonly status: number; readonly events: readonly unknown[] }> {
  const instance = adapter.create(
    {},
    { tenant: "default", project: "default", source: "linear", secrets: [SECRET] },
  );
  const result = await instance.handleWebhook(request, { rest: "" });
  return { status: result.response.status, events: result.events };
}

describe("signatures", () => {
  it("is an HMAC over the raw body, with this source's secret", async () => {
    const now = Date.now();
    expect((await handle(delivery({ timestamp: now }).request)).status).toBe(202);
    expect((await handle(delivery({ timestamp: now, secret: "other" }).request)).status).toBe(401);
  });
});

describe("the binding", () => {
  it("carries the secret beside the options, and the module's definition", () => {
    const binding = linear({ secrets: [SECRET] });
    expect(binding.id).toBe("linear");
    expect(binding.secrets).toEqual([{ value: SECRET, expiresAt: null }]);
    expect(binding.options).toEqual({});
    expect(binding.definition).toBe(adapter);
  });
});

describe("freshness", () => {
  it("accepts a delivery inside the window, either way, and refuses one outside it", async () => {
    const now = Date.now();
    expect((await handle(delivery({ timestamp: now - 1_000 }).request)).status).toBe(202);
    expect((await handle(delivery({ timestamp: now + 1_000 }).request)).status).toBe(202);
    expect((await handle(delivery({ timestamp: now - WINDOW_MS - 1_000 }).request)).status).toBe(
      401,
    );
  });
});

describe("toLinearEvent", () => {
  it("keys the work item on the issue identifier, which is stable across sessions", () => {
    const envelope = normalised(JSON.parse(delivery({ identifier: "ENG-186" }).raw));
    const event = toLinearEvent(envelope, "delivery-1");
    expect(event?.event).toBe("agent_session");
    expect(event?.target).toBe("ENG-186");
    expect(event?.body).toMatchObject({
      action: "created",
      homeId: "session-1",
      identifier: "ENG-186",
      team: "ENG",
      // The envelope's actor is who acted now; the session's creator is kept apart.
      actor: "Ada",
      creator: "ada@example.com",
      delivery: "delivery-1",
    });
  });

  it("reports who acted, separately from who created the session", () => {
    // An allowlist matches the person steering, and a teammate may steer a session
    // somebody else opened.
    const envelope = normalised(JSON.parse(delivery({ identifier: "ENG-186" }).raw));
    const event = toLinearEvent(envelope, "d");
    expect(event?.body["actor"]).toBe("Ada");
    expect(event?.body["creator"]).toBe("ada@example.com");
  });

  it("falls back to the session id when the session has no issue", () => {
    const envelope = normalised(JSON.parse(delivery({ identifier: undefined }).raw));
    expect(toLinearEvent(envelope, "d")?.target).toBe("session-1");
  });

  it("carries the human's message, which is what a follow-up turn is for", () => {
    const envelope = normalised(
      JSON.parse(
        delivery({
          action: "prompted",
          identifier: "ENG-186",
          activity: { id: "a1", type: "prompt", body: "also handle the retry case" },
        }).raw,
      ),
    );
    const event = toLinearEvent(envelope, "d");
    expect(event?.body["action"]).toBe("prompted");
    expect(event?.body["prompt"]).toBe("also handle the retry case");
  });

  it("reads the message where a real delivery nests it: content.body", () => {
    // Captured from Linear on 2026-09-29: an activity's own `type` is null and the words are
    // under `content`. Reading only the activity's `body` is what made a run wake up holding
    // the issue description instead of the message somebody had actually typed.
    const envelope = normalised(
      JSON.parse(
        delivery({
          action: "prompted",
          identifier: "ENG-186",
          activity: {
            id: "a2",
            content: { type: "prompt", body: "add an ascii shrek to the readme" },
          },
        }).raw,
      ),
    );
    const event = toLinearEvent(envelope, "d");
    expect(event?.body["action"]).toBe("prompted");
    expect(event?.body["prompt"]).toBe("add an ascii shrek to the readme");
  });

  it("does not hand the agent its own words as a request", () => {
    for (const type of ["thought", "response", "action", "error"]) {
      const envelope = normalised(
        JSON.parse(
          delivery({
            action: "prompted",
            identifier: "ENG-186",
            activity: { id: "a3", content: { type, body: "I will look at the file" } },
          }).raw,
        ),
      );
      const event = toLinearEvent(envelope, "d");
      expect(event?.body["prompt"]).toBeUndefined();
    }
  });

  it("treats a prompt with no words at all as no message", () => {
    const envelope = normalised(
      JSON.parse(
        delivery({
          action: "prompted",
          identifier: "ENG-186",
          activity: { id: "a4", type: "prompt" },
        }).raw,
      ),
    );
    expect(toLinearEvent(envelope, "d")?.body["prompt"]).toBeUndefined();
  });

  it("carries the guidance Linear assembled, so a project never restates it", () => {
    const envelope = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: {
        agentSession: { id: "s1", issue: { id: "i1", identifier: "ENG-186" } },
        guidance: [{ body: "Use pnpm, not npm.", origin: "workspace" }],
      },
      webhookTimestamp: 1_000,
    });
    expect(toLinearEvent(envelope, "d")?.body["guidance"]).toEqual([
      { body: "Use pnpm, not npm.", origin: "workspace" },
    ]);
  });

  it("falls back to the issue description when nobody wrote anything", () => {
    const envelope = normalised(JSON.parse(delivery({ identifier: "ENG-186" }).raw));
    const event = toLinearEvent(envelope, "d");
    expect(event?.body["prompt"]).toBeUndefined();
    expect(event?.body["description"]).toBe("It fails on Safari.");
  });

  it("returns nothing for a payload it cannot read, rather than guessing", () => {
    const envelope = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: { nothing: true },
    });
    expect(toLinearEvent(envelope, "d")).toBeUndefined();
  });
});

describe("toIssueEvent", () => {
  it("turns an issue removal into one event keyed on the issue identifier", () => {
    const envelope = normalised(JSON.parse(issueDelivery({ action: "remove" }).raw));
    const event = toIssueEvent(envelope, "delivery-1");
    expect(event?.event).toBe("issue");
    expect(event?.target).toBe("ENG-12");
    expect(event?.body).toMatchObject({
      action: "remove",
      id: "issue-uuid",
      identifier: "ENG-12",
      delivery: "delivery-1",
      createdAt: "2026-09-27T10:00:00.000Z",
      title: "Fix the flaky login",
      team: "ENG",
    });
  });

  it("carries create and update the same way, so every Issue action is one event", () => {
    for (const action of ["create", "update"]) {
      const envelope = normalised(JSON.parse(issueDelivery({ action }).raw));
      const event = toIssueEvent(envelope, "d");
      expect(event?.event).toBe("issue");
      expect(event?.target).toBe("ENG-12");
      expect(event?.body["action"]).toBe(action);
    }
  });

  it("leaves createdAt out when the delivery does not say when it happened", () => {
    const envelope = normalised(JSON.parse(issueDelivery({ createdAt: null }).raw));
    expect(toIssueEvent(envelope, "d")?.body["createdAt"]).toBeUndefined();
  });

  it("omits a title and team that a removal may not carry", () => {
    const envelope = normalised(
      JSON.parse(issueDelivery({ data: { id: "issue-uuid", identifier: "ENG-12" } }).raw),
    );
    const event = toIssueEvent(envelope, "d");
    expect(event?.body["title"]).toBeUndefined();
    expect(event?.body["team"]).toBeUndefined();
    expect(event?.event).toBe("issue");
  });

  it("returns nothing for an issue with no action, because the action is half the event type", () => {
    const envelope = normalised({
      type: "Issue",
      data: { id: "issue-uuid", identifier: "ENG-12" },
      webhookTimestamp: 1_000,
    });
    expect(envelope.action).toBe("");
    expect(toIssueEvent(envelope, "d")).toBeUndefined();
  });

  it("returns nothing for a payload it cannot read, rather than guessing", () => {
    const envelope = normalised({
      action: "remove",
      type: "Issue",
      data: { nothing: true },
      webhookTimestamp: 1_000,
    });
    expect(toIssueEvent(envelope, "d")).toBeUndefined();
  });
});

describe("the webhook", () => {
  it("accepts a correctly signed, fresh delivery", async () => {
    const { request } = delivery({ timestamp: Date.now() });
    const { status } = await handle(request);
    expect(status).toBe(202);
  });

  it("refuses a tampered body", async () => {
    const { raw } = delivery({ timestamp: Date.now() });
    const request = new Request("https://hooks.example.test/webhooks/linear", {
      method: "POST",
      headers: {
        "linear-signature": signatureOf(SECRET, new TextEncoder().encode(raw)),
        "linear-delivery": "delivery-1",
      },
      // The signature is over the original body; this one changed after signing.
      body: raw.replace("ENG-186", "ENG-999"),
    });
    expect((await handle(request)).status).toBe(401);
  });

  it("refuses a delivery with no signature", async () => {
    const request = new Request("https://hooks.example.test/", { method: "POST", body: "{}" });
    expect((await handle(request)).status).toBe(401);
  });

  it("refuses a replayed delivery, because a captured webhook is not a fresh order", async () => {
    const { request } = delivery({ timestamp: 1_000 });
    expect((await handle(request)).status).toBe(401);
  });

  it("accepts a Linear event it does not care about, so Linear stops retrying", async () => {
    // A 4xx would make Linear retry something we will never want.
    const { request } = delivery({ type: "Reaction", timestamp: Date.now() });
    const result = await handle(request);
    expect(result.status).toBe(202);
    expect(result.events).toEqual([]);
  });

  it("publishes exactly one event for a mention", async () => {
    const { request } = delivery({ timestamp: Date.now() });
    const result = await handle(request);
    expect(result.events).toHaveLength(1);
  });

  it("publishes one issue event for a removal, so fabrik hears the issue is gone", async () => {
    const { request } = issueDelivery({ action: "remove", timestamp: Date.now() });
    const result = await handle(request);
    expect(result.status).toBe(202);
    expect(result.events).toEqual([
      {
        event: "issue",
        target: "ENG-12",
        body: {
          action: "remove",
          id: "issue-uuid",
          identifier: "ENG-12",
          delivery: "delivery-1",
          createdAt: "2026-09-27T10:00:00.000Z",
          title: "Fix the flaky login",
          team: "ENG",
        },
      },
    ]);
  });

  it("publishes one issue event for a creation and an update too", async () => {
    for (const action of ["create", "update"]) {
      const result = await handle(issueDelivery({ action, timestamp: Date.now() }).request);
      expect(result.status).toBe(202);
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({ event: "issue", body: { action } });
    }
  });

  it("names an unreadable issue change instead of leaving the provider green", async () => {
    // Linear retries a 4xx, which is what we want until the shape matches.
    const { request } = issueDelivery({ timestamp: Date.now(), data: { nothing: true } });
    const result = await handle(request);
    expect(result.status).toBe(400);
    expect(result.events).toEqual([]);
  });

  it("refuses an issue change with no action, naming nothing wrong beyond the action itself", async () => {
    // The action is half the event type, so a delivery without one cannot be published.
    const { request } = issueDelivery({ action: "", timestamp: Date.now() });
    expect((await handle(request)).status).toBe(400);
  });

  it("refuses an issue change with a tampered body", async () => {
    const { raw } = issueDelivery({ timestamp: Date.now() });
    const request = new Request("https://hooks.example.test/webhooks/linear", {
      method: "POST",
      headers: {
        "linear-signature": signatureOf(SECRET, new TextEncoder().encode(raw)),
        "linear-delivery": "delivery-1",
      },
      body: raw.replace("ENG-12", "ENG-999"),
    });
    expect((await handle(request)).status).toBe(401);
  });

  it("refuses a replayed issue change like any other captured delivery", async () => {
    const { request } = issueDelivery({ timestamp: 1_000 });
    expect((await handle(request)).status).toBe(401);
  });
});

describe("who the allowlist sees", () => {
  const session = { id: "s1", issue: { id: "i1", identifier: "ENG-688" } };

  it("prefers Linear's own actor — the person who caused the delivery", () => {
    const envelope = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: { agentSession: session },
      actor: { id: "u1", name: "Ada", email: "ada@example.com" },
    });
    expect(toLinearEvent(envelope, "d1")?.body["actor"]).toBe("ada@example.com");
  });

  it("falls back through name and id, then the session's creator", () => {
    const withName = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: { agentSession: session },
      actor: { id: "u1", name: "Ada" },
    });
    expect(toLinearEvent(withName, "d1")?.body["actor"]).toBe("Ada");
    const withId = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: { agentSession: session },
      actor: { id: "u1" },
    });
    expect(toLinearEvent(withId, "d1")?.body["actor"]).toBe("u1");
    const onlyCreator = normalised({
      action: "created",
      type: "AgentSessionEvent",
      data: {
        agentSession: {
          ...session,
          creator: { id: "u9", name: "Creator", email: "c@example.com" },
        },
      },
    });
    expect(toLinearEvent(onlyCreator, "d1")?.body["actor"]).toBe("c@example.com");
  });

  it("is empty only when the delivery carries nobody at all", () => {
    expect(
      toLinearEvent(
        normalised({
          action: "created",
          type: "AgentSessionEvent",
          data: { agentSession: session },
        }),
        "d1",
      )?.body["actor"],
    ).toBe("");
  });
});

/** A signed delivery of a change on an issue: `type` with its `url` and `action`. */
function partDelivery(type: string, change: Readonly<Record<string, unknown>>): Request {
  const raw = JSON.stringify({
    type,
    action: "create",
    createdAt: "2026-09-27T10:00:00.000Z",
    webhookTimestamp: Date.now(),
    url: "https://linear.app/acme/issue/ENG-12/fix-the-flaky-login#comment-1",
    data: { id: "part-uuid", issueId: "issue-uuid" },
    ...change,
  });
  const body = new TextEncoder().encode(raw);
  return new Request("https://hooks.example.test/webhooks/linear", {
    method: "POST",
    headers: { "linear-signature": signatureOf(SECRET, body), "linear-delivery": "delivery-1" },
    body,
  });
}

describe("changes on an issue", () => {
  it("publishes a comment, an attachment and a relation keyed on the issue of the page", async () => {
    for (const [type, event] of [
      ["Comment", "comment"],
      ["Attachment", "attachment"],
      ["IssueRelation", "issue_relation"],
    ] as const) {
      const result = await handle(partDelivery(type, {}));
      expect(result.status).toBe(202);
      expect(result.events).toEqual([
        {
          event,
          target: "ENG-12",
          body: {
            action: "create",
            identifier: "ENG-12",
            delivery: "delivery-1",
            id: "part-uuid",
            createdAt: "2026-09-27T10:00:00.000Z",
          },
        },
      ]);
    }
  });

  it("ignores one that names no issue or no action, and carries what it lacks no further", async () => {
    for (const change of [{ url: "https://linear.app/acme/project/x" }, { action: "" }]) {
      const result = await handle(partDelivery("Comment", change));
      expect(result.status).toBe(202);
      expect(result.events).toEqual([]);
    }
    const bare = await handle(
      partDelivery("Comment", {
        url: "https://linear.app/acme/issue/ENG-12",
        createdAt: "",
        data: {},
      }),
    );
    expect(bare.events).toEqual([
      {
        event: "comment",
        target: "ENG-12",
        body: { action: "create", identifier: "ENG-12", delivery: "delivery-1" },
      },
    ]);
  });
});

describe("agent deliveries without a discriminator", () => {
  function deliver(
    raw: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> {
    const instance = adapter.create(
      {},
      { tenant: "default", project: "default", source: "linear", secrets: [SECRET] },
    );
    const body = new TextEncoder().encode(raw);
    return instance
      .handleWebhook(
        new Request("http://x/webhooks/linear", {
          method: "POST",
          body,
          headers: { "linear-signature": signatureOf(SECRET, body), ...headers },
        }),
        { rest: "" },
      )
      .then(async (result) => ({
        status: result.response.status,
        body: await result.response.text(),
      }));
  }

  it("is accepted, with the type read off the payload — this is how the agent events arrive", async () => {
    const result = await deliver(
      JSON.stringify({
        // Freshness is checked before the type, so a real delivery carries this.
        webhookTimestamp: Date.now(),
        data: {
          agentSession: {
            id: "s",
            issue: { id: "i", identifier: "ENG-688", team: { id: "t", key: "ENG" } },
          },
        },
      }),
    );
    expect(result.status).toBe(202);
    expect(result.body).toContain("ok");
  });

  it("ignores a delivery it cannot classify, so Linear stops retrying it", async () => {
    const result = await deliver(JSON.stringify({ foo: 1 }));
    expect(result.status).toBe(202);
    expect(result.body).toContain("ignored");
  });

  it("refuses a body that is not an object at all, and says so", async () => {
    const result = await deliver(JSON.stringify("nope"));
    expect(result.status).toBe(400);
    expect(result.body).toContain("not an object");
  });

  it("refuses a body that is not JSON, and says so", async () => {
    const result = await deliver("not json at all");
    expect(result.status).toBe(400);
    expect(result.body).toContain("not JSON");
  });

  it("names an unreadable agent session instead of leaving the provider green", async () => {
    // The session is the whole point of the delivery, so a 4xx says so and Linear retries.
    const result = await deliver(
      JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: Date.now(), data: {} }),
    );
    expect(result.status).toBe(400);
    expect(result.body).toContain("unreadable agent session");
  });

  it("takes freshness from Linear's timestamp header when the body has none", async () => {
    const result = await deliver(JSON.stringify({ type: "Comment" }), {
      "linear-timestamp": String(Date.now()),
    });
    expect(result.status).toBe(202);
    expect(result.body).toContain("ignored");
  });

  it("falls back to now when the timestamp header is not a number", async () => {
    const result = await deliver(JSON.stringify({ type: "Comment" }), {
      "linear-timestamp": "not-a-number",
    });
    expect(result.status).toBe(202);
  });
});
