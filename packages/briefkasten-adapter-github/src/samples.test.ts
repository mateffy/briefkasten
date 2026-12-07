import { briefkasten, send } from "briefkasten";
import { describe, expect, expectTypeOf, it } from "vitest";
import { adapter, github } from "./github";
import { samples } from "./samples";

const context = { secret: "whsec_test", now: Date.parse("2026-12-03T12:00:00Z"), id: "dlv_1" };

describe("github samples", () => {
  it("every sample passes the adapter's own verification and yields its event", async () => {
    const instance = adapter.create(
      adapter.optionsSchema.parse({ auth: { kind: "token", token: "t" } }),
      { tenant: "t", project: "p", source: "gh", secrets: [context.secret] },
    );
    for (const sample of samples) {
      const delivery = await sample.delivery(context);
      const result = await instance.handleWebhook(
        new Request("http://gateway/hooks/gh", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
        { rest: "" },
      );
      expect(result.response.status, sample.event).toBe(202);
      expect(result.events.map((each) => each.event)).toEqual([sample.event]);
      expect(result.events[0]?.target).toContain("acme/shop");
    }
  });

  it("is signed with the secret: another secret fails", async () => {
    const instance = adapter.create(
      adapter.optionsSchema.parse({ auth: { kind: "token", token: "t" } }),
      { tenant: "t", project: "p", source: "gh", secrets: ["other"] },
    );
    const [first] = samples;
    const delivery = await first?.delivery(context);
    const result = await instance.handleWebhook(
      new Request("http://gateway/hooks/gh", {
        method: "POST",
        headers: delivery?.headers ?? {},
        body: delivery?.body ?? "",
      }),
      { rest: "" },
    );
    expect(result.response.status).toBe(401);
    expect(adapter.name).toBe("GitHub");
    expect(adapter.samples).toBe(samples);
  });
});

describe("github builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = "whsec_github";
    const hooks = briefkasten({
      sources: { gh: github({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("gh:pull_request.opened", (event) => {
      expectTypeOf(event.body.pull_request.title).toEqualTypeOf<string>();
      titles.push(
        `${event.body.repository.full_name}#${event.body.pull_request.number} ${event.body.pull_request.title}`,
      );
    });
    hooks.on("gh:**", (event) => {
      events.push(event.event);
    });
    for (const sample of samples) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: `d-${sample.event}` });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/gh", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await send({
      url: "https://app.example/webhooks/gh",
      secret,
      delivery: github.events.pullRequest.opened({
        repo: "acme/api",
        number: 7,
        title: "Fix login",
      }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await send({
      url: "https://app.example/webhooks/gh",
      secret: "another-secret",
      delivery: github.events.pullRequest.opened({
        repo: "acme/api",
        number: 7,
        title: "Fix login",
      }),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toHaveLength(7 + 1);
    expect(titles.at(-1)).toBe("acme/api#7 Fix login");
  });
});
