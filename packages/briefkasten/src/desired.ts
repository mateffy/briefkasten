import { z } from "zod";
import { canonicalJson, verifyEd25519 } from "./crypto";
import { BriefkastenError } from "./errors";
import {
  DeliveryPolicy,
  Endpoint,
  Limits,
  Name,
  Route,
  Sha256,
  TenantId,
  TenantStatus,
  deliveryRefusal,
  endpointPolicyRefusal,
  withDefaultProject,
  type ProjectShape,
  type Tenant,
  type Token,
} from "./model";

/**
 * A tenant's desired config, as a control plane writes it for a `multi` instance: versioned and
 * signed. The instance keeps routing on the last one it accepted while the control plane is
 * down. The same shape travels pushed (`PUT /api/v1/tenants/:tenant/config`) and pulled.
 */
export const DesiredConfig = z.object({
  /**
   * 4: a subscriber may have a push endpoint, and a backoff may be a schedule (3: a subscriber
   * has a delivery policy, and the limits say which delivery features it may use; 2: a source has
   * a list of secrets; 1 had one).
   */
  schema: z.literal(4),
  tenant: TenantId,
  version: z.number().int().positive(),
  issuedAt: z.string(),
  status: TenantStatus,
  plan: z.string(),
  limits: Limits,
  projects: z.array(
    z.object({
      name: Name,
      sources: z.array(
        z.object({
          name: Name,
          adapter: z.string().min(1),
          options: z.record(z.string(), z.unknown()),
          /**
           * The verification secrets, newest first; one being rotated out has an `expiresAt`. The
           * envelope travels over TLS with the admin token.
           */
          secrets: z
            .array(
              z.object({
                value: z.string().min(1),
                expiresAt: z.iso.datetime({ offset: true }).nullable(),
              }),
            )
            .min(1),
        }),
      ),
      routes: z.array(Route),
    }),
  ),
  subscribers: z.array(
    z.object({
      id: z.string(),
      name: Name,
      project: Name.nullable(),
      tokenSha256: Sha256,
      filters: z.array(z.string().max(200)).max(50),
      /** How its instances share its events, and whether they send receipts. */
      delivery: DeliveryPolicy,
      /**
       * Where the gateway POSTs its events (Standard Webhooks), or `null` for a subscriber that
       * connects out. With one, the delivery is mode `one` with receipts.
       */
      endpoint: Endpoint.nullable(),
    }),
  ),
});
export type DesiredConfig = z.infer<typeof DesiredConfig>;

/**
 * A desired config whose subscribers keep to its limits, and whose endpoints go with their
 * delivery policies: one outside them is refused at its field.
 */
export const CheckedConfig = DesiredConfig.superRefine((config, context) => {
  config.subscribers.forEach((subscriber, index) => {
    const refusal = deliveryRefusal(subscriber.delivery, config.limits.delivery);
    if (refusal !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["subscribers", index, ...refusal.field.split(".")],
        message: `subscriber ${subscriber.name}: ${refusal.message}`,
      });
    }
    const mismatch = endpointPolicyRefusal(subscriber.endpoint, subscriber.delivery);
    if (mismatch !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["subscribers", index, "endpoint"],
        message: `subscriber ${subscriber.name}: ${mismatch}`,
      });
    }
  });
});

export const ConfigEnvelope = z.object({
  config: CheckedConfig,
  signature: z.object({
    alg: z.literal("Ed25519"),
    keyId: z.string(),
    /** base64url signature over `canonicalJson(config)`. */
    value: z.string(),
  }),
});
export type ConfigEnvelope = z.infer<typeof ConfigEnvelope>;

/**
 * Checks an envelope's signature against the control plane's keys: `bad_signature` for a key the
 * instance does not know and for a signature that does not verify, so the last good config stays.
 */
export async function verifyEnvelope(
  envelope: ConfigEnvelope,
  keys: Readonly<Record<string, string>>,
): Promise<DesiredConfig> {
  const key = keys[envelope.signature.keyId];
  if (key === undefined) {
    throw new BriefkastenError("bad_signature", `unknown signing key ${envelope.signature.keyId}`);
  }
  const valid = await verifyEd25519(key, canonicalJson(envelope.config), envelope.signature.value);
  if (!valid) {
    throw new BriefkastenError("bad_signature", "the config's signature does not verify");
  }
  return envelope.config;
}

/** The tenant a desired config describes; its subscribers become subscribe tokens. */
export function tenantOfDesired(config: DesiredConfig): Tenant {
  const projects: Record<string, ProjectShape<string>> = {};
  for (const project of config.projects) {
    projects[project.name] = {
      sources: Object.fromEntries(
        project.sources.map((source) => [
          source.name,
          { adapter: source.adapter, options: source.options, secrets: source.secrets },
        ]),
      ),
      routes: project.routes,
    };
  }
  const tokens: Record<string, Token> = {};
  for (const subscriber of config.subscribers) {
    tokens[subscriber.name] = {
      scope: "subscribe",
      project: subscriber.project,
      filters: subscriber.filters,
      tokenSha256: subscriber.tokenSha256,
      createdAt: config.issuedAt,
      delivery: subscriber.delivery,
      endpoint: subscriber.endpoint,
    };
  }
  return withDefaultProject<Tenant>({
    name: config.tenant,
    status: config.status,
    plan: config.plan,
    limits: config.limits,
    version: config.version,
    owners: [],
    projects,
    tokens,
  });
}
