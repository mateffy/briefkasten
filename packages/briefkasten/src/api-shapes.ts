import { z } from "zod";
import { Limits, Mode, Name, TenantId, TenantStatus } from "./model";
import { USAGE_DIMENSIONS } from "./ports";

/** The shapes the management API's operations take and answer. */

export const Options = z.record(z.string(), z.unknown());
export const Deleted = z.object({ deleted: z.literal(true) });

export const ProjectView = z.object({ name: Name, sources: z.number().int().nonnegative() });

export const SourceView = z.object({
  project: Name,
  name: Name,
  adapter: z.string(),
  /** The options, with every value under a secret-looking key hidden. */
  options: Options,
  /** Where the provider posts: paste it into the provider's webhook settings. */
  hookUrl: z.string(),
});
export type SourceView = z.infer<typeof SourceView>;

export const SourceWithSecret = SourceView.extend({
  secret: z
    .string()
    .nullable()
    .describe(
      "The signing secret to paste into the provider, shown only now; null when the provider made it",
    ),
});

export const AdapterView = z.object({
  id: z.string(),
  name: z.string(),
  samples: z.array(z.object({ event: z.string(), title: z.string() })),
});
export type AdapterView = z.infer<typeof AdapterView>;

/**
 * What a management token may do on the hosted service: `read` the config and the events, `write`
 * (change them), `billing`. A self-hosted instance's management token does everything.
 */
export const ManagementScope = z.enum(["read", "write", "billing"]);
export type ManagementScope = z.infer<typeof ManagementScope>;

/**
 * A token, by its kind: a `management` token changes the config (the CLI, CI, an agent), a
 * `subscriber` token connects out and receives events. Only its hash is kept; `id` is what revokes
 * it (on a self-hosted instance its name). The hosted service also answers `prefix`, `lastUsedAt`
 * and `expiresAt`.
 */
export const ManagementTokenView = z.object({
  id: z.string(),
  kind: z.literal("management"),
  name: z.string(),
  scopes: z.array(z.string()),
  createdAt: z.string(),
  prefix: z.string().optional(),
  lastUsedAt: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});

export const SubscriberTokenView = z.object({
  id: z.string(),
  kind: z.literal("subscriber"),
  name: Name,
  /** The one project it receives, or `null` for every project of the tenant. */
  project: Name.nullable(),
  filters: z.array(z.string()),
  createdAt: z.string(),
  prefix: z.string().optional(),
  lastUsedAt: z.string().nullable().optional(),
});

export const TokenView = z.discriminatedUnion("kind", [ManagementTokenView, SubscriberTokenView]);
export type TokenView = z.infer<typeof TokenView>;

const Shown = { token: z.string().describe("The token; shown only now, kept only as its hash") };

export const TokenWithSecret = z.discriminatedUnion("kind", [
  ManagementTokenView.extend(Shown),
  SubscriberTokenView.extend({
    ...Shown,
    /** Where the subscriber connects out to. */
    streamUrl: z.string(),
  }),
]);

export const VerificationView = z.object({
  ok: z.boolean(),
  method: z.string(),
  reason: z.string().nullable(),
});

export const EventSummary = z.object({
  id: z.string(),
  project: z.string(),
  adapter: z.string(),
  source: z.string(),
  event: z.string(),
  target: z.string().nullable(),
  at: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  verification: VerificationView,
  held: z.boolean(),
  /** A sample injected by `sources.test`, not a provider's delivery. */
  test: z.boolean(),
  deliveries: z.object({
    delivered: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
  }),
  latencyMs: z.number().nonnegative().nullable(),
});
export type EventSummary = z.infer<typeof EventSummary>;

/**
 * One event of the stream (`GET /api/v1/stream`): its summary as it was when it was sent, and
 * what a listener acts on: the tenant, a target that is never empty, and the normalised body. It
 * is also a valid `BriefkastenEvent`, so an SDK listener reads it as one.
 */
export const StreamEvent = EventSummary.extend({
  tenant: z.string(),
  target: z.string().min(1),
  body: z.record(z.string(), z.unknown()),
});
export type StreamEvent = z.infer<typeof StreamEvent>;

export const DeliveryView = z.object({
  subscriber: z.string(),
  attempt: z.number().int().positive(),
  at: z.string(),
  status: z.enum(["delivered", "failed", "pending"]),
  latencyMs: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
  redelivery: z.boolean(),
});

export const EventDetail = EventSummary.extend({
  headers: z.record(z.string(), z.string()),
  body: z.unknown(),
  deliveryLog: z.array(DeliveryView),
});
export type EventDetail = z.infer<typeof EventDetail>;

export const EventsPage = z.object({
  events: z.array(EventSummary),
  /** Pass as `before` for the next (older) page; null at the end. */
  next: z.string().nullable(),
});
export type EventsPage = z.infer<typeof EventsPage>;

export const UsageRowView = z.object({
  bucket: z.string().optional(),
  project: z.string().optional(),
  source: z.string().optional(),
  event: z.string().optional(),
  events: z.number().int().nonnegative(),
  verificationFailures: z.number().int().nonnegative(),
  deliveries: z.number().int().nonnegative(),
  deliveryFailures: z.number().int().nonnegative(),
  rateLimited: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  latencyP50Ms: z.number().nonnegative().nullable(),
  latencyP95Ms: z.number().nonnegative().nullable(),
});

