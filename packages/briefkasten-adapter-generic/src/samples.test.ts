import { briefkasten, send, withValues } from "briefkasten";
import { describe, expect, it } from "vitest";
import { adapter, generic } from "./generic";
import { deliveries, samples } from "./samples";

describe("generic samples", () => {
  it("every sample passes the adapter's secret check and names its event and target", async () => {
    const context = { secret: "whsec_test", now: Date.parse("2026-12-03T12:00:00Z"), id: "dlv_1" };
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "hook", secrets: [context.secret] },
    );
    const events: string[] = [];
    for (const sample of samples) {
      const delivery = await sample.delivery(context);
      const result = await instance.handleWebhook(
        new Request("http://gateway/hooks/hook", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
        { rest: "" },
      );
      expect(result.response.status).toBe(202);
      events.push(...result.events.map((each) => `${each.event} ${each.target}`));
    }
    expect(events).toEqual(["deploy.finished production", "cron.ran nightly-backup"]);
    expect(adapter.name).toBe("Generic webhook");
  });
});

describe("generic builders", () => {
  it("stamp the time a delivery is sent, unless the payload names one", async () => {
    const context = { secret: "s", now: Date.parse("2026-12-03T10:00:30Z"), id: "d1" };
    const cron = deliveries.cron.ran();
    expect(JSON.parse((await cron.sign(cron.payload, context)).body)).toEqual({
      job: "nightly-backup",
      status: "ok",
      bytes: 48_211_904,
      ranAt: "2026-12-03T10:00:30.000Z",
    });
    const deploy = withValues(deliveries.deploy.finished(), { finishedAt: "2026-12-01T00:00:00Z" });
    expect(JSON.parse((await deploy.sign(deploy.payload, context)).body)).toMatchObject({
      finishedAt: "2026-12-01T00:00:00Z",
    });
  });
});

describe("generic builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = "whsec_generic";
    const hooks = briefkasten({
      sources: { hook: generic({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("hook:deploy.finished", (event) => {
      titles.push(`${String(event.body["service"])} ${String(event.body["version"])}`);
    });
    hooks.on("hook:**", (event) => {
      events.push(event.event);
    });
    for (const sample of samples) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: "d1" });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/hook", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await send({
      url: "https://app.example/webhooks/hook",
      secret,
      delivery: generic.events.deploy.finished({ repo: "acme-api", title: "v2.0.0" }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await send({
      url: "https://app.example/webhooks/hook",
      secret: "another-secret",
      delivery: generic.events.deploy.finished({ repo: "acme-api", title: "v2.0.0" }),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toHaveLength(2 + 1);
    expect(titles.at(-1)).toBe("acme-api v2.0.0");
  });
});
