import { presetAdapter, type WebhookDelivery } from "briefkasten";
import { describe, expect, it } from "vitest";
import { githubPreset } from "./preset";
import { deliveries } from "./samples";

/**
 * The github preset on its own, without the adapter's code: a delivery signed with the source's
 * secret is accepted as the event and target the preset names; one signed with another secret,
 * or changed after signing, is refused. GitHub signs it with HMAC-SHA256 of the body (`X-Hub-Signature-256`).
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
  const instance = presetAdapter(githubPreset).create(
    {},
    { tenant: "t", project: "p", source: "github", secrets: [SECRET], now: () => NOW },
  );
  const signed = await delivery.sign(delivery.payload, { secret: key, now: NOW, id: "dlv_1" });
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/hooks/p/github", {
      method: "POST",
      headers: signed.headers,
      body: change(signed.body),
    }),
    { rest: "" },
  );
  return { status: result.response.status, events: result.events };
}

describe("the github preset", () => {
  it("keeps the source's secret in whsec format", () => {
    expect(githubPreset.id).toBe("github");
    expect(githubPreset.secret.format).toBe("whsec");
  });

  // The preset names no target: the gateway's default, `hook`, until the adapter's code
  // (`refine`) names the real one.
  it("accepts a delivery signed with the secret, as the event it names", async () => {
    const result = await post(
      deliveries.pullRequest.opened({ repo: "acme/shop", number: 42 }),
      SECRET,
    );
    expect(result.status).toBeLessThan(300);
    expect(result.events).toEqual([
      expect.objectContaining({
        event: "pull_request.opened",
        target: "hook",
        dedupe: { id: "dlv_1", ttlSeconds: expect.any(Number) },
      }),
    ]);
  });

  it("refuses a delivery signed with another secret, or changed after signing", async () => {
    const forged = await post(
      deliveries.pullRequest.opened({ repo: "acme/shop", number: 42 }),
      OTHER,
    );
    expect(forged.status).toBe(401);
    expect(forged.events).toEqual([]);
    const changed = await post(
      deliveries.pullRequest.opened({ repo: "acme/shop", number: 42 }),
      SECRET,
      (body) => body.replace(/}$/, " }"),
    );
    expect(changed.status).toBe(401);
    expect(changed.events).toEqual([]);
  });
});
