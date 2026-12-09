import {
  BriefkastenError,
  ConfigEnvelope,
  Limits,
  Route,
  Token,
  TenantStatus,
  applyMutation,
  messageOf,
  tenantOfDesired,
  verifyEnvelope,
  type ConfigSource,
  type Keep,
  type KeyValueStore,
  type Settings,
  type Tenant,
  type TenantAdmin,
} from "briefkasten";
import { z } from "zod";
import { TENANT_PREFIX, migrateTenants } from "./migrations";

/**
 * The config sources of a `multi` instance: its settings come from its file, its tenants from a
 * store. Either the instance keeps them itself (a control plane pushes them through the API, and
 * tenants are created and changed through it), or it pulls them from a control plane and only
 * routes by them. Both keep the last accepted tenants in the key-value store, so the instance
 * keeps routing when the control plane is down. Before either reads or writes a tenant, the
 * store's tenants are migrated to the newest schema (`./migrations`), once.
 */

const PREFIX = TENANT_PREFIX;

/** How a stored tenant keeps what a mutation brings: secrets as values, tokens as hashes. */
export const TENANT_KEEP: Keep<string, Token> = {
  secret: (value) => value,
  token: (token) => ({ ...token, endpoint: null }),
  delivery: (token, delivery) => ({ ...token, delivery }),
  endpointSecret: (value) => value,
  endpointOf: (token) => token.endpoint,
  withEndpoint: (token, endpoint) => ({
    ...token,
    endpoint: endpoint === null ? null : { ...endpoint, secrets: [...endpoint.secrets] },
  }),
};

const StoredTenant = z.object({
  name: z.string(),
  status: TenantStatus,
  plan: z.string(),
  limits: Limits,
  version: z.number(),
  owners: z.array(z.string()),
  projects: z.record(
    z.string(),
    z.object({
      sources: z.record(
        z.string(),
        z.object({
          adapter: z.string(),
          options: z.record(z.string(), z.unknown()),
          secrets: z.array(z.object({ value: z.string(), expiresAt: z.string().nullable() })),
        }),
      ),
      routes: z.array(Route),
    }),
  ),
  tokens: z.record(z.string(), Token),
});

async function storedTenants(kv: KeyValueStore): Promise<Tenant[]> {
  const entries = await kv.list(PREFIX);
  return entries.flatMap((entry) => {
    const parsed = StoredTenant.safeParse(JSON.parse(entry.value));
    return parsed.success ? [parsed.data] : [];
  });
}

async function storedTenant(kv: KeyValueStore, name: string): Promise<Tenant> {
  const text = await kv.get(`${PREFIX}${name}`);
  const parsed = text === undefined ? undefined : StoredTenant.safeParse(JSON.parse(text));
  if (parsed?.success !== true) {
    throw new BriefkastenError("not_found", `no tenant ${name}`);
  }
  return parsed.data;
}

function keep(kv: KeyValueStore, tenant: Tenant): Promise<void> {
  return kv.put(`${PREFIX}${tenant.name}`, JSON.stringify(tenant));
}

/** The store, its tenants migrated first: once, however many calls wait for it. */
function migrated(kv: KeyValueStore): () => Promise<KeyValueStore> {
  let done: Promise<void> | undefined;
  return async () => {
    done ??= migrateTenants(kv);
    await done;
    return kv;
  };
}

/** Tenants the instance keeps itself, changed through the management API. */
export function storeConfigSource(options: {
  readonly settings: () => Promise<Settings>;
  readonly kv: KeyValueStore;
}): ConfigSource {
  const store = migrated(options.kv);
  const tenants: TenantAdmin = {
    create: async (tenant) => keep(await store(), tenant),
    async update(name, patch) {
      const kv = await store();
      const tenant = await storedTenant(kv, name);
      await keep(kv, { ...tenant, ...patch, version: tenant.version + 1 });
    },
    async delete(name) {
      await (await store()).delete(`${PREFIX}${name}`);
    },
    async replace(config) {
      const tenant = tenantOfDesired(config);
      await keep(await store(), tenant);
      return tenant.version;
    },
  };
  return {
    load: async () => ({
      settings: await options.settings(),
      tenants: await storedTenants(await store()),
    }),
    readOnly: () => Promise.resolve(undefined),
    async apply(name, mutation) {
      const kv = await store();
      const tenant = await storedTenant(kv, name);
      const shape = applyMutation(tenant, mutation, TENANT_KEEP);
      await keep(kv, { ...tenant, ...shape, version: tenant.version + 1 });
    },
    tenants,
  };
}

const Pulled = z.object({ tenants: z.array(ConfigEnvelope) });

/**
 * Tenants pulled from a control plane (`GET <url>` answers `{ tenants: [envelope, ...] }`), each
 * signed. The management API cannot change them: the control plane owns them.
 */
export function pulledConfigSource(options: {
  readonly settings: () => Promise<Settings>;
  readonly kv: KeyValueStore;
  readonly url: string;
  readonly token?: string;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly log: (message: string) => void;
}): ConfigSource {
  const store = migrated(options.kv);
  const send = options.fetch ?? ((request: Request): Promise<Response> => fetch(request));

  async function pull(settings: Settings, kv: KeyValueStore): Promise<void> {
    const request = new Request(options.url, {
      headers: options.token === undefined ? {} : { authorization: `Bearer ${options.token}` },
    });
    const response = await send(request);
    if (!response.ok) {
      throw new Error(`the control plane answered ${response.status}`);
    }
    const pulled = Pulled.parse(await response.json());
    const keys = settings.controlPlane?.keys ?? {};
    const names = new Set<string>();
    for (const envelope of pulled.tenants) {
      const config = await verifyEnvelope(envelope, keys);
      names.add(config.tenant);
      await keep(kv, tenantOfDesired(config));
    }
    for (const tenant of await storedTenants(kv)) {
      if (!names.has(tenant.name)) {
        await kv.delete(`${PREFIX}${tenant.name}`);
      }
    }
  }

  return {
    async load() {
      const settings = await options.settings();
      const kv = await store();
      try {
        await pull(settings, kv);
      } catch (error) {
        // Keep routing on the last accepted tenants while the control plane is away.
        options.log(
          `pulling tenants from ${options.url} failed, keeping the last ones: ${messageOf(error)}`,
        );
      }
      return { settings, tenants: await storedTenants(kv) };
    },
    readOnly: () =>
      Promise.resolve("this instance's tenants come from its control plane: change them there"),
    apply: () =>
      Promise.reject(
        new BriefkastenError(
          "read_only",
          "this instance's tenants come from its control plane: change them there",
        ),
      ),
  };
}