export const UsageQuery = z.object({
  from: z.string().optional().describe("ISO date or time; default: the month's start"),
  to: z.string().optional().describe("ISO date or time; default: now"),
  by: z
    .preprocess(
      (value) => (typeof value === "string" ? value.split(",") : value),
      z.array(z.enum(USAGE_DIMENSIONS)),
    )
    .optional()
    .describe("hour or day, and project, source, event (comma-separated in a query)"),
});

/** Every tenant's usage rows, each naming its tenant (`tenants.usage`). */
export const TenantsUsageView = z.object({
  from: z.string(),
  to: z.string(),
  by: z.array(z.enum(USAGE_DIMENSIONS)),
  rows: z.array(UsageRowView.extend({ tenant: z.string() })),
});
export type TenantsUsageView = z.infer<typeof TenantsUsageView>;

export const UsageView = z.object({
  tenant: z.string(),
  from: z.string(),
  to: z.string(),
  by: z.array(z.enum(USAGE_DIMENSIONS)),
  rows: z.array(UsageRowView),
});
export type UsageView = z.infer<typeof UsageView>;

/** Who a token is, the same on a self-hosted instance and on the hosted service. */
/**
 * The terms of use and the privacy policy a new account accepts, as an instance names them: in
 * `auth.methods`, and in the `details` of a `terms_not_accepted` or `terms_version_mismatch`.
 */
export const LegalDocuments = z.object({
  terms_url: z.string(),
  privacy_url: z.string(),
  terms_version: z.string(),
  privacy_version: z.string(),
});
export type LegalDocuments = z.infer<typeof LegalDocuments>;

/** The documents, what the account accepted last, and whether newer terms wait to be accepted. */
export const LegalStatus = LegalDocuments.extend({
  accepted: z
    .object({ terms_version: z.string(), privacy_version: z.string(), accepted_at: z.string() })
    .nullable(),
  needs_acceptance: z.boolean(),
});
export type LegalStatus = z.infer<typeof LegalStatus>;

export const Whoami = z.object({
  instance: z.object({
    kind: z.enum(["cloud", "self-hosted"]),
    mode: Mode,
    /** The instance's own URL ("" when it has no public URL). */
    url: z.string(),
    /** Where hook URLs start. */
    hooksUrl: z.string(),
  }),
  /** The signed-in person; `null` for a token from a config. */
  account: z.object({ id: z.string(), email: z.string() }).nullable(),
  /** `null` for an admin token. */
  tenant: z.object({ id: z.string(), status: TenantStatus }).nullable(),
  plan: z.object({ id: z.string(), name: z.string() }),
  limits: Limits.nullable(),
  /** Whether the target offers `briefkasten billing …` (`/api/v1/billing`). */
  billing: z.boolean(),
  principal: z.object({ kind: z.string(), scopes: z.array(z.string()), readOnly: z.boolean() }),
  /** An instance with terms (the cloud): `needs_acceptance` when newer terms wait. */
  legal: LegalStatus.optional(),
});
export type Whoami = z.infer<typeof Whoami>;

export const TenantView = z.object({
  name: TenantId,
  status: TenantStatus,
  plan: z.string(),
  limits: Limits,
  version: z.number().int().nonnegative(),
  projects: z.number().int().nonnegative(),
});

/** A session's tokens, in OAuth's words (RFC 6749 §5.1), so RFC 8628 clients read them too. */
export const Tokens = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int().positive(),
  refresh_token: z.string(),
});
export type Tokens = z.infer<typeof Tokens>;

export const SignedIn = Tokens.extend({
  status: z.literal("signed_in"),
  tenant: z.string(),
  /** What a client prints: `welcome to briefkasten cloud [free plan]`. */
  welcome: z.string(),
  /** An instance with terms (the cloud): `needs_acceptance` when newer terms wait. */
  legal: LegalStatus.optional(),
});
export type SignedIn = z.infer<typeof SignedIn>;

/** The account has a second factor: finish with `auth.mfa`. */
export const MfaRequired = z.object({
  status: z.literal("mfa_required"),
  mfa_token: z.string(),
  expires_in: z.number().int().positive(),
  methods: z.array(z.string()),
});

export const SignIn = z.discriminatedUnion("status", [SignedIn, MfaRequired]);
export type SignIn = z.infer<typeof SignIn>;

export const AuthMethod = z.enum(["email_code", "device_code", "token"]);
export type AuthMethod = z.infer<typeof AuthMethod>;

/** RFC 8628 §3.2: the device authorization response. */
export const DeviceAuthorization = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_uri_complete: z.string(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type DeviceAuthorization = z.infer<typeof DeviceAuthorization>;

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const REFRESH_GRANT = "refresh_token";

/** RFC 8628 §3.5: why a device token request did not get a token (yet). */
export const DeviceError = z.object({
  error: z.enum(["authorization_pending", "slow_down", "access_denied", "expired_token"]),
  error_description: z.string().optional(),
});
export type DeviceError = z.infer<typeof DeviceError>;
