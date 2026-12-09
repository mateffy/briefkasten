import { describe, expect, it } from "vitest";
import { SpecInstance } from "./engine";
import { GenericSpec, type GenericSpecInput } from "./schema";
import { signerOf } from "./signer";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const WHSEC = `whsec_${btoa("k".repeat(32))}`;

/** Signs a payload with a spec's signer and runs it through the same spec's verifier. */
async function roundTrip(
  spec: GenericSpecInput,
  payload: Readonly<Record<string, unknown>>,
  secret = "round-trip-secret",
  headers: Readonly<Record<string, string>> = {},
  inputs: Readonly<Record<string, string>> = {},
): Promise<{
  readonly status: number;
  readonly events: unknown;
  readonly sent: Readonly<Record<string, string>>;
}> {
  const signed = await signerOf(spec, inputs)(payload, { secret, now: NOW, id: "dlv_1" }, headers);
  const instance = new SpecInstance({
    name: "Acme",
    spec: GenericSpec.parse(spec),
    secrets: [secret],
    inputs,
    now: () => NOW,
  });
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/x", {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    }),
    { rest: "" },
  );
  return { status: result.response.status, events: result.events, sent: signed.headers };
}

/** A Slack-like spec: an HMAC over the timestamp and the body, accepting `accepts`. */
const slack = (accepts: GenericSpecInput["accepts"]): GenericSpecInput => ({
  verify: {
    scheme: "hmac",
    signature: {
      from: { header: "x-slack-signature" },
      format: { kind: "plain", prefix: "v0=" },
    },
    signed: "v0:{header:x-slack-request-timestamp}:{body}",
    timestamp: { from: { header: "x-slack-request-timestamp" } },
  },
  accepts,
});

