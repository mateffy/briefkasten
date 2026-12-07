import { z } from "zod";
import { ConfigError, zodErrorSummary } from "./errors";
import {
  DEFAULT_DELIVERY,
  DEFAULT_PROJECT,
  DEFAULT_RETENTION_DAYS,
  DeliveryPolicy,
  DEFAULT_TENANT,
  Limits,
  Mode,
  NO_LIMITS,
  Name,
  Route,
  Scope,
  Sha256,
  type ProjectShape,
  type SourceShape,
  type Tenant,
  type TenantShape,
  type Token,
  withDefaultProject,
} from "./model";
import { DeliveryDocument } from "./delivery-document";
import { MODES, hookPath, type HookPath } from "./modes";
import { sha256Hex } from "./crypto";
import type { StoredSecret } from "./secrets";

/**
 * The config document: what a `briefkasten.config.json` holds, and what a
 * `briefkasten.config.ts` produces through `defineBriefkasten`. It is data only; a secret is its
 * value or a reference to where it is kept, so the file can be read, diffed and written back by
 * the management API without ever holding a secret it was not given.
 */

/** A secret: the value, an environment variable, or a key in the secret store. */
export const SecretValue = z.union([
  z.string().min(1),
  z.strictObject({ $env: z.string().min(1) }),
  z.strictObject({ $secret: z.string().min(1) }),
]);
export type SecretValue = z.infer<typeof SecretValue>;

const Port = z.number().int().min(0).max(65_535);
export const DEFAULT_PORT = 3000;
/** The largest webhook body a public hook accepts, by default. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export const ServerDocument = z.object({
  /** The private listener: every route. */
  port: Port.default(DEFAULT_PORT),
  host: z.string().min(1).optional(),
  /** Where providers reach the hooks, e.g. `https://hooks.example.com`. */
  publicUrl: z.string().min(1).optional(),
  /** A second listener that serves only the hooks and `/health`, for the internet. */
  webhooks: z.object({ port: Port, host: z.string().min(1).optional() }).optional(),
  /** The hook URL's path template; the mode's by default. */
  hookPath: z.string().min(1).optional(),
});

export const StoreDocument = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("memory") }),
  z.object({ kind: z.literal("sqlite"), path: z.string().min(1) }),
]);
export type StoreSettings = z.infer<typeof StoreDocument>;

export const MailDocument = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("console") }),
  z.object({ kind: z.literal("resend"), from: z.string().min(1), apiKey: SecretValue }),
  z.object({
    kind: z.literal("smtp"),
    from: z.string().min(1),
    host: z.string().min(1),
    port: Port.default(465),
    /** `true`: TLS from the first byte (465). `false`: plain, then STARTTLS (587). */
    secure: z.boolean().default(true),
    user: z.string().min(1).optional(),
    password: SecretValue.optional(),
  }),
  /** Cloudflare Email Sending through the Worker's `send_email` binding. */
  z.object({ kind: z.literal("cloudflare"), from: z.string().min(1) }),
]);
export type MailDocument = z.infer<typeof MailDocument>;

export const ControlPlaneDocument = z.object({
  /** Ed25519 public keys (raw, base64url) by key id: what a desired config is signed with. */
  keys: z.record(z.string().min(1), z.string().min(1)),
  /** Where to pull tenants' desired configs from, instead of having them pushed. */
  url: z.url().optional(),
  token: SecretValue.optional(),
  pullSeconds: z.number().int().positive().default(60),
});

export const LimitsDocument = Limits.partial();

/** One of a source's secrets in a file: the value, or one being rotated out, with its expiry. */
export const SecretEntry = z.union([
  SecretValue,
  z.strictObject({ value: SecretValue, expiresAt: z.iso.datetime({ offset: true }) }),
]);
export type SecretEntry = z.infer<typeof SecretEntry>;

export const SourceDocument = z.object({
  adapter: z.string().min(1),
  options: z.record(z.string(), z.unknown()).default({}),
  /** Newest first: a delivery passes when any live one verifies it. */
  secrets: z.array(SecretEntry).min(1),
});
export type SourceDocument = z.infer<typeof SourceDocument>;

export const ProjectDocument = z.object({
  sources: z.record(Name, SourceDocument).default({}),
  routes: z.array(Route).default([]),
});

