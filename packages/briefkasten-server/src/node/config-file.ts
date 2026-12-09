import {
  BriefkastenError,
  ConfigError,
  applyMutation,
  secretEntryOf,
  endpointIdOf,
  storedSecretOf,
  fileTenantOf,
  loadConfigFile,
  messageOf,
  parseDocument,
  settingsOf,
  shapeOf,
  withShape,
  type Adapter,
  type ConfigDocument,
  type ConfigSource,
  type LoadedConfig,
  type Mutation,
  type SecretResolver,
  type SecretStore,
  type SecretValue,
  type Settings,
  type TenantShape,
  type TokenDocument,
} from "briefkasten";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * The config of a `single` or `personal` instance (and a `multi` instance's settings), kept in
 * files: one config file, or a directory with one file per project. The management API writes a
 * JSON config back (atomically: a temporary file renamed over it); a TypeScript config is a
 * person's, so a write is refused with the reason, and so is a read-only file.
 */

/** Where a document is kept. */
export interface DocumentStore {
  /** The file or directory, for messages. */
  readonly where: string;
  read(): Promise<{
    readonly document: ConfigDocument;
    readonly adapters: readonly Adapter<unknown>[];
  }>;
  /** Why it cannot be written, or `undefined`. */
  readOnly(): Promise<string | undefined>;
  write(document: ConfigDocument): Promise<void>;
}

/** Writes a file atomically: a temporary file next to it, renamed over it. */
export async function writeAtomic(path: string, text: string, mode?: number): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(temporary, text, mode === undefined ? {} : { mode });
  await rename(temporary, path);
}

async function writable(path: string): Promise<boolean> {
  try {
    await access(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function json(document: ConfigDocument): string {
  return `${JSON.stringify(document, undefined, 2)}\n`;
}

/** One config file: `briefkasten.config.json` (written back) or `.ts`/`.mjs` (read only). */
export function configFile(path: string): DocumentStore {
  const module = !path.endsWith(".json");
  return {
    where: path,
    async read() {
      const loaded = await loadConfigFile(path);
      return { document: loaded.document, adapters: loaded.adapters };
    },
    async readOnly() {
      if (module) {
        return `${path} is a TypeScript config, which only a person edits: change it there (or keep the instance in a briefkasten.config.json)`;
      }
      return (await writable(path)) && (await writable(dirname(path)))
        ? undefined
        : `${path} is read-only`;
    },
    write: (document) => writeAtomic(path, json(document)),
  };
}

const SETTINGS_FILE = "briefkasten.json";
const PROJECTS_DIR = "projects";
const TOKENS_FILE = "tokens.json";

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`${path}: ${messageOf(error)}`);
  }
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined;
}

/**
 * A config directory: `briefkasten.json` holds the settings, `projects/<name>.json` each
 * project's sources and routes, `tokens.json` the tokens. Easy to keep in git and to diff, and a
 * change rewrites only the files it touched.
 */
export function configDirectory(dir: string): DocumentStore {
  const settingsPath = join(dir, SETTINGS_FILE);
  const projectsDir = join(dir, PROJECTS_DIR);
  const tokensPath = join(dir, TOKENS_FILE);
  return {
    where: dir,
    async read() {
      const settings: unknown = await readJson(settingsPath);
      const projects: Record<string, unknown> = {};
      const names = (await exists(projectsDir)) ? await readdir(projectsDir) : [];
      for (const file of names.filter((name) => name.endsWith(".json")).toSorted()) {
        projects[file.slice(0, -".json".length)] = await readJson(join(projectsDir, file));
      }
      const tokens = (await exists(tokensPath)) ? { tokens: await readJson(tokensPath) } : {};
      const document = parseDocument(
        {
          ...(typeof settings === "object" && settings !== null ? settings : {}),
          projects,
          ...tokens,
        },
        dir,
      );
      return { document, adapters: [] };
    },
    async readOnly() {
      return (await writable(dir)) ? undefined : `${dir} is read-only`;
    },
    async write(document) {
      const { projects = {}, tokens, ...settings } = document;
      await writeAtomic(settingsPath, json(settings));
      await mkdir(projectsDir, { recursive: true });
      const kept = new Set(Object.keys(projects).map((name) => `${name}.json`));
      for (const [name, project] of Object.entries(projects)) {
        await writeAtomic(
          join(projectsDir, `${name}.json`),
          `${JSON.stringify(project, undefined, 2)}\n`,
        );
      }
      for (const file of await readdir(projectsDir)) {
        if (file.endsWith(".json") && !kept.has(file)) {
          await rm(join(projectsDir, file));
        }
      }
      if (tokens === undefined) {
        await rm(tokensPath, { force: true });
      } else {
        await writeAtomic(tokensPath, `${JSON.stringify(tokens, undefined, 2)}\n`);
      }
    },
  };
}

/** Reads `$env` references from the environment and `$secret` ones from the secret store. */
export function secretResolver(
  secrets: SecretStore,
  env: Readonly<Record<string, string | undefined>>,
): SecretResolver {
  return async (value, where) => {
    if (typeof value === "string") {
      return value;
    }
    if ("$env" in value) {
      const found = env[value.$env];
      if (found === undefined || found === "") {
        throw new ConfigError(`${where}: the environment variable ${value.$env} is not set`);
      }
      return found;
    }
    const found = await secrets.get(value.$secret);
    if (found === undefined) {
      throw new ConfigError(`${where}: no secret ${value.$secret} in the secret store`);
    }
    return found;
  };
}

