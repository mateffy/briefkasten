import { presetAdapter, type WebhookDelivery } from "briefkasten";
import { describe, expect, it } from "vitest";
import { posthogPreset } from "./preset";
import { deliveries } from "./samples";

/**
 * The posthog preset on its own, without the adapter's code: a delivery signed with the source's
 * secret is accepted as the event and target the preset names; one signed with another secret,
 * or changed after signing, is refused. PostHog signs it the Standard Webhooks way (`webhook-signature`).
 */

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const SECRET = `whsec_${btoa("k".repeat(32))}`;
const OTHER = `whsec_${btoa("z".repeat(32))}`;

/** Posts `delivery`, signed with `key` (its body changed after signing when `change` says so). */
async function post(
  delivery: WebhookDelivery,
  key: string,
  change: (body: string) => string = (body) => body,
): Promise<{ readonly status: number; readonly events: readonly unknown[] }> {
  const instance = presetAdapter(posthogPreset).create(
    {},
    { tenant: "t", project: "p", source: "posthog", secrets: [SECRET], now: () => NOW },
  );
  const signed = await delivery.sign(delivery.payload, { secret: key, now: NOW, id: "dlv_1" });
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/hooks/p/posthog", {
      method: "POST",
      headers: signed.headers,
      body: change(signed.body),
    }),
    { rest: "" },
  );
  return { status: result.response.status, events: result.events };
}

describe("the posthog preset", () => {
  it("keeps the source's secret in whsec format", () => {
    expect(posthogPreset.id).toBe("posthog");
    expect(posthogPreset.secret.format).toBe("whsec");
  });

  it("accepts a delivery signed with the secret, as the event and target it names", async () => {
    const result = await post(
      deliveries.errorTrackingIssue.created({ title: "TypeError" }),
      SECRET,
    );
    expect(result.status).toBeLessThan(300);
    expect(result.events).toEqual([
      expect.objectContaining({
        event: "error",
        target: "12345.01936f3a-4b5c-7d8e-9f00-112233445566",
      }),
    ]);
  });

  it("refuses a delivery signed with another secret, or changed after signing", async () => {
    const forged = await post(deliveries.errorTrackingIssue.created({ title: "TypeError" }), OTHER);
    expect(forged.status).toBe(401);
    expect(forged.events).toEqual([]);
    const changed = await post(
      deliveries.errorTrackingIssue.created({ title: "TypeError" }),
      SECRET,
      (body) => body.replace(/}$/, " }"),
    );
    expect(changed.status).toBe(401);
    expect(changed.events).toEqual([]);
  });
});