/** A token in a file: its hash, or the token itself (from the environment) to hash on load. */
const TokenFields = z.object({
  scope: Scope,
  project: Name.nullable().default(null),
  filters: z.array(z.string().min(1)).default([]),
  createdAt: z.string().optional(),
  /** A subscriber's delivery policy (default: every connection gets every event). */
  delivery: DeliveryDocument.optional(),
});
export const TokenDocument = z.union([
  TokenFields.extend({ tokenSha256: Sha256 }).strict(),
  TokenFields.extend({ token: SecretValue }).strict(),
]);
export type TokenDocument = z.infer<typeof TokenDocument>;

export const ConfigDocument = z
  .object({
    $schema: z.string().optional(),
    mode: Mode,
    server: ServerDocument.default({ port: DEFAULT_PORT }),
    /** Where events, meters and sign-in state are kept. Default: memory. */
    store: StoreDocument.optional(),
    /** The tenant's limits; a self-hosted instance has none. */
    limits: LimitsDocument.optional(),
    maxBodyBytes: z.number().int().positive().optional(),
    mail: MailDocument.optional(),
    auth: z.object({ email: z.boolean().optional(), device: z.boolean().optional() }).optional(),
    controlPlane: ControlPlaneDocument.optional(),
    /** Who may sign in by email code (`single` and `personal`). */
    owners: z.array(z.email()).optional(),
    /** `single` mode: the one project's sources and routes. */
    sources: z.record(Name, SourceDocument).optional(),
    routes: z.array(Route).optional(),
    /** `personal` mode: the projects. */
    projects: z.record(Name, ProjectDocument).optional(),
    /** The tenant's tokens; in `multi` mode, the admin tokens. */
    tokens: z.record(Name, TokenDocument).optional(),
  })
  .superRefine((document, context) => {
    const issue = (path: string, message: string): void => {
      context.addIssue({ code: "custom", path: [path], message });
    };
    const preset = MODES[document.mode];
    if (!preset.projects && document.projects !== undefined) {
      issue("projects", `${document.mode} mode has one project: list its sources under sources`);
    }
    if (preset.projects && (document.sources !== undefined || document.routes !== undefined)) {
      issue("sources", `${document.mode} mode groups sources in projects`);
    }
    if (preset.config === "store" && (document.projects !== undefined || document.owners)) {
      issue("projects", "multi mode keeps its tenants in a store, not in the file");
    }
    for (const [name, token] of Object.entries(document.tokens ?? {})) {
      if ((token.scope === "admin") !== preset.tenants) {
        issue(
          "tokens",
          `token ${name}: ${preset.tenants ? "only admin tokens" : "no admin tokens"} in ${document.mode} mode`,
        );
      }
    }
  });
export type ConfigDocument = z.infer<typeof ConfigDocument>;
export type ConfigDocumentInput = z.input<typeof ConfigDocument>;

/** Parses a config document, with every problem in one message. */
export function parseDocument(input: unknown, where: string): ConfigDocument {
  const parsed = ConfigDocument.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(`${where}: ${zodErrorSummary(parsed.error)}`);
  }
  return parsed.data;
}

/** A secret of a file as a source keeps it. */
function storedOf(entry: SecretEntry): StoredSecret<SecretValue> {
  return typeof entry === "object" && "value" in entry
    ? { value: entry.value, expiresAt: entry.expiresAt }
    : { value: entry, expiresAt: null };
}

/** A source's secret as a file writes it: the value alone, unless it is being rotated out. */
function entryOf(secret: StoredSecret<SecretValue>): SecretEntry {
  return secret.expiresAt === null
    ? secret.value
    : { value: secret.value, expiresAt: secret.expiresAt };
}

function projectShapeOf(project: {
  readonly sources: Readonly<Record<string, SourceDocument>>;
  readonly routes: readonly Route[];
}): ProjectShape<SecretValue> {
  return {
    sources: Object.fromEntries(
      Object.entries(project.sources).map(([name, source]) => [
        name,
        { adapter: source.adapter, options: source.options, secrets: source.secrets.map(storedOf) },
      ]),
    ),
    routes: project.routes,
  };
}

/** The tenant part of a document, in the shape mutations edit. */
export function shapeOf(document: ConfigDocument): TenantShape<SecretValue, TokenDocument> {
  const projects = MODES[document.mode].projects
    ? Object.fromEntries(
        Object.entries(document.projects ?? {}).map(([name, project]) => [
          name,
          projectShapeOf(project),
        ]),
      )
    : {
        [DEFAULT_PROJECT]: projectShapeOf({
          sources: document.sources ?? {},
          routes: document.routes ?? [],
        }),
      };
  return { projects, tokens: document.tokens ?? {} };
}

