import { z } from "zod";

/**
 * The declarative webhook spec: how a delivery is verified, and how it becomes events. Every
 * built-in adapter is this spec with its own values (a preset), and a custom source is the spec
 * itself, edited by a person. It is data: a JSON Schema for a form comes from `z.toJSONSchema`.
 *
 * Its defaults are the generic adapter's: a bearer token (or `x-briefkasten-secret`), the event
 * from `x-briefkasten-event` (else `hook`), the target from `x-briefkasten-target`, `?target=` or
 * the path after the hook (else `hook`), and `202 {"accepted":true}`.
 */

/** A template (`./template.ts`): text with placeholders, at most 512 characters. */
export const Template = z.string().min(1).max(512);

/** Where one value comes from. A template covers every case; the others are shorthands. */
export const ValueSource = z.union([
  z.strictObject({ header: z.string().min(1) }),
  z.strictObject({ query: z.string().min(1) }),
  z.strictObject({ json: z.string().min(1) }),
  z.strictObject({ form: z.string().min(1) }),
  z.strictObject({ template: Template }),
]);
export type ValueSource = z.infer<typeof ValueSource>;

export const Algorithm = z.enum(["sha1", "sha256", "sha512"]);
export type Algorithm = z.infer<typeof Algorithm>;

export const Encoding = z.enum(["hex", "base64", "base64url"]);
export type Encoding = z.infer<typeof Encoding>;

/**
 * How the secret becomes the key's bytes: its UTF-8, its base64 or hex, or `whsec` (Standard
 * Webhooks: an optional `whsec_` prefix, then base64 of at least 24 bytes).
 */
export const KeyFormat = z.enum(["utf8", "base64", "hex", "whsec"]);
export type KeyFormat = z.infer<typeof KeyFormat>;

const DAY_SECONDS = 86_400;
const DEFAULT_TOLERANCE_SECONDS = 300;

/** When a delivery was made, and how far from now it may be. */
export const Timestamp = z.strictObject({
  /** A header, a key of the signature header (`{ template: "{pair:t}" }`) or a JSON path. */
  from: ValueSource,
  unit: z.enum(["s", "ms", "iso"]).default("s"),
  toleranceSeconds: z.number().int().min(1).max(DAY_SECONDS).default(DEFAULT_TOLERANCE_SECONDS),
  /** Whether a delivery without one that reads is refused (true), or taken as made now. */
  required: z.boolean().default(true),
});

/** Where the signature is and how it is written. */
export const SignatureSource = z.strictObject({
  from: ValueSource,
  format: z
    .discriminatedUnion("kind", [
      /** One signature after a prefix: `sha256=abc`, `HMAC abc`, `v0=abc`. */
      z.strictObject({ kind: z.literal("plain"), prefix: z.string().default("") }),
      /** Key-value pairs, a signature under one key: `t=1,v1=a,v1=b`. */
      z.strictObject({
        kind: z.literal("pairs"),
        separator: z.string().min(1).default(","),
        assign: z.string().min(1).default("="),
        signatureKey: z.string().min(1),
      }),
    ])
    .default({ kind: "plain", prefix: "" }),
});

/** One place a shared token may be, after a prefix it must start with. */
const TokenSource = z.strictObject({ from: ValueSource, prefix: z.string().default("") });

const DEFAULT_LEEWAY_SECONDS = 60;
const MAX_LEEWAY_SECONDS = 300;

