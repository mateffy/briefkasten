import {
  BriefkastenError,
  DEFAULT_TENANT,
  liveSecrets,
  messageOf,
  withDefaultProject,
  type Adapter,
  type AdapterInstance,
  type AdapterRegistry,
  type HookAddress,
  type LoadedConfig,
  type Principal,
  type Settings,
  type SourceShape,
  type Tenant,
} from "briefkasten";

/**
 * What the gateway runs on: the settings, the tenants, and who each static token is. Built again
 * whenever the config changes, so every request sees one consistent version.
 */
export interface GatewayState {
  readonly settings: Settings;
  readonly tenants: ReadonlyMap<string, Tenant>;
  /** Static tokens by their SHA-256: tenants' tokens and a `multi` instance's admins. */
  readonly tokens: ReadonlyMap<string, Principal>;
}

export function stateOf(loaded: LoadedConfig): GatewayState {
  const tokens = new Map<string, Principal>();
  for (const [name, token] of Object.entries(loaded.settings.admins)) {
    tokens.set(token.tokenSha256, { kind: "admin", name });
  }
  for (const tenant of loaded.tenants) {
    for (const [name, token] of Object.entries(tenant.tokens)) {
      if (token.scope !== "admin") {
        tokens.set(token.tokenSha256, {
          kind: "tenant",
          tenant: tenant.name,
          scope: token.scope,
          name,
          project: token.project,
          filters: token.filters,
        });
      }
    }
  }
  return {
    settings: loaded.settings,
    // Every tenant has its default project, an older one too: it is made empty when read.
    tenants: new Map(loaded.tenants.map((tenant) => [tenant.name, withDefaultProject(tenant)])),
    tokens,
  };
}

/** A configured source and where it is. */
export interface SourceRef {
  readonly tenant: Tenant;
  readonly project: string;
  readonly name: string;
  readonly source: SourceShape<string>;
}

/** The tenant a request means: the one it names, or the implicit one. */
export function tenantOf(state: GatewayState, name: string | undefined): Tenant | undefined {
  return state.tenants.get(name ?? DEFAULT_TENANT);
}

/**
 * The source a hook address names. A hook path without the project (`/webhooks/:source`) finds
 * the source by name across the tenant's projects; names are unique there in that case.
 */
export function findSource(state: GatewayState, address: HookAddress): SourceRef | undefined {
  const tenant = tenantOf(state, address.tenant);
  if (tenant === undefined) {
    return undefined;
  }
  for (const [project, value] of Object.entries(tenant.projects)) {
    const source = value.sources[address.source];
    if (source !== undefined && (address.project === undefined || address.project === project)) {
      return { tenant, project, name: address.source, source };
    }
  }
  return undefined;
}

/** Every source of every tenant. */
export function allSources(state: GatewayState): readonly SourceRef[] {
  return [...state.tenants.values()].flatMap((tenant) =>
    Object.entries(tenant.projects).flatMap(([project, value]) =>
      Object.entries(value.sources).map(([name, source]) => ({ tenant, project, name, source })),
    ),
  );
}

/** The URL providers post a source's deliveries to. */
export function hookUrlOf(settings: Settings, ref: Omit<SourceRef, "source">): string {
  const base = (settings.server.publicUrl ?? "").replace(/\/+$/, "");
  return `${base}${settings.hooks.render({ tenant: ref.tenant.name, project: ref.project, source: ref.name })}`;
}

export interface Mounted {
  readonly adapter: Adapter<unknown>;
  readonly instance: AdapterInstance;
}

/**
 * The adapter instances, made on first use and made again when a source's adapter, options or
 * live secrets change (a rotated-out secret expiring changes them too).
 */
export class Instances {
  private readonly mounted = new Map<string, { readonly key: string; readonly value: Mounted }>();

  constructor(
    private readonly registry: AdapterRegistry,
    private readonly now: () => number,
  ) {}

  /** The adapter a source names; refuses an unknown adapter or options it does not accept. */
  async adapterOf(id: string, options: unknown): Promise<Adapter<unknown>> {
    const adapter = await this.registry.resolve(id);
    if (adapter === undefined) {
      throw new BriefkastenError(
        "bad_request",
        `unknown adapter ${id}: install @briefkasten/adapter-${id}`,
      );
    }
    const parsed = adapter.optionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new BriefkastenError(
        "bad_request",
        `invalid options for ${id}: ${messageOf(parsed.error)}`,
      );
    }
    return adapter;
  }

  async get(ref: SourceRef): Promise<Mounted> {
    const where = `${ref.tenant.name}/${ref.project}/${ref.name}`;
    const secrets = liveSecrets(ref.source.secrets, this.now());
    const key = JSON.stringify([ref.source.adapter, ref.source.options, secrets]);
    const known = this.mounted.get(where);
    if (known?.key === key) {
      return known.value;
    }
    const adapter = await this.adapterOf(ref.source.adapter, ref.source.options);
    const instance = adapter.create(adapter.optionsSchema.parse(ref.source.options), {
      tenant: ref.tenant.name,
      project: ref.project,
      source: ref.name,
      secrets,
      now: this.now,
    });
    const value = { adapter, instance };
    this.mounted.set(where, { key, value });
    return value;
  }
}
