import { describe, expect, it } from "vitest";
import type { BriefkastenEvent } from "./events";
import {
  forwardBodyOf,
  forwardRequestOf,
  forwardTargetRefusal,
  forwardsThatMatch,
  parseForwards,
  resolvedTargetRefusal,
  targetHostName,
  type Forward,
} from "./forward";
import { newWebhookSecret, verifyWebhook } from "./standard-webhooks";
import { webhookPayload } from "./endpoint";

const MS = 1000;
const NOW = 1_767_000_000_000;

/** The bytes a secret is made of, so every test's secret is the same one. */
function bytes(start: number): (size: number) => Uint8Array {
  return (size) => Uint8Array.from({ length: size }, (_, index) => (index + start) % 256);
}

const SECRET = newWebhookSecret(bytes(1));
const OTHER = newWebhookSecret(bytes(2));

const TARGET = "http://127.0.0.1:3000/hooks";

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

function only(value: unknown): Forward {
  const [forward] = parseForwards(value, { allowPrivate: true });
  if (forward === undefined) {
    throw new Error("no forward");
  }
  return forward;
}

function file(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { forwards: [{ name: "shop", to: TARGET, secret: SECRET, ...overrides }] };
}

describe("the forwards file", () => {
  it("reads a standard-webhooks forward with the defaults", () => {
    expect(only(file())).toEqual({
      name: "shop",
      to: TARGET,
      match: {},
      as: "standard-webhooks",
      secrets: [SECRET],
      timeoutSeconds: 30,
      headers: {},
    });
  });

  it("reads a raw forward with a match, headers, a timeout and a rotated secret list", () => {
    const raw = only({
      forwards: [
        {
          name: "raw",
          to: "https://example.com/hooks",
          as: "raw",
          match: { source: "shop", event: "pull_request.*" },
          headers: { "x-tenant": "acme" },
          timeoutSeconds: 5,
        },
      ],
    });
    expect(raw).toMatchObject({
      as: "raw",
      secrets: [],
      headers: { "x-tenant": "acme" },
      timeoutSeconds: 5,
      match: { source: "shop", event: "pull_request.*" },
    });
    const rotating = only({
      forwards: [{ name: "b", to: TARGET, secret: [OTHER, SECRET] }],
    });
    expect(rotating.secrets).toEqual([OTHER, SECRET]);
  });

  it("refuses what is not a forwards file", () => {
    expect(() => parseForwards({})).toThrow("forwards: Invalid input");
    expect(() => parseForwards({ forwards: [] })).toThrow("forwards: Too small");
    expect(() => parseForwards({ forwards: [1] })).toThrow("forwards.0: Invalid input");
    expect(() => parseForwards({ ...file(), extra: true })).toThrow("Unrecognized key");
    expect(() =>
      parseForwards({
        forwards: Array.from({ length: 101 }, (_, index) => ({
          name: `f${String(index)}`,
          to: TARGET,
          secret: SECRET,
        })),
      }),
    ).toThrow("Too big");
  });

  it("refuses two forwards with one name", () => {
    expect(() =>
      parseForwards({
        forwards: [
          { name: "shop", to: TARGET, secret: SECRET },
          { name: "shop", to: TARGET, secret: SECRET },
        ],
      }),
    ).toThrow('two forwards are named "shop"');
  });

  it("refuses a secret on a raw forward, and none on a signed one", () => {
    expect(() => parseForwards(file({ as: "raw" }))).toThrow("is raw: a raw forward is not signed");
    expect(() => parseForwards(file({ secret: undefined }))).toThrow("needs a secret");
    expect(() => parseForwards(file({ secret: "nope" }))).toThrow("not a whsec_ secret");
    expect(() => parseForwards(file({ secret: ["whsec_", ""] }))).toThrow("forwards.0.secret");
  });

  it("refuses a target that is not a plain http(s) URL on the loopback", () => {
    expect(() => parseForwards(file({ to: "nope" }))).toThrow('the forward "shop": not a URL');
    expect(() => parseForwards(file({ to: "file:///etc/passwd" }))).toThrow("an http or https URL");
    expect(() => parseForwards(file({ to: "http://user:pass@127.0.0.1/x" }))).toThrow(
      "no user:pass@",
    );
    expect(() => parseForwards(file({ to: "http://10.0.0.5/hooks" }))).toThrow(
      "10.0.0.5 is a private or link-local address",
    );
    expect(() => parseForwards(file({ to: "http://metadata.google.internal/x" }))).toThrow(
      "is a private or link-local address",
    );
    expect(only(file({ to: "http://10.0.0.5/hooks" })).to).toBe("http://10.0.0.5/hooks");
  });

  it("says why a target is refused, one reason at a time", () => {
    expect(forwardTargetRefusal("nope", false)).toBe("not a URL");
    expect(forwardTargetRefusal("ftp://127.0.0.1/x", false)).toBe(
      "a forward's target is an http or https URL",
    );
    expect(forwardTargetRefusal("http://a:b@127.0.0.1/x", false)).toBe(
      "a target is a URL with no user:pass@",
    );
    expect(forwardTargetRefusal("http://192.168.0.2/x", false)).toContain("private or link-local");
    expect(forwardTargetRefusal("http://192.168.0.2/x", true)).toBeUndefined();
    expect(forwardTargetRefusal("http://127.0.0.1/x", false)).toBeUndefined();
    expect(forwardTargetRefusal("https://example.com/x", false)).toBeUndefined();
  });

  it("checks the addresses a target's name resolves to by the same rule", () => {
    expect(resolvedTargetRefusal("app.example", ["127.0.0.1", "::1"], false)).toBeUndefined();
    expect(resolvedTargetRefusal("app.example", ["93.184.216.34"], false)).toBeUndefined();
    expect(resolvedTargetRefusal("app.example", ["127.0.0.1", "100.64.1.2"], false)).toBe(
      "app.example resolves to 100.64.1.2, a private or link-local address: a target is loopback by default (--allow-private allows a private one)",
    );
    expect(resolvedTargetRefusal("app.example", ["169.254.169.254"], true)).toBeUndefined();
    expect(resolvedTargetRefusal("app.example", [], true)).toBe("app.example does not resolve");
  });

  it("names the host a target must resolve, and none for an address", () => {
    expect(targetHostName("http://localhost:3000/x")).toBe("localhost");
    expect(targetHostName("https://app.example/x")).toBe("app.example");
    expect(targetHostName("http://127.0.0.1:3000/x")).toBeUndefined();
    expect(targetHostName("http://[::1]:3000/x")).toBeUndefined();
  });

  it("refuses a header it may not set, a bad name, and a line break", () => {
    expect(() => parseForwards(file({ headers: { "content-type": "text/plain" } }))).toThrow(
      'may not set the header "content-type"',
    );
    expect(() => parseForwards(file({ headers: { "webhook-id": "x" } }))).toThrow(
      "may not set the header",
    );
    expect(() => parseForwards(file({ headers: { "x briefkasten": "x" } }))).toThrow("header name");
    expect(() => parseForwards(file({ headers: { "x-a": "a\nb" } }))).toThrow("line break");
  });

  it("refuses a name and a timeout outside their bounds, and a field it does not know", () => {
    expect(() => parseForwards(file({ name: "no spaces" }))).toThrow("a forward's name is 1-64");
    expect(() => parseForwards(file({ timeoutSeconds: 0 }))).toThrow("forwards.0.timeoutSeconds");
    expect(() => parseForwards(file({ timeoutSeconds: 3601 }))).toThrow(
      "forwards.0.timeoutSeconds",
    );
    expect(() => parseForwards(file({ concurrency: 2 }))).toThrow("forwards.0");
    expect(() => parseForwards(file({ as: "signed" }))).toThrow("forwards.0.as");
  });
});