export const Verify = z.discriminatedUnion("scheme", [
  /** A shared token: the first place it is, with its prefix, must equal a secret. */
  z.strictObject({
    scheme: z.literal("token"),
    in: z.array(TokenSource).min(1),
  }),
  /** `Authorization: Basic …`: the username, and a secret as the password. */
  z.strictObject({ scheme: z.literal("basic"), username: Template }),
  /** An HMAC of the body, or of a signed-payload template, with a secret. */
  z.strictObject({
    scheme: z.literal("hmac"),
    algorithm: Algorithm.default("sha256"),
    encoding: Encoding.default("hex"),
    key: KeyFormat.default("utf8"),
    signature: SignatureSource,
    signed: Template.default("{body}"),
    timestamp: Timestamp.optional(),
  }),
  /**
   * Standard Webhooks (https://www.standardwebhooks.com), whoever sends it: `v1` signatures
   * verified with the source's `whsec_` secrets, `v2a` (and the older `v1a`) with the provider's
   * `whpk_` public keys and the endpoint id it gave; the timestamp within `toleranceSeconds`.
   * `headers` names them: `webhook-*` (the spec's), `svix-*` (Svix's own), or either. Its id is
   * the delivery id (`dedupe`, unless the spec names another), so a replay is not published; a
   * `webhook-challenge` (the spec's endpoint verification) is answered, never published.
   */
  z.strictObject({
    scheme: z.literal("standard-webhooks"),
    headers: z.enum(["webhook", "svix", "either"]).default("webhook"),
    /** The provider's `whpk_` public keys, space-separated: a template (`{input:publicKey}`). */
    publicKeys: Template.optional(),
    /** The endpoint id the provider shared with its public key, for `v2a`. */
    endpointId: Template.optional(),
    toleranceSeconds: z.number().int().min(1).max(DAY_SECONDS).default(DEFAULT_TOLERANCE_SECONDS),
  }),
  /** An Ed25519 signature, made with the provider's private key. */
  z.strictObject({
    scheme: z.literal("ed25519"),
    publicKey: Template,
    publicKeyFormat: z.enum(["hex", "base64", "pem"]).default("hex"),
    signature: SignatureSource,
    encoding: Encoding.default("hex"),
    signed: Template,
    timestamp: Timestamp.optional(),
  }),
  /** An ECDSA signature, made with the provider's private key. */
  z.strictObject({
    scheme: z.literal("ecdsa"),
    curve: z.enum(["P-256", "P-384"]).default("P-256"),
    hash: Algorithm.default("sha256"),
    publicKey: Template,
    publicKeyFormat: z.enum(["base64-spki", "pem"]).default("base64-spki"),
    signature: SignatureSource,
    signatureFormat: z.enum(["der", "raw"]).default("der"),
    encoding: Encoding.default("base64"),
    signed: Template,
    timestamp: Timestamp.optional(),
  }),
  /** A signed JWT: from a JWKS (RS256, ES256, EdDSA), or HS256 with a secret. */
  z.strictObject({
    scheme: z.literal("jwt"),
    from: ValueSource.default({ header: "authorization" }),
    prefix: z.string().default("Bearer "),
    key: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("jwks"),
        url: z.url(),
        /** The URL is an OpenID configuration that names the JWKS (`jwks_uri`). */
        openidConfiguration: z.boolean().default(false),
      }),
      z.strictObject({ kind: z.literal("secret") }),
    ]),
    algorithms: z.array(z.enum(["RS256", "ES256", "EdDSA", "HS256"])).min(1),
    issuer: z.array(z.string().min(1)).min(1),
    audience: z.array(Template).min(1),
    /** Claims that must equal a template: `{ serviceUrl: "{json:serviceUrl}" }`. */
    claims: z.record(z.string(), Template).default({}),
    /** A claim that holds the body's hash (Netlify's `sha256`). */
    bodyHash: z
      .strictObject({ claim: z.string().min(1), algorithm: Algorithm, encoding: Encoding })
      .optional(),
    /** A detached JWS: the header holds `header..signature`, the body is the payload. */
    detached: z.boolean().default(false),
    leewaySeconds: z.number().int().min(0).max(MAX_LEEWAY_SECONDS).default(DEFAULT_LEEWAY_SECONDS),
  }),
]);
export type Verify = z.output<typeof Verify>;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;

/** A JSON value whose strings are templates: an answer's body. */
export const JsonTemplate: z.ZodType = z.json();

/** A request that is a handshake, answered by the gateway and never an event. */
export const Challenge = z.strictObject({
  /** How it is recognised: every condition given must hold. */
  when: z.strictObject({
    method: z.enum(["GET", "POST", "HEAD"]).optional(),
    header: z.strictObject({ name: z.string().min(1), equals: z.string().optional() }).optional(),
    query: z.strictObject({ name: z.string().min(1), equals: z.string().optional() }).optional(),
    json: z.strictObject({ path: z.string().min(1), equals: z.string().optional() }).optional(),
  }),
  /** Whether it must pass `verify` first (Slack, Discord: yes; Meta, Dropbox: no). */
  verified: z.boolean(),
  /** An equality an unsigned challenge must pass, e.g. Meta's verify token. */
  check: z.strictObject({ value: Template, equals: Template }).optional(),
  respond: z.strictObject({
    status: z.number().int().default(HTTP_OK),
    contentType: z.string().default("application/json"),
    headers: z.record(z.string(), Template).default({}),
    /** JSON (its strings templates), or for another content type a template. */
    body: JsonTemplate.optional(),
  }),
});
export type Challenge = z.output<typeof Challenge>;

/** How long a delivery id is remembered, by default: a day. */
export const DEFAULT_DEDUPE_SECONDS = 86_400;