/**
 * Where one of a push endpoint's secrets is kept in the secret store: by its subscriber and when
 * it was made (`@` keeps it apart from every project's keys).
 */
export function endpointSecretKey(subscriber: string, at: number): string {
  return `@endpoint/${subscriber}@${at}`;
}

/** Where one of a source's secrets is kept in the secret store: by when it was made. */
export function secretKey(project: string, source: string, at: number): string {
  return `${project}/${source}@${at}`;
}

/** The secret-store keys a shape's secrets are kept under. */
function storedKeys(shape: TenantShape<SecretValue, TokenDocument>): Set<string> {
  const keys = new Set<string>();
  const values = [
    ...Object.values(shape.projects).flatMap((project) =>
      Object.values(project.sources).flatMap((source) =>
        source.secrets.map((secret) => secret.value),
      ),
    ),
    ...Object.values(shape.tokens).flatMap(
      (token) => token.endpoint?.secrets.map((entry) => storedSecretOf(entry).value) ?? [],
    ),
  ];
  for (const value of values) {
    if (typeof value === "object" && "$secret" in value) {
      keys.add(value.$secret);
    }
  }
  return keys;
}

/** The secret a mutation brings, and the secret-store key it is kept under. */
function broughtSecret(
  mutation: Mutation,
): { readonly value: string; readonly key: string } | undefined {
  switch (mutation.kind) {
    case "source.create":
      return {
        value: mutation.secret,
        key: secretKey(mutation.project, mutation.source, mutation.at),
      };
    case "source.update":
      return mutation.rotate === undefined
        ? undefined
        : {
            value: mutation.rotate.secret,
            key: secretKey(mutation.project, mutation.source, mutation.rotate.at),
          };
    case "token.create":
      return mutation.endpoint === undefined
        ? undefined
        : {
            value: mutation.endpoint.secret,
            key: endpointSecretKey(mutation.name, mutation.endpoint.at),
          };
    case "token.update": {
      const change = mutation.endpoint;
      if (change?.kind === "set") {
        return { value: change.secret, key: endpointSecretKey(mutation.name, change.at) };
      }
      return change?.kind === "change" && change.rotate !== undefined
        ? { value: change.rotate.secret, key: endpointSecretKey(mutation.name, change.rotate.at) }
        : undefined;
    }
    default:
      return undefined;
  }
}

export interface DocumentSourceOptions {
  readonly store: DocumentStore;
  readonly secrets: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** A document's adapters, settings and (outside `multi` mode) its one tenant. */
export interface DocumentConfigSource extends ConfigSource {
  /** The adapter definitions a TypeScript config brings with it. */
  adapters(): Promise<readonly Adapter<unknown>[]>;
  settings(): Promise<Settings>;
}

export function documentConfigSource(options: DocumentSourceOptions): DocumentConfigSource {
  const { store, secrets } = options;
  const resolve = secretResolver(secrets, options.env ?? process.env);

  async function load(): Promise<LoadedConfig> {
    const { document } = await store.read();
    const settings = await settingsOf(document, resolve);
    const tenants =
      settings.mode === "multi" ? [] : [await fileTenantOf(document, settings, resolve)];
    return { settings, tenants };
  }

  async function apply(_tenant: string, mutation: Mutation): Promise<void> {
    const reason = await store.readOnly();
    if (reason !== undefined) {
      throw new BriefkastenError("read_only", reason);
    }
    const { document } = await store.read();
    const brought = broughtSecret(mutation);
    if (brought !== undefined) {
      await secrets.put(brought.key, brought.value);
    }
    const before = shapeOf(document);
    const shape = applyMutation(before, mutation, {
      secret: (_value, project, source, at): SecretValue => ({
        $secret: secretKey(project, source, at),
      }),
      token: ({ delivery, ...token }): TokenDocument => ({
        ...token,
        ...(delivery === null ? {} : { delivery }),
      }),
      delivery: (token, delivery): TokenDocument => ({ ...token, delivery }),
      endpointSecret: (_value, subscriber, at): SecretValue => ({
        $secret: endpointSecretKey(subscriber, at),
      }),
      endpointOf: (token, subscriber) =>
        token.endpoint === undefined
          ? null
          : {
              id: endpointIdOf(subscriber, token.endpoint),
              url: token.endpoint.url,
              secrets: token.endpoint.secrets.map(storedSecretOf),
            },
      withEndpoint: (token, endpoint): TokenDocument => {
        const { endpoint: _endpoint, ...rest } = token;
        return endpoint === null
          ? rest
          : {
              ...rest,
              endpoint: {
                id: endpoint.id,
                url: endpoint.url,
                secrets: endpoint.secrets.map(secretEntryOf),
              },
            };
      },
    });
    await store.write(withShape(document, shape));
    // A secret no source keeps any more (its source deleted, or rotated out for good) goes.
    const kept = storedKeys(shape);
    for (const key of storedKeys(before)) {
      if (!kept.has(key)) {
        await secrets.delete(key);
      }
    }
  }

  return {
    load,
    readOnly: () => store.readOnly(),
    apply,
    adapters: async () => (await store.read()).adapters,
    settings: async () => (await load()).settings,
  };
}
