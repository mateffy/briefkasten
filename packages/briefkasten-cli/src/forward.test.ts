import { forwardDeliveryProblems } from "@briefkasten/testing/push-delivery";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import {
  newWebhookSecret,
  verifyWebhook,
  webhookType,
  type BriefkastenEvent,
  type Delivered,
  type Forward,
} from "briefkasten";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { forwardEvent, forwardSummary, NO_ACK_WAITS_SECONDS } from "./forward";
import { forwardingOf, forwardsOf, type Forwarding, type ForwardsQuery } from "./forward-targets";
import type { Notice } from "./output";
import { harness, json, on, type Harness } from "./test-kit";

const TARGET = "http://127.0.0.1:3000/hooks";
const SECRET = newWebhookSecret((size) => Uint8Array.from({ length: size }, (_, index) => index));

const EVENT: BriefkastenEvent = {
  id: "e1",
  tenant: "default",
  project: "acme-shop",
  adapter: "github",
  source: "shop",
  target: "octo/repo:pull:12",
  event: "pull_request.opened",
  at: "2026-12-08T10:00:00.000Z",
  body: { number: 12 },
};

/** A delivery the forward dispatch settles, with what it said. */
function delivered(signal = new AbortController().signal): {
  readonly delivered: Delivered<BriefkastenEvent>;
  readonly said: { acked: number; readonly nacked: unknown[] };
} {
  const said: { acked: number; nacked: unknown[] } = { acked: 0, nacked: [] };
  return {
    said,
    delivered: {
      event: EVENT,
      delivery: null,
      signal,
      ack: () => {
        said.acked += 1;
      },
      nack: (options) => {
        said.nacked.push(options);
      },
      settled: () => said.acked > 0 || said.nacked.length > 0,
    },
  };
}

const StatusLine = z.record(z.string(), z.unknown());

/** The status lines a run wrote, read as JSON. */
function lines(h: Harness): Record<string, unknown>[] {
  return h.io.err.map((line) => {
    const parsed: unknown = JSON.parse(line);
    return StatusLine.parse(parsed);
  });
}

/** A notice that keeps each status line, with its words, as JSON on the harness's stderr. */
function noticeOf(h: Harness): Notice {
  return (type, words, fields) => h.io.err.push(JSON.stringify({ type, words, ...fields }));
}

const QUIET = { noAck: false, quiet: false, verbose: false };

function forwarding(
  h: Harness,
  forwards: readonly Forward[],
  overrides: Partial<typeof QUIET> = {},
): Forwarding {
  return forwardingOf(
    h.deps,
    { noForwards: true, allowPrivate: true },
    { forwards, inline: [] },
    { ...QUIET, ...overrides },
  );
}

async function forwardsOfFile(
  h: Harness,
  value: unknown,
  name = "briefkasten.forward.json",
): Promise<void> {
  await writeFile(join(h.dir, name), JSON.stringify(value), { mode: 0o600 });
}

const NONE: ForwardsQuery = { noForwards: false, allowPrivate: false };

