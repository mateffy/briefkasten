import { briefkasten, send as post } from "briefkasten";
import { describe, expect, it } from "vitest";
import { adapter, posthog } from "./posthog";
import { samples } from "./samples";

const SECRET = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;

async function send(secret: string, sample: (typeof samples)[number]): Promise<Response> {
  const context = { secret, now: Date.now(), id: "msg_sample" };
  const instance = adapter.create(
    {},
    { tenant: "t", project: "p", source: "posthog", secrets: [secret] },
  );
  const delivery = await sample.delivery(context);
  const result = await instance.handleWebhook(
    new Request("http://gateway/hooks/posthog", {
      method: "POST",
      headers: delivery.headers,
      body: delivery.body,
    }),
    { rest: "" },
  );
  expect(result.events.map((each) => each.body["action"])).toEqual(
    result.response.status === 202 ? [sample.event.split("_").at(-1)] : [],
  );
  return result.response;
}

describe("posthog samples", () => {
  it("every sample passes the adapter's verification and freshness check and yields an event", async () => {
    for (const sample of samples) {
      expect((await send(SECRET, sample)).status, sample.event).toBe(202);
    }
  });

  it("are refused like PostHog's would be when the secret is not a Standard Webhooks one", async () => {
    const [first] = samples;
    expect(first).toBeDefined();
    if (first !== undefined) {
      expect((await send("not base64!", first)).status).toBe(401);
    }
  });
});

describe("posthog builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
    const hooks = briefkasten({
      sources: { ph: posthog({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("ph:error", (event) => {
      titles.push(`${event.body["action"]} ${String(event.body["title"])}`);
    });
    hooks.on("ph:**", (event) => {
      events.push(event.event);
    });
    // Each delivery has an id of its own: Standard Webhooks publishes a webhook-id once.
    for (const [index, sample] of samples.entries()) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: `d${index}` });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/ph", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await post({
      url: "https://app.example/webhooks/ph",
      secret,
      delivery: posthog.events.errorTrackingIssue.created({ title: "Fix login" }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await post({
      url: "https://app.example/webhooks/ph",
      secret: "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      delivery: posthog.events.errorTrackingIssue.created({ title: "Fix login" }),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toHaveLength(2 + 1);
    expect(titles.at(-1)).toBe("created Fix login");
  });
});
