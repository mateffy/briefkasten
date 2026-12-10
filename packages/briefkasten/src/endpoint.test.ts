import { describe, expect, it } from "vitest";
import {
  ANSWER_HEAD_BYTES,
  PUSH_DELIVERY,
  PUSH_RECEIPTS,
  deliveryAnswer,
  endpointUrlRefusal,
  loopbackAddress,
  newEndpointId,
  privateAddress,
  retryAfterSeconds,
  webhookPayload,
  webhookType,
} from "./endpoint";
import { DeliveryPolicy } from "./model";
import { validEndpointId } from "./standard-webhooks";

describe("push endpoints", () => {
  it("retry on the Standard Webhooks schedule, ten attempts in all, by default", () => {
    expect(PUSH_RECEIPTS.attempts).toBe(10);
    expect(PUSH_RECEIPTS.backoff).toEqual({
      kind: "schedule",
      seconds: [5, 300, 1800, 7200, 18_000, 36_000, 50_400, 72_000, 86_400],
      jitter: 0.1,
    });
    expect(DeliveryPolicy.parse(PUSH_DELIVERY)).toEqual(PUSH_DELIVERY);
  });

  it("have ids a v2a signature can be made for", () => {
    const id = newEndpointId((size) => new Uint8Array(size).fill(7));
    expect(id).toMatch(/^ep_[0-9A-Za-z]{16}$/);
    expect(validEndpointId(id)).toBe(true);
  });

  it("name an event's type <source>.<event>, segments of A-Z a-z 0-9 _", () => {
    expect(webhookType("github", "pull_request.opened")).toBe("github.pull_request.opened");
    expect(webhookType("acme-github", "issue:created/v2")).toBe("acme_github.issue_created_v2");
    expect(webhookType("linear", "Issue..update.")).toBe("linear.Issue.update");
  });

  it("are POSTed { type, timestamp, data }: the event as a stream gives it", () => {
    const event = {
      id: "01JF",
      tenant: "default",
      project: "acme-shop",
      adapter: "github",
      source: "github",
      target: "acme/shop:pull:1",
      event: "pull_request.opened",
      at: "2026-12-08T10:00:00.000Z",
      body: { number: 1 },
    };
    expect(webhookPayload({ ...event, test: false })).toEqual({
      type: "github.pull_request.opened",
      timestamp: "2026-12-08T10:00:00.000Z",
      data: event,
    });
    expect(webhookPayload({ ...event, test: true }).data.test).toBe(true);
  });
});

describe("privateAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.94.70.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "[::1]",
    "::",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "localhost",
    "api.localhost",
    "printer.local",
    "db.internal",
    "nas.home.arpa",
    "intranet",
  ])("is true for %s", (host) => {
    expect(privateAddress(host)).toBe(true);
  });

  it.each([
    "93.184.215.14",
    "8.8.8.8",
    "2606:4700::1",
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    "app.example.com",
    "example.com.",
  ])("is false for %s", (host) => {
    expect(privateAddress(host)).toBe(false);
  });
});

describe("loopbackAddress", () => {
  it.each([
    "127.0.0.1",
    "127.9.8.7",
    "[::1]",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "localhost",
    "localhost.",
  ])("is true for %s", (host) => {
    expect(loopbackAddress(host)).toBe(true);
  });

  it.each([
    "10.0.0.1",
    "192.168.1.1",
    "100.94.70.1",
    "8.8.8.8",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:808:808",
    "printer.local",
    "db.internal",
    "app.example.com",
  ])("is false for %s", (host) => {
    expect(loopbackAddress(host)).toBe(false);
  });
});