export const GenericSpec = z.strictObject({
  /** How a delivery is authenticated. Default: a bearer token, or `x-briefkasten-secret`. */
  verify: Verify.default({
    scheme: "token",
    in: [
      { from: { header: "authorization" }, prefix: "Bearer " },
      { from: { header: "x-briefkasten-secret" }, prefix: "" },
    ],
  }),
  accepts: z
    .strictObject({
      /** How the body is read: JSON, a form, or any text (`{ text }`) when nothing else fits. */
      contentTypes: z
        .array(z.enum(["json", "form", "text"]))
        .min(1)
        .default(["json"]),
      /** A form field that holds JSON (Slack interactivity: `payload`). */
      formJsonField: z.string().min(1).optional(),
      methods: z
        .array(z.enum(["POST", "PUT", "GET"]))
        .min(1)
        .default(["POST"]),
    })
    .default({ contentTypes: ["json"], methods: ["POST"] }),
  /** Values that must be present, else the delivery is refused (400) with `error`. */
  require: z.array(z.strictObject({ value: Template, error: z.string().min(1) })).default([]),
  /** A batched body: each item at this JSON path (`$` for the body itself) is one event. */
  split: z.strictObject({ json: z.string().min(1) }).optional(),
  event: z
    .strictObject({
      template: Template.default("{header:x-briefkasten-event}"),
      default: z.string().min(1).default("hook"),
      /** Renames, by exact name or glob (`issue.*` → `error`), after everything else. */
      rename: z.record(z.string(), z.string().min(1)).default({}),
    })
    .default({ template: "{header:x-briefkasten-event}", default: "hook", rename: {} }),
  target: z
    .strictObject({
      template: Template.default("{header:x-briefkasten-target|query:target|rest}"),
      /** Per-event templates, by the provider's event name or a glob, before `template`. */
      byEvent: z.record(z.string(), Template).default({}),
      default: z.string().min(1).default("hook"),
    })
    .default({
      template: "{header:x-briefkasten-target|query:target|rest}",
      byEvent: {},
      default: "hook",
    }),
  /** The provider's delivery id: a delivery seen within `ttlSeconds` is acknowledged, not published. */
  dedupe: z
    .strictObject({
      id: Template,
      ttlSeconds: z.number().int().min(1).default(DEFAULT_DEDUPE_SECONDS),
    })
    .optional(),
  challenges: z.array(Challenge).default([]),
  /** Events acknowledged but not published (`ping`), and the only ones published, by glob. */
  filter: z
    .strictObject({
      ignore: z.array(z.string().min(1)).default([]),
      only: z.array(z.string().min(1)).optional(),
    })
    .default({ ignore: [] }),
  /** The body as published: the delivery as read, or fields picked from it. */
  body: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("raw") }),
      z.strictObject({
        mode: z.literal("pick"),
        /**
         * A template, or one with a prefix to drop. A template that is one placeholder keeps the
         * value's JSON type; a field whose value is missing is left out.
         */
        fields: z.record(
          z.string(),
          z.union([
            Template,
            z.strictObject({ template: Template, dropPrefix: z.string().min(1) }),
          ]),
        ),
      }),
    ])
    .default({ mode: "raw" }),
  respond: z
    .strictObject({
      accepted: z
        .strictObject({
          status: z.number().int().default(HTTP_ACCEPTED),
          contentType: z.string().default("application/json"),
          body: JsonTemplate.default({ accepted: true }),
        })
        .default({
          status: HTTP_ACCEPTED,
          contentType: "application/json",
          body: { accepted: true },
        }),
      /** A delivery with nothing to publish (filtered): `{ ...fields, ignored: <why> }`. */
      ignored: z
        .strictObject({
          status: z.number().int().default(HTTP_ACCEPTED),
          fields: z.record(z.string(), z.json()).default({}),
        })
        .default({ status: HTTP_ACCEPTED, fields: {} }),
      /** The status of a delivery that fails verification (ClickUp suspends a hook on a 401). */
      rejectedStatus: z.number().int().default(HTTP_UNAUTHORIZED),
    })
    .default({
      accepted: {
        status: HTTP_ACCEPTED,
        contentType: "application/json",
        body: { accepted: true },
      },
      ignored: { status: HTTP_ACCEPTED, fields: {} },
      rejectedStatus: HTTP_UNAUTHORIZED,
    }),
});
export type GenericSpec = z.output<typeof GenericSpec>;
export type GenericSpecInput = z.input<typeof GenericSpec>;