describe("signing what the verifier verifies", () => {
  it("puts a token where the spec reads it", async () => {
    const result = await roundTrip({}, { a: 1 });
    expect(result.status).toBe(202);
    expect(result.sent).toMatchObject({
      authorization: "Bearer round-trip-secret",
      "content-type": "application/json",
    });
  });

  it("writes Basic auth with the username", async () => {
    const spec: GenericSpecInput = { verify: { scheme: "basic", username: "{input:user}" } };
    expect((await roundTrip(spec, {}, "pw-1", {}, { user: "acme" })).status).toBe(202);
    expect((await roundTrip(spec, {}, "pw-1")).status).toBe(401);
  });

  it("signs the body with a prefix, keeping the headers given", async () => {
    const spec: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: {
          from: { header: "x-hub-signature-256" },
          format: { kind: "plain", prefix: "sha256=" },
        },
      },
      event: { template: "{header:x-github-event}" },
      dedupe: { id: "{header:x-github-delivery}" },
    };
    const result = await roundTrip(spec, { action: "opened" }, "s", {
      "x-github-event": "pull_request",
      "content-type": "application/vnd+json",
    });
    expect(result.status).toBe(202);
    expect(result.sent).toMatchObject({
      "x-github-delivery": "dlv_1",
      "content-type": "application/vnd+json",
    });
    expect(result.events).toMatchObject([{ event: "pull_request", dedupe: { id: "dlv_1" } }]);
  });

  it("signs a timestamped payload in a pairs header (Stripe)", async () => {
    const spec: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: {
          from: { header: "stripe-signature" },
          format: { kind: "pairs", signatureKey: "v1" },
        },
        signed: "{pair:t}.{body}",
        timestamp: { from: { template: "{pair:t}" } },
      },
    };
    const result = await roundTrip(spec, { type: "invoice.paid" });
    expect(result.status).toBe(202);
    expect(result.sent["stripe-signature"]).toMatch(/^t=1796558400,v1=[0-9a-f]{64}$/);
  });

  it("signs Standard Webhooks: an id, a timestamp and a v1 signature, under the spec's headers", async () => {
    const spec: GenericSpecInput = { verify: { scheme: "standard-webhooks" } };
    const result = await roundTrip(spec, { type: "user.created" }, WHSEC);
    expect(result.status).toBe(202);
    expect(result.sent).toMatchObject({ "webhook-id": "dlv_1", "webhook-timestamp": "1796558400" });
    expect(result.sent["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/]{43}=$/);
    const svix = await signerOf({ verify: { scheme: "standard-webhooks", headers: "svix" } })(
      {},
      { secret: WHSEC, now: NOW, id: "x" },
      { "svix-id": "msg_given" },
    );
    expect(svix.headers).toMatchObject({ "svix-id": "msg_given", "svix-timestamp": "1796558400" });
    const unkeyed = await signerOf(spec)({}, { secret: "not-a-whsec", now: NOW, id: "x" });
    expect(unkeyed.headers["webhook-signature"]).toBe("");
  });

  it("signs nothing with a secret that is no key in an HMAC's format", async () => {
    const spec: GenericSpecInput = {
      verify: { scheme: "hmac", key: "hex", signature: { from: { header: "x-sig" } } },
    };
    const signed = await signerOf(spec)({}, { secret: "not-hex", now: NOW, id: "x" });
    expect(signed.headers["x-sig"]).toBe("");
  });

  it("writes a timestamp into the payload when the spec reads it there", async () => {
    for (const from of [{ json: "$.timestamp" }, { template: "{json:timestamp}" }]) {
      const spec: GenericSpecInput = {
        verify: {
          scheme: "hmac",
          signature: { from: { header: "x-sig" } },
          timestamp: { from, unit: "iso" },
        },
      };
      const result = await roundTrip(spec, { event: "issue.opened" });
      expect(result.status).toBe(202);
      expect(result.events).toMatchObject([{ body: { timestamp: "2026-12-06T12:00:00.000Z" } }]);
    }
    const optional: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: { from: { template: "[{header:x-sig}]" } },
        signed: "[{header:x-extra}.]{body}",
        timestamp: { from: { template: "[{header:x-ts}]" } },
      },
      dedupe: { id: "[{header:x-id}]" },
    };
    expect((await roundTrip(optional, {})).sent).toMatchObject({
      "x-id": "dlv_1",
      "x-sig": expect.any(String),
    });
    const lacking: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: { from: { header: "x-sig" } },
        signed: "{json:nope}{body}",
      },
    };
    expect((await roundTrip(lacking, {})).status).toBe(401);
    const ms: GenericSpecInput = {
      verify: {
        scheme: "hmac",
        signature: { from: { header: "x-sig" } },
        timestamp: { from: { template: "{header:x-ts}" }, unit: "ms" },
      },
    };
    expect((await roundTrip(ms, {})).sent["x-ts"]).toBe(String(NOW));
  });

  it("writes a form, and a form's JSON field", async () => {
    const command = await roundTrip(slack({ contentTypes: ["form"] }), {
      command: "/deploy",
      team_id: "T1",
    });
    expect(command.status).toBe(202);
    expect(command.sent["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(command.events).toMatchObject([{ body: { command: "/deploy", team_id: "T1" } }]);
    const interactive = await roundTrip(
      slack({ contentTypes: ["json", "form"], formJsonField: "payload" }),
      { type: "block_actions" },
    );
    expect(interactive.events).toMatchObject([{ body: { type: "block_actions" } }]);
  });
});

describe("what cannot be signed", () => {
  it("is a provider's private-key scheme, or a spec that does not read from headers", async () => {
    expect(() =>
      signerOf({
        verify: {
          scheme: "ed25519",
          publicKey: "{input:k}",
          signature: { from: { header: "x" } },
          signed: "{body}",
        },
      }),
    ).toThrow("only the provider can sign");
    const context = { secret: "s", now: NOW, id: "i" };
    const second = await signerOf({
      verify: {
        scheme: "token",
        in: [{ from: { query: "token" } }, { from: { header: "x-token" } }],
      },
    })({}, context);
    expect(second.headers["x-token"]).toBe("s");
    await expect(
      signerOf({ verify: { scheme: "token", in: [{ from: { query: "token" } }] } })({}, context),
    ).rejects.toThrow("the token is not read from a header");
    await expect(
      signerOf({ verify: { scheme: "hmac", signature: { from: { json: "signature" } } } })(
        {},
        context,
      ),
    ).rejects.toThrow("the signature is not read from a header");
    await expect(
      signerOf({
        verify: {
          scheme: "hmac",
          signature: { from: { header: "x" } },
          timestamp: { from: { template: "fixed" } },
        },
      })({}, context),
    ).rejects.toThrow("the timestamp is not read");
    await expect(
      signerOf({
        verify: {
          scheme: "hmac",
          signature: { from: { header: "x" } },
          timestamp: { from: { query: "ts" } },
        },
      })({}, context),
    ).rejects.toThrow("the timestamp is not read");
  });
});