describe("forwarding an event", () => {
  async function setup(overrides: Partial<typeof QUIET> = {}): Promise<{
    h: Harness;
    forwarding: Forwarding;
  }> {
    const h = await harness();
    const result = await forwardsOf(h.deps, { ...NONE, inline: TARGET });
    return { h, forwarding: forwarding(h, result.forwards, overrides) };
  }

  it("posts a signed delivery to every forward that takes it, and acks", async () => {
    const { h, forwarding: fwd } = await setup();
    h.routes.push(on("POST", "/hooks", () => json({ ok: true })));
    const { delivered: delivery, said } = delivered();
    await forwardEvent(h.deps, fwd, delivery, noticeOf(h));
    expect(said).toEqual({ acked: 1, nacked: [] });
    const [request] = h.requests;
    expect(request?.method).toBe("POST");
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("webhook-signature")).toMatch(/^v1,/);
    expect(request?.headers.get("x-briefkasten-forward")).toBe("default");
    expect(request?.headers.get("user-agent")).toBe("briefkasten/9.9.9");
    expect(lines(h)).toEqual([
      expect.objectContaining({ type: "forward", status: 200, target: "default", attempt: 1 }),
    ]);
    expect(fwd.tally).toEqual({ seen: 1, forwarded: 1, failed: 0, skipped: 0, dead: 0 });
  });

  it("nacks with the status and the answer's head, and a throttled answer's Retry-After", async () => {
    const { h, forwarding: fwd } = await setup();
    h.routes.push(
      on(
        "POST",
        "/hooks",
        () => new Response("boom: it broke", { status: 502, headers: { "retry-after": "7" } }),
      ),
    );
    const { delivered: delivery, said } = delivered();
    await forwardEvent(h.deps, fwd, delivery, noticeOf(h));
    expect(said.nacked).toEqual([
      { error: "forward default: HTTP 502: boom: it broke", retryIn: 7 },
    ]);
    expect(lines(h)[0]).toMatchObject({ status: 502, failed: true });
    expect(fwd.tally).toMatchObject({ seen: 1, forwarded: 0, failed: 1 });
  });

  it("calls a redirect a failure, and does not follow it", async () => {
    const { h, forwarding: fwd } = await setup();
    h.routes.push(
      on("POST", "/hooks", () => new Response(null, { status: 307, headers: { location: "/x" } })),
    );
    const { delivered: delivery, said } = delivered();
    await forwardEvent(h.deps, fwd, delivery, noticeOf(h));
    expect(said.nacked).toEqual([
      { error: "forward default: HTTP 307, a redirect: redirects are not followed" },
    ]);
    expect(h.requests).toHaveLength(1);
  });

  it("turns a forward off for the run when it answers 410, and fails what only it takes", async () => {
    const { h, forwarding: fwd } = await setup();
    h.routes.push(on("POST", "/hooks", () => new Response("gone", { status: 410 })));
    const first = delivered();
    await forwardEvent(h.deps, fwd, first.delivered, noticeOf(h));
    expect(fwd.disabled.has("default")).toBe(true);
    expect(first.said.nacked).toEqual([{ error: "forward default: HTTP 410: gone" }]);
    expect(lines(h)[0]).toMatchObject({
      words: "forward default answered 410 Gone: it is off for this run",
    });
    const second = delivered();
    await forwardEvent(h.deps, fwd, second.delivered, noticeOf(h));
    expect(h.requests).toHaveLength(1);
    expect(second.said.nacked).toEqual([
      { error: "every forward that takes it answered 410 Gone during this run: default" },
    ]);
    expect(lines(h).at(-1)).toMatchObject({ type: "forward", event: "e1", failed: true });
    const off = forwarding(h, fwd.forwards, { quiet: true });
    off.disabled.add("default");
    await forwardEvent(h.deps, off, delivered().delivered, () => {
      throw new Error("nothing is said with --quiet");
    });
  });

  it("nacks on a network error and on a timeout", async () => {
    const { h, forwarding: fwd } = await setup();
    h.routes.push(
      on("POST", "/hooks", () => {
        throw new Error("connection refused");
      }),
    );
    const broken = delivered();
    await forwardEvent(h.deps, fwd, broken.delivered, noticeOf(h));
    expect(broken.said.nacked).toEqual([{ error: "forward default: connection refused" }]);
    expect(lines(h)[0]).toMatchObject({ failed: true });

    const slow = await setup();
    slow.h.routes.push(
      on("POST", "/hooks", () => {
        slow.h.timeouts.at(-1)?.controller.abort();
        throw new Error("aborted");
      }),
    );
    const timed = delivered();
    await forwardEvent(slow.h.deps, slow.forwarding, timed.delivered, noticeOf(slow.h));
    expect(timed.said.nacked).toEqual([{ error: "forward default: timed out after 30s" }]);
    expect(slow.h.timeouts[0]?.ms).toBe(30_000);
  });

  it("fails the event when one of several forwards fails", async () => {
    const h = await harness();
    await forwardsOfFile(h, {
      forwards: [
        { name: "good", to: TARGET, secret: SECRET },
        { name: "bad", to: "http://127.0.0.1:3000/other", secret: SECRET },
      ],
    });
    const result = await forwardsOf(h.deps, NONE);
    h.routes.push(on("POST", "/hooks", () => json({ ok: true })));
    h.routes.push(on("POST", "/other", () => new Response("nope", { status: 500 })));
    const { delivered: delivery, said } = delivered();
    await forwardEvent(h.deps, forwarding(h, result.forwards), delivery, noticeOf(h));
    expect(said.acked).toBe(0);
    expect(said.nacked).toEqual([{ error: "forward bad: HTTP 500: nope" }]);
    expect(h.requests).toHaveLength(2);
  });

  it("acks without a request when nothing takes the event, and says so with --verbose", async () => {
    const h = await harness();
    await forwardsOfFile(h, {
      forwards: [{ name: "shop", to: TARGET, secret: SECRET, match: { source: "other" } }],
    });
    const result = await forwardsOf(h.deps, NONE);
    const quiet = delivered();
    await forwardEvent(h.deps, forwarding(h, result.forwards), quiet.delivered, noticeOf(h));
    expect(h.io.err).toEqual([]);
    const { delivered: delivery, said } = delivered();
    const fwd = forwarding(h, result.forwards, { verbose: true });
    await forwardEvent(h.deps, fwd, delivery, noticeOf(h));
    expect(h.requests).toEqual([]);
    expect(said.acked).toBe(1);
    expect(lines(h)[0]).toMatchObject({
      type: "forward",
      words: "no forward takes e1 shop:pull_request.opened",
    });
    expect(fwd.tally).toMatchObject({ seen: 1, skipped: 1 });
  });

  it("says nothing per event with --quiet, and where it went (no query) and the header names with --verbose", async () => {
    const quiet = await setup({ quiet: true });
    quiet.h.routes.push(on("POST", "/hooks", () => json({ ok: true })));
    const silent = delivered();
    await forwardEvent(quiet.h.deps, quiet.forwarding, silent.delivered, noticeOf(quiet.h));
    expect(quiet.h.io.err).toEqual([]);
    expect(silent.said.acked).toBe(1);

    const h = await harness();
    const result = await forwardsOf(h.deps, { ...NONE, inline: `${TARGET}?token=s3cret` });
    h.routes.push(on("POST", "/hooks", () => new Response("", { status: 500 })));
    await forwardEvent(
      h.deps,
      forwarding(h, result.forwards, { verbose: true }),
      delivered().delivered,
      noticeOf(h),
    );
    const attempt = lines(h).find((line) => String(line["words"]).startsWith("  "));
    expect(attempt).toMatchObject({ url: TARGET, headers: expect.arrayContaining(["webhook-id"]) });
    expect(h.io.err.join("\n")).not.toContain("s3cret");
    expect(h.io.err.join("\n")).not.toContain(SECRET);
  });

  it("retries on the schedule's first waits without receipts, then gives the event up as dead", async () => {
    expect(NO_ACK_WAITS_SECONDS).toEqual([5, 300, 1800]);
    const { h, forwarding: fwd } = await setup({ noAck: true, verbose: true });
    let calls = 0;
    h.routes.push(
      on("POST", "/hooks", () => {
        calls += 1;
        return calls < 3 ? new Response("not yet", { status: 503 }) : json({ ok: true });
      }),
    );
    const { delivered: delivery, said } = delivered();
    await forwardEvent(h.deps, fwd, delivery, noticeOf(h));
    expect(calls).toBe(3);
    expect(said.acked).toBe(1);
    expect(h.clock.now).toBeGreaterThan(1_000_000 + 5000);
    expect(lines(h).some((line) => String(line["words"]).startsWith("  retrying default in"))).toBe(
      true,
    );

    const dead = await setup({ noAck: true, quiet: true });
    dead.h.routes.push(on("POST", "/hooks", () => new Response("never", { status: 503 })));
    const gone = delivered();
    await forwardEvent(dead.h.deps, dead.forwarding, gone.delivered, noticeOf(dead.h));
    expect(dead.h.requests).toHaveLength(4);
    expect(gone.said.nacked).toHaveLength(1);
    // The dead line is said even with --quiet: an event was lost.
    expect(lines(dead.h).map((line) => line["type"])).toEqual(["dead"]);
    expect(dead.forwarding.tally.dead).toBe(1);
  });

  it("stops retrying when the delivery is taken back, or the person stops the listener", async () => {
    const { h, forwarding: fwd } = await setup({ noAck: true });
    const controller = new AbortController();
    h.routes.push(
      on("POST", "/hooks", () => {
        controller.abort();
        return new Response("no", { status: 503 });
      }),
    );
    const taken = delivered(controller.signal);
    await forwardEvent(h.deps, fwd, taken.delivered, noticeOf(h));
    expect(h.requests).toHaveLength(1);
    expect(taken.said.nacked).toHaveLength(1);

    const stopped = await setup({ noAck: true });
    stopped.h.routes.push(
      on("POST", "/hooks", () => {
        stopped.h.abort.abort();
        return new Response("no", { status: 503 });
      }),
    );
    await forwardEvent(stopped.h.deps, stopped.forwarding, delivered().delivered, () => undefined);
    expect(stopped.h.requests).toHaveLength(1);
  });

  it("ends with a summary line: forwarded, failed, taken by none, dead, and what is off", async () => {
    const { h, forwarding: fwd } = await setup();
    forwardSummary(fwd, noticeOf(h));
    fwd.tally.seen = 3;
    fwd.tally.forwarded = 1;
    fwd.tally.failed = 1;
    fwd.tally.skipped = 1;
    fwd.disabled.add("default");
    forwardSummary(fwd, noticeOf(h));
    expect(lines(h)).toEqual([
      {
        type: "summary",
        words: "forwarded 0 of 0 events: 0 failed, 0 taken by no forward, 0 dead",
        seen: 0,
        forwarded: 0,
        failed: 0,
        skipped: 0,
        dead: 0,
        disabled: [],
      },
      expect.objectContaining({
        words: "forwarded 1 of 3 events: 1 failed, 1 taken by no forward, 0 dead; off: default",
        disabled: ["default"],
      }),
    ]);
  });
});

