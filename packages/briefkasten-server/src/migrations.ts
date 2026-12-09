import { ALL_DELIVERY, DEFAULT_DELIVERY, recordOf, type KeyValueStore } from "briefkasten";

/**
 * The migrations of the tenants a store keeps (a `multi` instance's key-value store, a Cloudflare
 * tenant's Durable Object): each step rewrites every stored tenant from one schema to the next,
 * once, and the store records the schema it reached. The readers only know the newest shape: an
 * older row is migrated, never read as it was.
 */

/** Where a stored tenant is kept: `tenant:<name>`. */
export const TENANT_PREFIX = "tenant:";

/** Where the store records the schema its tenants have. */
export const SCHEMA_KEY = "schema:tenants";

/** A tenant row, from the schema before a step to the one after it. */
type Step = (tenant: Readonly<Record<string, unknown>>) => Record<string, unknown>;

/**
 * A source's one `secret` becomes `secrets`, a list of one that does not expire. A source that
 * has no `secret` is left as it is.
 */
function secretsAsList(tenant: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const projects = Object.entries(recordOf(tenant["projects"])).map(([name, value]) => {
    const project = recordOf(value);
    const sources = Object.entries(recordOf(project["sources"])).map(([source, each]) => {
      const { secret, ...rest } = recordOf(each);
      return typeof secret === "string"
        ? [source, { ...rest, secrets: [{ value: secret, expiresAt: null }] }]
        : [source, rest];
    });
    return [name, { ...project, sources: Object.fromEntries(sources) }];
  });
  return { ...tenant, projects: Object.fromEntries(projects) };
}

/**
 * Every subscribe token gets the default delivery policy (every connection gets every event, no
 * receipts) and every other token none; the limits allow every delivery feature, uncapped, until
 * a control plane's next config says otherwise.
 */
function deliveryPolicies(tenant: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const tokens = Object.entries(recordOf(tenant["tokens"])).map(([name, value]) => {
    const token = recordOf(value);
    return [name, { ...token, delivery: token["scope"] === "subscribe" ? DEFAULT_DELIVERY : null }];
  });
  return {
    ...tenant,
    limits: { ...recordOf(tenant["limits"]), delivery: ALL_DELIVERY },
    tokens: Object.fromEntries(tokens),
  };
}

/** Each source's options, rewritten by `rewrite`. */
function mapSources(
  tenant: Readonly<Record<string, unknown>>,
  rewrite: (options: Readonly<Record<string, unknown>>) => Record<string, unknown>,
): Record<string, unknown> {
  const projects = Object.entries(recordOf(tenant["projects"])).map(([name, value]) => {
    const project = recordOf(value);
    const sources = Object.entries(recordOf(project["sources"])).map(([source, each]) => {
      const row = recordOf(each);
      return [
        source,
        "options" in row ? { ...row, options: rewrite(recordOf(row["options"])) } : row,
      ];
    });
    return [name, { ...project, sources: Object.fromEntries(sources) }];
  });
  return { ...tenant, projects: Object.fromEntries(projects) };
}

/**
 * A custom source that verified Standard Webhooks as an HMAC with a `list` signature (`v1,…`)
 * verifies with the `standard-webhooks` scheme, under the headers its signature was read from:
 * the `list` format is gone.
 */
function standardWebhooksScheme(
  tenant: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return mapSources(tenant, (options) => {
    const overrides = recordOf(options["overrides"]);
    const verify = recordOf(overrides["verify"]);
    const signature = recordOf(verify["signature"]);
    if (verify["scheme"] !== "hmac" || recordOf(signature["format"])["kind"] !== "list") {
      return { ...options };
    }
    const from = JSON.stringify(signature["from"] ?? "");
    const svix = from.includes("svix-");
    const headers = svix && from.includes("webhook-") ? "either" : svix ? "svix" : "webhook";
    return {
      ...options,
      overrides: { ...overrides, verify: { scheme: "standard-webhooks", headers } },
    };
  });
}

/** Every token gets `endpoint: null`: a subscriber that connects out, as each was before push. */
function noEndpoints(tenant: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const tokens = Object.entries(recordOf(tenant["tokens"])).map(([name, value]) => [
    name,
    { ...recordOf(value), endpoint: null },
  ]);
  return { ...tenant, tokens: Object.fromEntries(tokens) };
}

/** The steps, in order: `STEPS[n]` takes schema `n + 1` to `n + 2`. */
export const STEPS: readonly Step[] = [
  secretsAsList,
  deliveryPolicies,
  standardWebhooksScheme,
  noEndpoints,
];

/** The schema the stored tenants have once every step ran. */
export const TENANTS_SCHEMA = STEPS.length + 1;

/** Runs the steps a store's tenants have not had yet, and records the schema they reached. */
export async function migrateTenants(kv: KeyValueStore): Promise<void> {
  const recorded = await kv.get(SCHEMA_KEY);
  const from = recorded === undefined ? 1 : Number(recorded);
  if (from >= TENANTS_SCHEMA) {
    return;
  }
  for (const entry of await kv.list(TENANT_PREFIX)) {
    const migrated = STEPS.slice(from - 1).reduce<Readonly<Record<string, unknown>>>(
      (tenant, step) => step(tenant),
      recordOf(JSON.parse(entry.value)),
    );
    await kv.put(entry.key, JSON.stringify(migrated));
  }
  await kv.put(SCHEMA_KEY, String(TENANTS_SCHEMA));
}
