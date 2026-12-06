import { createApiClient, REFRESH_GRANT, type ApiCaller } from "briefkasten";
import { credentialStore, credentialsPath, type CredentialStore } from "./credentials";
import type { Deps } from "./deps";
import { resolveTarget, type Target } from "./targets";

/** The flags every command that talks to a target has. */
export interface TargetFlags {
  readonly target?: string | undefined;
  readonly token?: string | undefined;
  readonly config?: string | undefined;
  /** Act on this tenant through `/tenants/:tenant` (an admin token). */
  readonly tenant?: string | undefined;
}

export interface Connection {
  readonly target: Target;
  readonly caller: ApiCaller;
  /** The bearer token a remote target is called with now (refreshed when it has expired). */
  token(): Promise<string | undefined>;
  /** A source's secret where the target lets this machine read it (a local config); else none. */
  secret(project: string, source: string): Promise<string | undefined>;
  close(): Promise<void>;
}

/** A refresh this long before the access token expires, so a call never races the expiry. */
const EARLY_MS = 30_000;

/** The credentials of this machine's user. */
export function credentialsOf(deps: Deps): CredentialStore {
  return credentialStore(credentialsPath(deps.env, deps.home));
}

/** A token given on the command line or in `BRIEFKASTEN_TOKEN`. */
export function givenToken(deps: Deps, flag: string | undefined): string | undefined {
  const env = deps.env["BRIEFKASTEN_TOKEN"];
  if (flag !== undefined && flag !== "") {
    return flag;
  }
  return env !== undefined && env !== "" ? env : undefined;
}

/**
 * The token for a remote target: one given, else the stored access token, renewed through
 * `auth.token` once it has expired (the rotated refresh token is stored again).
 */
export function tokenSource(
  deps: Deps,
  url: string,
  given: string | undefined,
  store: CredentialStore,
): () => Promise<string | undefined> {
  return async () => {
    if (given !== undefined) {
      return given;
    }
    const credential = await store.get(url);
    if (credential === undefined) {
      return undefined;
    }
    const fresh =
      credential.expires_at === undefined || credential.expires_at - EARLY_MS > deps.now();
    if (fresh || credential.refresh_token === undefined) {
      return credential.access_token;
    }
    const plain = createApiClient({ url, fetch: deps.fetch });
    const session = await plain.call("auth.token", {
      grant_type: REFRESH_GRANT,
      refresh_token: credential.refresh_token,
    });
    await store.set(url, {
      ...credential,
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_at: deps.now() + session.expires_in * 1000,
    });
    return session.access_token;
  };
}

/** Opens the target the flags name: a local in-process gateway, or an HTTP client. */
export async function connect(deps: Deps, flags: TargetFlags): Promise<Connection> {
  const target = await resolveTarget({
    env: deps.env,
    home: deps.home,
    cwd: deps.cwd,
    flag: flags.target,
    config: flags.config,
  });
  if (target.kind === "local") {
    const local = await deps.openLocal(target.config);
    return {
      target,
      caller: local.caller,
      token: () => Promise.resolve(undefined),
      secret: (project, source) => local.secret(project, source),
      close: () => local.close(),
    };
  }
  const token = tokenSource(deps, target.url, givenToken(deps, flags.token), credentialsOf(deps));
  return {
    target,
    caller: createApiClient({
      url: target.url,
      token,
      fetch: deps.fetch,
      ...(flags.tenant === undefined ? {} : { tenant: flags.tenant }),
    }),
    token,
    // A remote target never answers a secret after it was shown once.
    secret: () => Promise.resolve(undefined),
    close: () => Promise.resolve(),
  };
}

/** Runs `use` with a connection and closes it afterwards. */
export async function withConnection<T>(
  deps: Deps,
  flags: TargetFlags,
  use: (connection: Connection) => Promise<T>,
): Promise<T> {
  const connection = await connect(deps, flags);
  try {
    return await use(connection);
  } finally {
    await connection.close();
  }
}