/** The port a listening server is on. */
function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the server is not listening on a port");
  }
  return address.port;
}

describe("a forward to a real server", () => {
  /** An HTTP server on a free loopback port that keeps what it got and answers `status`. */
  async function receiver(status: number): Promise<{
    readonly url: string;
    readonly got: { method: string; url: string; headers: Headers; body: string }[];
    close(): Promise<void>;
  }> {
    const got: { method: string; url: string; headers: Headers; body: string }[] = [];
    const server = createServer((request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
          headers.set(name, String(value));
        }
        got.push({
          method: request.method ?? "",
          url: `http://127.0.0.1:${String(portOf(server))}${request.url ?? ""}`,
          headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(status, { location: "http://127.0.0.1:1/elsewhere" }).end("answer");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${String(portOf(server))}/hooks/briefkasten`,
      got,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  it("sends the push endpoint's delivery, which the receiver verifies with verifyWebhook", async () => {
    const server = await receiver(204);
    try {
      const h = await harness();
      const real = {
        ...h.deps,
        fetch: (request: Request) => fetch(request),
        now: () => Date.now(),
      };
      const result = await forwardsOf(real, { ...NONE, inline: server.url, secret: SECRET });
      const { delivered: delivery, said } = delivered();
      await forwardEvent(real, forwarding(h, result.forwards), delivery, noticeOf(h));
      expect(said.acked).toBe(1);
      const [request] = server.got;
      expect(request).toBeDefined();
      if (request === undefined) {
        return;
      }
      expect(
        await forwardDeliveryProblems(verifyWebhook, request, {
          url: server.url,
          forward: "default",
          event: EVENT,
          type: webhookType(EVENT.source, EVENT.event),
          now: Date.now(),
          secrets: [SECRET],
        }),
      ).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("does not follow a real redirect", async () => {
    const server = await receiver(302);
    try {
      const h = await harness();
      const real = { ...h.deps, fetch: (request: Request) => fetch(request) };
      const result = await forwardsOf(real, { ...NONE, inline: server.url, secret: SECRET });
      const { delivered: delivery, said } = delivered();
      await forwardEvent(real, forwarding(h, result.forwards), delivery, noticeOf(h));
      expect(said.nacked).toEqual([
        { error: "forward default: HTTP 302, a redirect: redirects are not followed" },
      ]);
      expect(server.got).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});
