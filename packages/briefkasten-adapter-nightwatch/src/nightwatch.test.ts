import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { adapter, nightwatch } from "./nightwatch";

/** HMAC-SHA256 of the raw body, lowercase hex, as Nightwatch computes it. */
function signatureOf(secret: string, body: Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

const SECRET = "nightwatch-signing-secret";
const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const APPLICATION = "0b9a3c1e-1111-4222-8333-944455556666";

/**
 * A delivery shaped like the documented example (synthetic ids and names): replace with a real
 * capture (`BRIEFKASTEN_CAPTURE_DIR`) once the webhook is configured.
 */
function body(
  input: {
    readonly event?: string;
    readonly timestamp?: string;
    readonly payload?: Record<string, unknown>;
  } = {},
): string {
  return JSON.stringify({
    event: input.event ?? "issue.resolved",
    timestamp: input.timestamp ?? "2026-12-03T09:59:30.000000Z",
    payload: input.payload ?? {
      issue: {
        id: "7c1d2e3f-aaaa-4bbb-8ccc-0d1e2f3a4b5c",
        ref: 42,
        type: "exception",
        title: "RuntimeException: The invoice could not be rendered",
        status: "resolved",
        priority: "high",
        url: `https://nightwatch.laravel.com/eu/applications/${APPLICATION}/issues/42`,
        details: { type: "exception", handled: false, class: "RuntimeException" },
      },
      actor: { id: "u-1", name: "Ada Example", email: "ada@example.test", type: "user" },
      webhook_id: "5e6f7a8b-0000-4000-8000-000000000001",
      application_id: APPLICATION,
      organization_id: "5e6f7a8b-0000-4000-8000-000000000002",
    },
  });
}

function request(
  raw: string,
  signature: string | null = signatureOf(SECRET, new TextEncoder().encode(raw)),
): Request {
  return new Request("https://hooks.example.test/webhooks/nightwatch", {
    method: "POST",
    headers: signature === null ? {} : { "nightwatch-signature": signature },
    body: raw,
  });
}

async function handle(
  incoming: Request,
): Promise<{ readonly status: number; readonly answer: unknown; readonly events: unknown }> {
  const instance = adapter.create(
    {},
    { tenant: "t", project: "p", source: "nightwatch", secrets: [SECRET], now: () => NOW },
  );
  const result = await instance.handleWebhook(incoming, { rest: "" });
  return {
    status: result.response.status,
    answer: await result.response.json(),
    events: result.events,
  };
}

describe("freshness", () => {
  it("accepts a delivery within five minutes either way, and nothing that is not a time", async () => {
    for (const [timestamp, status] of [
      ["2026-12-03T09:56:00Z", 202],
      ["2026-12-03T10:04:00Z", 202],
      ["2026-12-03T09:54:59Z", 401],
      ["yesterday", 401],
    ] as const) {
      expect((await handle(request(body({ timestamp })))).status, timestamp).toBe(status);
    }
  });
});

describe("events", () => {
  it("knows the four issue events and nothing else", async () => {
    for (const action of ["opened", "reopened", "ignored", "resolved"]) {
      const result = await handle(request(body({ event: `issue.${action}` })));
      expect(result.events).toMatchObject([{ event: "error", body: { action } }]);
    }
    for (const event of ["issue.assigned", "deploy.finished"]) {
      expect((await handle(request(body({ event })))).events).toEqual([]);
    }
  });

  it("addresses an issue by its application and ref", async () => {
    expect((await handle(request(body()))).events).toMatchObject([{ target: `${APPLICATION}.42` }]);
  });
});

describe("a delivery", () => {
  it("becomes one error event, addressed <application>.<ref>", async () => {
    const result = await handle(request(body()));
    expect(result.status).toBe(202);
    expect(result.events).toEqual([
      {
        event: "error",
        target: `${APPLICATION}.42`,
        body: {
          action: "resolved",
          application: APPLICATION,
          ref: 42,
          issue: "7c1d2e3f-aaaa-4bbb-8ccc-0d1e2f3a4b5c",
          status: "resolved",
          type: "exception",
          title: "RuntimeException: The invoice could not be rendered",
          priority: "high",
          url: `https://nightwatch.laravel.com/eu/applications/${APPLICATION}/issues/42`,
          actor: "ada@example.test",
          at: "2026-12-03T09:59:30.000000Z",
        },
      },
    ]);
  });

  it("carries the environment of an opened issue, and leaves out what Nightwatch did not send", async () => {
    const raw = body({
      event: "issue.opened",
      payload: {
        issue: { id: "issue-uuid", ref: 7, title: null },
        environment: { id: "env-1", name: "production" },
        actor: { name: "Automation" },
        application_id: APPLICATION,
      },
    });
    const result = await handle(request(raw));
    expect(result.events).toEqual([
      {
        event: "error",
        target: `${APPLICATION}.7`,
        body: {
          action: "opened",
          application: APPLICATION,
          ref: 7,
          issue: "issue-uuid",
          environment: "production",
          actor: "Automation",
          at: "2026-12-03T09:59:30.000000Z",
        },
      },
    ]);
  });

  it("is refused without a signature, with a wrong one, and with one of another secret", async () => {
    const raw = body();
    for (const signature of [
      null,
      "",
      "0".repeat(64),
      signatureOf("another secret", new TextEncoder().encode(raw)),
      signatureOf(SECRET, new TextEncoder().encode(raw)).toUpperCase(),
      `sha256=${signatureOf(SECRET, new TextEncoder().encode(raw))}`,
    ]) {
      const result = await handle(request(raw, signature));
      expect(result.status).toBe(401);
      expect(result.answer).toEqual({ error: "invalid signature" });
      expect(result.events).toEqual([]);
    }
  });

  it("is refused when the body was changed after signing", async () => {
    const signed = signatureOf(SECRET, new TextEncoder().encode(body()));
    const result = await handle(request(body({ event: "issue.opened" }), signed));
    expect(result.status).toBe(401);
  });

  it("is refused when it is a replay from outside the window", async () => {
    const result = await handle(request(body({ timestamp: "2026-12-03T09:40:00.000000Z" })));
    expect(result.status).toBe(401);
    expect(result.answer).toEqual({ error: "stale delivery" });
    expect(result.events).toEqual([]);
  });

  it("names a body that is not JSON, or not a delivery", async () => {
    expect((await handle(request("not json"))).answer).toEqual({ error: "payload is not JSON" });
    const shapeless = await handle(request(JSON.stringify({ event: "issue.opened" })));
    expect(shapeless.status).toBe(400);
    expect(shapeless.answer).toEqual({ error: "payload is not a Nightwatch delivery" });
  });

  it("ignores an event it does not know, without asking for a retry", async () => {
    const result = await handle(request(body({ event: "issue.assigned" })));
    expect(result.status).toBe(202);
    expect(result.answer).toEqual({ ignored: "issue.assigned" });
    expect(result.events).toEqual([]);
  });

  it("names the fields of an issue it cannot read", async () => {
    const result = await handle(
      request(body({ payload: { issue: { id: "x" }, application_id: APPLICATION } })),
    );
    expect(result.status).toBe(400);
    expect(result.answer).toEqual({
      error: "unreadable issue",
      at: [expect.stringContaining("issue.ref")],
      keys: ["issue", "application_id"],
    });
  });
});

describe("the adapter", () => {
  it("verifies with the source's secret from its context and the real clock", async () => {
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "nightwatch", secrets: [SECRET] },
    );
    const result = await instance.handleWebhook(
      request(body({ timestamp: new Date().toISOString() })),
      { rest: "" },
    );
    expect(result.response.status).toBe(202);
    expect(adapter.id).toBe("nightwatch");
    expect(adapter.name).toBe("Nightwatch");
  });

  it("is a source in a TypeScript config, its secrets beside its options", () => {
    const binding = nightwatch({ secrets: [SECRET] });
    expect(binding.id).toBe("nightwatch");
    expect(binding.secrets).toEqual([{ value: SECRET, expiresAt: null }]);
    expect(binding.options).toEqual({});
    expect(binding.definition).toBe(adapter);
    expect(Object.keys(binding.events)).toEqual(["error"]);
  });
});