/** The document with its tenant part replaced. */
export function withShape(
  document: ConfigDocument,
  shape: TenantShape<SecretValue, TokenDocument>,
): ConfigDocument {
  const tokens = Object.keys(shape.tokens).length === 0 ? {} : { tokens: { ...shape.tokens } };
  const {
    sources: _sources,
    routes: _routes,
    projects: _projects,
    tokens: _tokens,
    ...rest
  } = document;
  if (MODES[document.mode].projects) {
    const projects = Object.fromEntries(
      Object.entries(shape.projects).map(([name, project]) => [
        name,
        { sources: sourcesDocument(project), routes: [...project.routes] },
      ]),
    );
    return { ...rest, projects, ...tokens };
  }
  const only = shape.projects[DEFAULT_PROJECT] ?? { sources: {}, routes: [] };
  return {
    ...rest,
    sources: sourcesDocument(only),
    ...(only.routes.length === 0 ? {} : { routes: [...only.routes] }),
    ...tokens,
  };
}

function sourcesDocument(project: ProjectShape<SecretValue>): Record<string, SourceDocument> {
  return Object.fromEntries(
    Object.entries(project.sources).map(([name, source]) => [
      name,
      {
        adapter: source.adapter,
        options: { ...source.options },
        secrets: source.secrets.map(entryOf),
      },
    ]),
  );
}

/** Reads a secret wherever it is kept. */
export type SecretResolver = (value: SecretValue, where: string) => Promise<string>;

export interface Settings {
  readonly mode: Mode;
  readonly server: z.output<typeof ServerDocument> & { readonly hookPath: string };
  readonly hooks: HookPath;
  readonly store: StoreSettings;
  readonly limits: Limits;
  readonly maxBodyBytes: number;
  readonly mail?: MailSettings;
  readonly auth: { readonly email: boolean; readonly device: boolean };
  readonly controlPlane?: ControlPlaneSettings;
  /** `multi` mode: the instance-wide admin tokens. */
  readonly admins: Readonly<Record<string, Token>>;
}

export type MailSettings =
  | { readonly kind: "console" }
  | { readonly kind: "resend"; readonly from: string; readonly apiKey: string }
  | {
      readonly kind: "smtp";
      readonly from: string;
      readonly host: string;
      readonly port: number;
      readonly secure: boolean;
      readonly user?: string | undefined;
      readonly password?: string | undefined;
    }
  | { readonly kind: "cloudflare"; readonly from: string };

export interface ControlPlaneSettings {
  readonly keys: Readonly<Record<string, string>>;
  readonly url?: string | undefined;
  readonly token?: string | undefined;
  readonly pullSeconds: number;
}

async function mailOf(
  mail: MailDocument | undefined,
  resolve: SecretResolver,
): Promise<MailSettings | undefined> {
  if (mail === undefined || mail.kind === "console" || mail.kind === "cloudflare") {
    return mail;
  }
  if (mail.kind === "resend") {
    return { ...mail, apiKey: await resolve(mail.apiKey, "mail.apiKey") };
  }
  const { password, ...rest } = mail;
  return password === undefined
    ? rest
    : { ...rest, password: await resolve(password, "mail.password") };
}

/**
 * The config's subscriber, for a client that runs from the config (`briefkasten run`,
 * `briefkasten listen` next to it): the one subscribe token given as a value, with its delivery
 * policy. `undefined` when there is none, or more than one.
 */
export function configSubscriber(
  document: ConfigDocument,
): { readonly token: string; readonly delivery: DeliveryPolicy } | undefined {
  const plain = Object.values(document.tokens ?? {}).flatMap((token) =>
    token.scope === "subscribe" && "token" in token && typeof token.token === "string"
      ? [{ token: token.token, delivery: token.delivery ?? DEFAULT_DELIVERY }]
      : [],
  );
  return plain.length === 1 ? plain[0] : undefined;
}

