import { describe, expect, it } from "vitest";
import {
  DELIVERY_WINDOW_MS,
  actionOf,
  adapter,
  isFresh,
  posthog,
  posthogInstance,
  targetOf,
} from "./posthog";
import { signatureOf } from "./signature";

/** A secret the way `fabrik briefkasten setup` makes one: whsec_ and 32 bytes, base64. */
const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const KEY = Buffer.alloc(32, 7);
const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const SENT = String(NOW / 1000 - 30);
const ISSUE = "01936f3a-4b5c-7d8e-9f00-112233445566";

/**
 * A delivery with the JSON Body docs/posthog.md tells to paste, rendered (synthetic ids): replace
 * with a real capture (`BRIEFKASTEN_CAPTURE_DIR`) once the destination is configured.
 */
function alert(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: "$error_tracking_issue_reopened",
    issue: ISSUE,
    project: 12345,
    title: "TypeError",
    status: "active",
    fingerprint: "c0ffee",
    ...fields,
  });
}

function request(
  raw: string,
  input: {
    readonly id?: string | null;
    readonly timestamp?: string | null;
    readonly signature?: string | null;
  } = {},
): Request {
  const id = input.id === undefined ? "msg_2q9b" : input.id;
  const timestamp = input.timestamp === undefined ? SENT : input.timestamp;
  const signature =
    input.signature === undefined
      ? `v1,${signatureOf(KEY, id ?? "", timestamp ?? "", new TextEncoder().encode(raw))}`
      : input.signature;
  const headers = new Headers({ "content-type": "application/json" });
  const pairs: readonly (readonly [string, string | null])[] = [
    ["webhook-id", id],
    ["webhook-timestamp", timestamp],
    ["webhook-signature", signature],
  ];
  for (const [name, value] of pairs) {
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return new Request("https://hooks.example.test/webhooks/posthog", {
    method: "POST",
    headers,
    body: raw,
  });
}

async function handle(
  incoming: Request,
): Promise<{ readonly status: number; readonly answer: unknown; readonly events: unknown }> {
  const result = await posthogInstance(SECRET, () => NOW).handleWebhook(incoming, { rest: "" });
  return {
    status: result.response.status,
    answer: await result.response.json(),
    events: result.events,
  };
}

describe("freshness and events", () => {
  it("accepts a timestamp in seconds within the window, and nothing else", () => {
    expect(isFresh(String(NOW / 1000 - 299), NOW, DELIVERY_WINDOW_MS)).toBe(true);
    expect(isFresh(String(NOW / 1000 + 299), NOW, DELIVERY_WINDOW_MS)).toBe(true);
    expect(isFresh(String(NOW / 1000 - 301), NOW, DELIVERY_WINDOW_MS)).toBe(false);
    expect(isFresh("1.5", NOW, DELIVERY_WINDOW_MS)).toBe(false);
  });

  it("reads the action of error tracking's issue events only", () => {
    expect(actionOf("$error_tracking_issue_created")).toBe("created");
    expect(actionOf("$error_tracking_issue_resolved")).toBe("resolved");
    expect(actionOf("$error_tracking_issue_")).toBeUndefined();
    expect(actionOf("$pageview")).toBeUndefined();
    expect(targetOf("12345", ISSUE)).toBe(`12345.${ISSUE}`);
  });
});

describe("a delivery", () => {
  it("becomes one error event, addressed <project>.<issue>", async () => {
    const result = await handle(request(alert()));
    expect(result.status).toBe(202);
    expect(result.events).toEqual([
      {
        event: "error",
        target: `12345.${ISSUE}`,
        body: {
          action: "reopened",
          project: "12345",
          issue: ISSUE,
          title: "TypeError",
          status: "active",
          fingerprint: "c0ffee",
          delivery: "msg_2q9b",
          at: "2026-12-03T09:59:30.000Z",
        },
      },
    ]);
  });

  it("takes the project as text too, and leaves out hints a template rendered empty", async () => {
    const raw = alert({
      event: "$error_tracking_issue_spiking",
      project: "12345",
      status: "",
      title: null,
      fingerprint: undefined,
    });
    const result = await handle(request(raw));
    expect(result.events).toEqual([
      {
        event: "error",
        target: `12345.${ISSUE}`,
        body: {
          action: "spiking",
          project: "12345",
          issue: ISSUE,
          delivery: "msg_2q9b",
          at: "2026-12-03T09:59:30.000Z",
        },
      },
    ]);
  });

  it("is refused without the signing headers, or with a signature that does not match", async () => {
    const raw = alert();
    const good = `v1,${signatureOf(KEY, "msg_2q9b", SENT, new TextEncoder().encode(raw))}`;
    for (const headers of [
      { signature: null },
      { id: null },
      { id: "" },
      { timestamp: null },
      { signature: "v1,AAAA" },
      { signature: good.replace("v1,", "v2,") },
      { signature: good, id: "msg_other" },
      { signature: good, timestamp: String(Number(SENT) + 1) },
      {
        signature: `v1,${signatureOf(Buffer.alloc(32, 9), "msg_2q9b", SENT, new TextEncoder().encode(raw))}`,
      },
    ]) {
      const result = await handle(request(raw, headers));
      expect(result.status).toBe(401);
      expect(result.answer).toEqual({ error: "invalid signature" });
      expect(result.events).toEqual([]);
    }
  });

  it("is refused when the body changed after signing", async () => {
    const signed = `v1,${signatureOf(KEY, "msg_2q9b", SENT, new TextEncoder().encode(alert()))}`;
    const result = await handle(request(alert({ project: 1 }), { signature: signed }));
    expect(result.status).toBe(401);
  });

  it("is refused when it is a replay from outside the window", async () => {
    const result = await handle(request(alert(), { timestamp: String(NOW / 1000 - 3600) }));
    expect(result.status).toBe(401);
    expect(result.answer).toEqual({ error: "stale delivery" });
  });

  it("names a body that is not JSON, and one that does not match the documented JSON Body", async () => {
    expect((await handle(request("nope"))).answer).toEqual({ error: "payload is not JSON" });
    const unreadable = await handle(request(alert({ issue: "42", project: "acme" })));
    expect(unreadable.status).toBe(400);
    expect(unreadable.answer).toEqual({
      error: "unreadable alert",
      at: [expect.stringContaining("issue"), expect.stringContaining("project")],
    });
  });

  it("ignores another event, or a body with none, without asking for a retry", async () => {
    const other = await handle(request(JSON.stringify({ event: "$pageview" })));
    expect(other.status).toBe(202);
    expect(other.answer).toEqual({ ignored: "$pageview" });
    expect(other.events).toEqual([]);
    expect((await handle(request("[]"))).answer).toEqual({ ignored: "unknown" });
  });
});

describe("the adapter", () => {
  it("verifies with the source's secret from its context and the real clock", async () => {
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "posthog", secret: SECRET },
    );
    const result = await instance.handleWebhook(
      request(alert(), { timestamp: String(Math.floor(Date.now() / 1000)) }),
      { rest: "" },
    );
    expect(result.response.status).toBe(202);
    expect(adapter.name).toBe("PostHog");
  });

  it("is a source in a TypeScript config, its secret beside its options", () => {
    const binding = posthog({ secret: SECRET });
    expect(binding.id).toBe("posthog");
    expect(binding.secret).toBe(SECRET);
    expect(binding.options).toEqual({});
    expect(binding.definition).toBe(adapter);
  });

  it("verifies nothing with a secret that is not a Standard Webhooks one", async () => {
    const result = await posthogInstance("short", () => NOW).handleWebhook(request(alert()), {
      rest: "",
    });
    expect(result.response.status).toBe(401);
  });
});
