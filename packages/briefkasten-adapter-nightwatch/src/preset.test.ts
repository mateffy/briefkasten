import { presetAdapter, type WebhookDelivery } from "briefkasten";
import { describe, expect, it } from "vitest";
import { nightwatchPreset } from "./preset";
import { deliveries } from "./samples";

/**
 * The nightwatch preset on its own, without the adapter's code: a delivery signed with the source's
 * secret is accepted as the event and target the preset names; one signed with another secret,
 * or changed after signing, is refused. Nightwatch signs it with HMAC-SHA256 of the body (`Nightwatch-Signature`).
 */

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const SECRET = "nightwatch-signing-secret";
const OTHER = "another-signing-secret";

/** Posts `delivery`, signed with `key` (its body changed after signing when `change` says so). */
async function post(
  delivery: WebhookDelivery,
  key: string,
  change: (body: string) => string = (body) => body,
): Promise<{ readonly status: number; readonly events: readonly unknown[] }> {
  const instance = presetAdapter(nightwatchPreset).create(
    {},
    { tenant: "t", project: "p", source: "nightwatch", secrets: [SECRET], now: () => NOW },
  );
  const signed = await delivery.sign(delivery.payload, { secret: key, now: NOW, id: "dlv_1" });
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/hooks/p/nightwatch", {
      method: "POST",
      headers: signed.headers,
      body: change(signed.body),
    }),
    { rest: "" },
  );
  return { status: result.response.status, events: result.events };
}

describe("the nightwatch preset", () => {
  it("keeps the source's secret in token format", () => {
    expect(nightwatchPreset.id).toBe("nightwatch");
    expect(nightwatchPreset.secret.format).toBe("token");
  });

  it("accepts a delivery signed with the secret, as the event and target it names", async () => {
    const result = await post(deliveries.issue.opened({ number: 42 }), SECRET);
    expect(result.status).toBeLessThan(300);
    expect(result.events).toEqual([
      expect.objectContaining({
        event: "error",
        target: "0b9a3c1e-1111-4222-8333-944455556666.42",
      }),
    ]);
  });

  it("refuses a delivery signed with another secret, or changed after signing", async () => {
    const forged = await post(deliveries.issue.opened({ number: 42 }), OTHER);
    expect(forged.status).toBe(401);
    expect(forged.events).toEqual([]);
    const changed = await post(deliveries.issue.opened({ number: 42 }), SECRET, (body) =>
      body.replace(/}$/, " }"),
    );
    expect(changed.status).toBe(401);
    expect(changed.events).toEqual([]);
  });
});