/** A token's delivery policy: a subscriber's, its default when it names none; nobody else's. */
function deliveryOf(token: TokenDocument, where: string): DeliveryPolicy | null {
  if (token.scope !== "subscribe") {
    if (token.delivery !== undefined) {
      throw new ConfigError(`${where}: only a subscribe token has a delivery policy`);
    }
    return null;
  }
  return token.delivery ?? DEFAULT_DELIVERY;
}

/** A token's hash: the one given, or the token's own. */
async function hashOf(
  token: TokenDocument,
  where: string,
  resolve: SecretResolver,
): Promise<Token> {
  const tokenSha256 =
    "token" in token ? await sha256Hex(await resolve(token.token, where)) : token.tokenSha256;
  return {
    scope: token.scope,
    project: token.project,
    filters: token.filters,
    tokenSha256,
    createdAt: token.createdAt ?? "",
    delivery: deliveryOf(token, where),
  };
}

async function tokensOf(
  tokens: Readonly<Record<string, TokenDocument>>,
  resolve: SecretResolver,
): Promise<Record<string, Token>> {
  const result: Record<string, Token> = {};
  for (const [name, token] of Object.entries(tokens)) {
    result[name] = await hashOf(token, `tokens.${name}.token`, resolve);
  }
  return result;
}

/** The given limits over the default: none, and the default retention. */
function limitsOf(given: z.output<typeof LimitsDocument>): Limits {
  return {
    eventsPerMonth: given.eventsPerMonth ?? NO_LIMITS.eventsPerMonth,
    sources: given.sources ?? NO_LIMITS.sources,
    subscribers: given.subscribers ?? NO_LIMITS.subscribers,
    retentionDays: given.retentionDays ?? DEFAULT_RETENTION_DAYS,
    ratePerSourcePerMinute: given.ratePerSourcePerMinute ?? NO_LIMITS.ratePerSourcePerMinute,
    overLimit: given.overLimit ?? NO_LIMITS.overLimit,
    delivery: given.delivery ?? NO_LIMITS.delivery,
  };
}

/** The instance settings of a document, its secrets read. */
export async function settingsOf(
  document: ConfigDocument,
  resolve: SecretResolver,
): Promise<Settings> {
  const template = document.server.hookPath ?? MODES[document.mode].hookPath;
  const mail = await mailOf(document.mail, resolve);
  const plane = document.controlPlane;
  const { token: planeToken, ...planeRest } = plane ?? { keys: {}, pullSeconds: 0 };
  const controlPlane: ControlPlaneSettings | undefined =
    plane === undefined
      ? undefined
      : {
          ...planeRest,
          ...(planeToken === undefined
            ? {}
            : { token: await resolve(planeToken, "controlPlane.token") }),
        };
  return {
    mode: document.mode,
    server: { ...document.server, hookPath: template },
    hooks: hookPath(template, document.mode),
    store: document.store ?? { kind: "memory" },
    limits: limitsOf(document.limits ?? {}),
    maxBodyBytes: document.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    ...(mail === undefined ? {} : { mail }),
    auth: {
      email: document.auth?.email ?? mail !== undefined,
      device: document.auth?.device ?? false,
    },
    ...(controlPlane === undefined ? {} : { controlPlane }),
    admins: MODES[document.mode].tenants ? await tokensOf(document.tokens ?? {}, resolve) : {},
  };
}

/** The one tenant of a `single` or `personal` document, its secrets read. */
export async function fileTenantOf(
  document: ConfigDocument,
  settings: Settings,
  resolve: SecretResolver,
): Promise<Tenant> {
  const shape = shapeOf(document);
  const projects: Record<string, ProjectShape<string>> = {};
  for (const [project, value] of Object.entries(shape.projects)) {
    const sources: Record<string, SourceShape<string>> = {};
    for (const [source, each] of Object.entries(value.sources)) {
      const secrets: StoredSecret<string>[] = [];
      for (const [index, secret] of each.secrets.entries()) {
        secrets.push({
          value: await resolve(secret.value, `${project}/${source}.secrets[${index}]`),
          expiresAt: secret.expiresAt,
        });
      }
      sources[source] = { adapter: each.adapter, options: { ...each.options }, secrets };
    }
    projects[project] = { sources, routes: value.routes };
  }
  return withDefaultProject<Tenant>({
    name: DEFAULT_TENANT,
    status: "active",
    plan: "self-hosted",
    limits: settings.limits,
    version: 1,
    owners: document.owners ?? [],
    projects,
    tokens: await tokensOf(shape.tokens, resolve),
  });
}