describe("endpointUrlRefusal", () => {
  it("takes any http(s) URL on a self-hosted instance", () => {
    expect(endpointUrlRefusal("http://localhost:3000/hook", "single")).toBeUndefined();
    expect(endpointUrlRefusal("http://10.0.0.5/hook", "personal")).toBeUndefined();
  });

  it("takes only https to the internet on the hosted service", () => {
    expect(endpointUrlRefusal("https://app.example.com/hook", "multi")).toBeUndefined();
    expect(endpointUrlRefusal("http://app.example.com/hook", "multi")).toBe(
      "an endpoint is an https URL",
    );
    expect(endpointUrlRefusal("https://127.0.0.1/hook", "multi")).toMatch(
      /127\.0\.0\.1 is a private/,
    );
    expect(endpointUrlRefusal("https://2130706433/hook", "multi")).toMatch(/127\.0\.0\.1/);
    expect(endpointUrlRefusal("https://[::1]/hook", "multi")).toMatch(/private/);
  });

  it("refuses what is not an http(s) URL", () => {
    expect(endpointUrlRefusal("not a url", "single")).toBe("not a URL");
    expect(endpointUrlRefusal("ftp://app.example.com/hook", "single")).toBe(
      "an endpoint is an http or https URL",
    );
  });
});

const T0 = 1_767_000_000_000;

describe("retryAfterSeconds", () => {
  it("reads seconds and dates, and nothing else", () => {
    expect(retryAfterSeconds(null, T0)).toBeUndefined();
    expect(retryAfterSeconds(" 7 ", T0)).toBe(7);
    expect(retryAfterSeconds(new Date(T0 + 9000).toUTCString(), T0)).toBe(9);
    expect(retryAfterSeconds(new Date(T0 - 5000).toUTCString(), T0)).toBe(0);
    expect(retryAfterSeconds("soon", T0)).toBeUndefined();
  });
});

/** A body that gives `chunks` and then, if asked, breaks off. */
function streamed(chunks: readonly string[], breaks = false): ReadableStream<Uint8Array> {
  const queue = chunks.map((chunk) => new TextEncoder().encode(chunk));
  return new ReadableStream({
    pull(controller) {
      const next = queue.shift();
      if (next !== undefined) {
        controller.enqueue(next);
      } else if (breaks) {
        controller.error(new Error("reset"));
      } else {
        controller.close();
      }
    },
  });
}

describe("deliveryAnswer", () => {
  it("takes a 2xx as delivered and does not read its body", async () => {
    const response = new Response("thanks", { status: 202 });
    expect(await deliveryAnswer(response, T0)).toEqual({
      status: 202,
      ok: true,
      gone: false,
      redirect: false,
    });
    expect(await deliveryAnswer(new Response(null, { status: 204 }), T0)).toMatchObject({
      ok: true,
    });
  });

  it("says a failure's status, the start of its body, and a throttled answer's wait", async () => {
    expect(
      await deliveryAnswer(
        new Response("slow down", { status: 429, headers: { "retry-after": "12" } }),
        T0,
      ),
    ).toEqual({
      status: 429,
      ok: false,
      gone: false,
      redirect: false,
      head: "slow down",
      retryIn: 12,
    });
    expect(
      await deliveryAnswer(
        new Response("no", { status: 500, headers: { "retry-after": "12" } }),
        T0,
      ),
    ).toEqual({ status: 500, ok: false, gone: false, redirect: false, head: "no" });
    expect(await deliveryAnswer(new Response(null, { status: 410 }), T0)).toEqual({
      status: 410,
      ok: false,
      gone: true,
      redirect: false,
    });
    expect(
      await deliveryAnswer(new Response(null, { status: 302, headers: { location: "/x" } }), T0),
    ).toMatchObject({ redirect: true, ok: false });
  });

  it("reads no more of a long body than it keeps", async () => {
    const pulled: string[] = [];
    const chunk = "x".repeat(600);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled.push(chunk);
        controller.enqueue(new TextEncoder().encode(chunk));
      },
    });
    const answer = await deliveryAnswer(new Response(body, { status: 500 }), T0);
    expect(answer.head).toBe("x".repeat(ANSWER_HEAD_BYTES));
    expect(pulled.length).toBeLessThan(5);
  });

  it("keeps what a body said before it broke off", async () => {
    const answer = await deliveryAnswer(
      new Response(streamed(["half"], true), { status: 502 }),
      T0,
    );
    expect(answer.head).toBe("half");
    expect(
      (await deliveryAnswer(new Response(streamed([], true), { status: 502 }), T0)).head,
    ).toBeUndefined();
  });
});
