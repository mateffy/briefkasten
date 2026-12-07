import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { adapter, sentry } from "./sentry";

/** HMAC-SHA256 of the raw body, lowercase hex, as Sentry computes it. */
function signatureOf(secret: string, body: Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

const SECRET = "sentry-client-secret";

/**
 * A delivery shaped like Sentry's documented examples (synthetic ids and names): replace with a
 * real capture (`BRIEFKASTEN_CAPTURE_DIR`) once the integration is configured.
 */
const ISSUE = {
  action: "resolved",
  installation: { uuid: "24b397fc-a86e-43ef-9297-949e21b82480" },
  data: {
    issue: {
      id: "1234567890",
      shortId: "ACME-SHOP-Y",
      title: "TypeError: total is undefined",
      status: "resolved",
      project: { id: "4509877862268928", name: "acme-shop", slug: "acme-shop" },
      web_url: "https://acme.sentry.io/issues/1234567890/",
      seerFixabilityScore: null,
    },
  },
  actor: { type: "user", id: 2817364, name: "Ada Example" },
};

function request(
  raw: string,
  resource: string | null = "issue",
  signature: string | null = signatureOf(SECRET, new TextEncoder().encode(raw)),
): Request {
  const headers: Record<string, string> = { "request-id": "req-1" };
  if (resource !== null) headers["sentry-hook-resource"] = resource;
  if (signature !== null) headers["sentry-hook-signature"] = signature;
  return new Request("https://hooks.example.test/webhooks/sentry", {
    method: "POST",
    headers,
    body: raw,
  });
}

async function handle(incoming: Request): Promise<{
  readonly status: number;
  readonly answer: unknown;
  readonly events: readonly unknown[];
}> {
  const instance = adapter.create(
    {},
    { tenant: "t", project: "p", source: "sentry", secrets: [SECRET] },
  );
  const result = await instance.handleWebhook(incoming, { rest: "" });
  return {
    status: result.response.status,
    answer: await result.response.json(),
    events: result.events,
  };
}

describe("resources and actions", () => {
  it("publishes the four resources' documented actions, and acknowledges any other", async () => {
    for (const [resource, action, published] of [
      ["issue", "assigned", true],
      ["issue", "deleted", false],
      ["metric_alert", "warning", true],
      ["installation", "created", false],
      ["toString", "created", false],
    ] as const) {
      const data =
        resource === "metric_alert"
          ? { metric_alert: { id: "4", alert_rule: { id: 7, name: "Too many errors" } } }
          : ISSUE.data;
      const result = await handle(request(JSON.stringify({ action, data }), resource));
      expect(result.status, `${resource}.${action}`).toBe(202);
      expect(result.events, `${resource}.${action}`).toHaveLength(published ? 1 : 0);
    }
  });
});

describe("a delivery", () => {
  it("becomes one <resource>.<action> event with the delivery as its body", async () => {
    const result = await handle(request(JSON.stringify(ISSUE)));
    expect(result.status).toBe(202);
    expect(result.answer).toEqual({ ok: true });
    expect(result.events).toEqual([
      {
        event: "issue.resolved",
        target: "issue:1234567890",
        body: { ...ISSUE, actor: { ...ISSUE.actor, id: "2817364" } },
      },
    ]);
  });

  it("addresses errors and event alerts by their issue, metric alerts by their rule", async () => {
    const event = { event_id: "bb78", issue_id: 1170820242, title: "ReferenceError", project: 1 };
    const first = async (body: unknown, resource: string): Promise<unknown> =>
      (await handle(request(JSON.stringify(body), resource))).events[0];
    expect(await first({ action: "created", data: { error: event } }, "error")).toMatchObject({
      event: "error.created",
      target: "issue:1170820242",
      body: { data: { error: { issue_id: "1170820242", project: "1" } } },
    });
    expect(
      await first(
        { action: "triggered", data: { event, triggered_rule: "Very Important Alert!" } },
        "event_alert",
      ),
    ).toMatchObject({ event: "event_alert.triggered", target: "issue:1170820242" });
    expect(
      await first(
        {
          action: "critical",
          data: { metric_alert: { id: "4", alert_rule: { id: 7, name: "Too many errors" } } },
        },
        "metric_alert",
      ),
    ).toMatchObject({ event: "metric_alert.critical", target: "alert_rule:7" });
    expect((await handle(request(JSON.stringify({ action: "created", data: {} })))).status).toBe(
      400,
    );
  });

  it("is refused without a signature, with a wrong one, and with one of another secret", async () => {
    const raw = JSON.stringify(ISSUE);
    for (const signature of [
      null,
      "",
      "0".repeat(64),
      signatureOf("another secret", new TextEncoder().encode(raw)),
      signatureOf(SECRET, new TextEncoder().encode(raw)).toUpperCase(),
      `sha256=${signatureOf(SECRET, new TextEncoder().encode(raw))}`,
    ]) {
      const result = await handle(request(raw, "issue", signature));
      expect(result.status).toBe(401);
      expect(result.answer).toEqual({ error: "invalid signature" });
      expect(result.events).toEqual([]);
    }
  });

  it("is refused when the body was changed after signing", async () => {
    const signed = signatureOf(SECRET, new TextEncoder().encode(JSON.stringify(ISSUE)));
    const changed = JSON.stringify({ ...ISSUE, action: "created" });
    expect((await handle(request(changed, "issue", signed))).status).toBe(401);
  });

  it("needs the resource header", async () => {
    for (const resource of [null, ""]) {
      const result = await handle(request(JSON.stringify(ISSUE), resource));
      expect(result.status).toBe(400);
      expect(result.answer).toEqual({ error: "no Sentry-Hook-Resource header" });
    }
  });

  it("names a body that is not JSON, or not a delivery", async () => {
    expect((await handle(request("not json"))).answer).toEqual({ error: "payload is not JSON" });
    const shapeless = await handle(request(JSON.stringify({ action: "created" })));
    expect(shapeless.status).toBe(400);
    expect(shapeless.answer).toEqual({ error: "payload is not a Sentry delivery" });
  });

  it("ignores a resource or an action it does not publish, without asking for a retry", async () => {
    const installation = await handle(
      request(JSON.stringify({ action: "created", data: { installation: {} } }), "installation"),
    );
    expect(installation.status).toBe(202);
    expect(installation.answer).toEqual({ ignored: "installation.created" });
    expect(installation.events).toEqual([]);
    const deleted = await handle(request(JSON.stringify({ ...ISSUE, action: "deleted" })));
    expect(deleted.answer).toEqual({ ignored: "issue.deleted" });
  });

  it("names the fields of a resource it cannot read", async () => {
    const result = await handle(
      request(JSON.stringify({ action: "created", data: { issue: { title: "t" } } })),
    );
    expect(result.status).toBe(400);
    expect(result.answer).toEqual({
      error: "unreadable issue",
      at: [expect.stringContaining("data.issue.id")],
      keys: ["issue"],
    });
  });
});

describe("the adapter", () => {
  it("verifies with the source's secret from its context", async () => {
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "sentry", secrets: [SECRET] },
    );
    const result = await instance.handleWebhook(request(JSON.stringify(ISSUE)), { rest: "" });
    expect(result.response.status).toBe(202);
    expect(adapter.id).toBe("sentry");
    expect(adapter.name).toBe("Sentry");
  });

  it("is a source in a TypeScript config, its secrets beside its options", () => {
    const binding = sentry({ secrets: [SECRET] });
    expect(binding.id).toBe("sentry");
    expect(binding.secrets).toEqual([{ value: SECRET, expiresAt: null }]);
    expect(binding.options).toEqual({});
    expect(binding.definition).toBe(adapter);
    expect(Object.keys(binding.events)).toEqual(["issue", "error", "event_alert", "metric_alert"]);
  });
});
