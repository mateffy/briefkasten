import { briefkasten, send } from "briefkasten";
import { describe, expect, it } from "vitest";
import { deliveries, samples } from "./samples";
import { adapter, sentry } from "./sentry";

describe("sentry samples", () => {
  it("every sample passes the adapter's verification and yields the event it is named after", async () => {
    const context = { secret: "sentry_test", now: Date.parse("2026-12-03T12:00:00Z"), id: "req_1" };
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "sentry", secrets: [context.secret] },
    );
    const events: string[] = [];
    for (const sample of samples) {
      const delivery = await sample.delivery(context);
      expect(delivery.headers).toMatchObject({
        "request-id": "req_1",
        "sentry-hook-resource": sample.event.split(".")[0],
        "sentry-hook-timestamp": "1796299200",
      });
      const result = await instance.handleWebhook(
        new Request("http://gateway/hooks/sentry", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
        { rest: "" },
      );
      expect(result.response.status, sample.event).toBe(202);
      expect(result.events.map((each) => each.event)).toEqual([sample.event]);
      events.push(`${sample.event} ${String(result.events[0]?.target)}`);
    }
    expect(events).toEqual([
      "issue.created issue:5813940217",
      "issue.resolved issue:5813940217",
      "issue.assigned issue:5813940217",
      "error.created issue:5813940217",
      "event_alert.triggered issue:5813940217",
      "metric_alert.critical alert_rule:7",
      "metric_alert.resolved alert_rule:7",
    ]);
  });

  it("builders take the issue, its title, the project and who acted", () => {
    const created = deliveries.issue.created({
      number: 42,
      title: "Fix login",
      repo: "acme-api",
      author: "ada",
    });
    expect(created.event).toBe("issue.created");
    expect(created.payload).toMatchObject({
      actor: { type: "user", name: "ada" },
      data: {
        issue: {
          id: "42",
          title: "Fix login",
          project: { slug: "acme-api" },
          web_url: "https://acme.sentry.io/issues/42/",
        },
      },
    });
    expect(deliveries.issue.created().payload).toMatchObject({
      actor: { type: "application", id: "sentry" },
    });
    expect(deliveries.issue.assigned({ author: "grace" }).payload).toMatchObject({
      data: { issue: { assignedTo: { name: "grace" } } },
    });
    expect(deliveries.issue.assigned().payload).toMatchObject({
      data: { issue: { assignedTo: { name: "Ada Example" } } },
    });
    expect(deliveries.error.created({ number: 7, title: "Boom" }).payload).toMatchObject({
      data: { error: { issue_id: "7", title: "Boom" } },
    });
    expect(
      deliveries.metricAlert.warning({ number: 9, title: "Slow checkout", repo: "acme-api" })
        .payload,
    ).toMatchObject({
      action: "warning",
      data: {
        description_title: "Warning: Slow checkout",
        metric_alert: {
          id: "9",
          title: "Slow checkout",
          projects: ["acme-api"],
          date_closed: null,
          status: 1,
        },
      },
    });
  });
});

describe("sentry builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = "sentry_test";
    const hooks = briefkasten({
      sources: { sentry: sentry({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("sentry:issue.created", (event) => {
      titles.push(event.body.data.issue.title);
    });
    hooks.on("sentry:**", (event) => {
      events.push(event.event);
    });
    for (const sample of samples) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: "d1" });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/sentry", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await send({
      url: "https://app.example/webhooks/sentry",
      secret,
      delivery: sentry.events.issue.created({ title: "Fix login" }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await send({
      url: "https://app.example/webhooks/sentry",
      secret: "another-secret",
      delivery: sentry.events.metricAlert.warning(),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toEqual([...samples.map((sample) => sample.event), "issue.created"]);
    expect(titles.at(-1)).toBe("Fix login");
  });
});