describe("which forwards take an event", () => {
  const forwards = parseForwards(
    {
      forwards: [
        { name: "all", to: TARGET, secret: SECRET },
        { name: "source", to: TARGET, secret: SECRET, match: { source: "shop" } },
        { name: "other", to: TARGET, secret: SECRET, match: { source: "issues-*" } },
        { name: "event", to: TARGET, secret: SECRET, match: { event: "pull_request.*" } },
        { name: "target", to: TARGET, secret: SECRET, match: { target: "octo/**" } },
      ],
    },
    { allowPrivate: true },
  );

  it("takes the forwards whose globs match, and no others", () => {
    expect(forwardsThatMatch(forwards, EVENT).map((forward) => forward.name)).toEqual([
      "all",
      "source",
      "event",
      "target",
    ]);
    expect(
      forwardsThatMatch(forwards, { ...EVENT, source: "issues", event: "closed", target: "z" }).map(
        (forward) => forward.name,
      ),
    ).toEqual(["all"]);
  });
});

describe("what a forward sends", () => {
  it("sends a push endpoint's delivery, signed and verifiable", async () => {
    const forward = only(file({ headers: { "x-tenant": "acme" } }));
    const request = await forwardRequestOf(forward, EVENT, {
      now: NOW,
      userAgent: "briefkasten/9.9.9",
    });
    expect(request.url).toBe(TARGET);
    expect(request.body).toBe(JSON.stringify(webhookPayload(EVENT)));
    expect(request.headers).toMatchObject({
      "content-type": "application/json",
      "user-agent": "briefkasten/9.9.9",
      "x-briefkasten-source": "shop",
      "x-briefkasten-event": "pull_request.opened",
      "x-briefkasten-project": "acme-shop",
      "x-briefkasten-target": "octo/repo:pull:12",
      "x-briefkasten-forward": "shop",
      "x-tenant": "acme",
    });
    expect(request.headers["webhook-id"]).toBe("e1");
    expect(request.headers["webhook-timestamp"]).toBe(String(NOW / MS));
    const verified = await verifyWebhook(request.headers, request.body, {
      secrets: [SECRET],
      now: NOW,
    });
    expect(verified).toMatchObject({ ok: true });
  });

  it("signs with every secret, so a rotation has no gap", async () => {
    const forward = only(file({ secret: [OTHER, SECRET] }));
    const request = await forwardRequestOf(forward, EVENT, {
      now: NOW,
      userAgent: "briefkasten/9.9.9",
    });
    const signatures = (request.headers["webhook-signature"] ?? "").split(" ");
    expect(signatures).toHaveLength(2);
    expect(
      await verifyWebhook(request.headers, request.body, { secrets: [SECRET], now: NOW }),
    ).toMatchObject({ ok: true });
    expect(
      await verifyWebhook(request.headers, request.body, { secrets: [OTHER], now: NOW }),
    ).toMatchObject({ ok: true });
  });

  it("sends the event itself, unsigned, when it is raw", async () => {
    const forward = only(file({ as: "raw", secret: undefined, headers: { "x-tenant": "acme" } }));
    const request = await forwardRequestOf(forward, EVENT, {
      now: NOW,
      userAgent: "briefkasten/9.9.9",
    });
    expect(request.body).toBe(JSON.stringify(EVENT));
    expect(request.headers["webhook-signature"]).toBeUndefined();
    expect(request.headers["webhook-id"]).toBeUndefined();
    expect(request.headers["x-briefkasten-forward"]).toBe("shop");
    expect(forwardBodyOf(forward, EVENT)).toBe(JSON.stringify(EVENT));
  });

  it("shows what the body is, without signing it", () => {
    expect(forwardBodyOf(only(file()), EVENT)).toBe(JSON.stringify(webhookPayload(EVENT)));
  });
});
