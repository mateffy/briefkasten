import { z } from "zod";
import { objectNamed, type Env, type ObjectState } from "./runtime";

/**
 * The directory: one Durable Object that knows the tenants and which tenant each token belongs
 * to. A tenant's object tells it after every change to the tenant; the Worker asks it where a
 * request with a tenant's token goes (a hook or a `/t/<tenant>/…` URL names the tenant itself),
 * and which tenants a usage report spans. It holds hashes only, never a token.
 */

const DIRECTORY = "directory";
const ORIGIN = "https://directory.internal";
const HTTP_NOT_FOUND = 404;

const Registration = z.object({
  status: z.string(),
  tokens: z.array(z.string()),
});
export type Registration = z.infer<typeof Registration>;

const TenantRow = z.object({ name: z.string(), status: z.string() });
const TokenRow = z.object({ tenant: z.string() });
const Listing = z.object({ tenants: z.array(TenantRow) });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (name TEXT PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (sha256 TEXT PRIMARY KEY, tenant TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tokens_tenant ON tokens (tenant);
`;

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The directory's Durable Object. */
export class Directory {
  constructor(private readonly state: Pick<ObjectState, "storage">) {
    state.storage.sql.exec(SCHEMA);
  }

  async fetch(request: Request): Promise<Response> {
    const { sql } = this.state.storage;
    const path = new URL(request.url).pathname
      .split("/")
      .filter((part) => part !== "")
      .map(decodeURIComponent);
    const [kind, name] = path;
    if (kind === "tenants" && name !== undefined && request.method === "PUT") {
      const registration = Registration.parse(await request.json());
      sql.exec(
        "INSERT OR REPLACE INTO tenants (name, status) VALUES (?, ?)",
        name,
        registration.status,
      );
      sql.exec("DELETE FROM tokens WHERE tenant = ?", name);
      for (const token of registration.tokens) {
        sql.exec("INSERT OR REPLACE INTO tokens (sha256, tenant) VALUES (?, ?)", token, name);
      }
      return json(200, { ok: true });
    }
    if (kind === "tenants" && name !== undefined && request.method === "DELETE") {
      sql.exec("DELETE FROM tokens WHERE tenant = ?", name);
      sql.exec("DELETE FROM tenants WHERE name = ?", name);
      return json(200, { ok: true });
    }
    if (kind === "tenants" && name === undefined) {
      const rows = sql.exec("SELECT name, status FROM tenants ORDER BY name").toArray();
      return json(200, { tenants: rows.map((row) => TenantRow.parse(row)) });
    }
    if (kind === "tokens" && name !== undefined) {
      const row = sql.exec("SELECT tenant FROM tokens WHERE sha256 = ?", name).toArray()[0];
      return row === undefined
        ? json(HTTP_NOT_FOUND, { tenant: null })
        : json(200, TokenRow.parse(row));
    }
    return json(HTTP_NOT_FOUND, {
      error: { code: "not_found", message: "no such directory route" },
    });
  }
}

/** The directory, as its callers use it. */
export interface DirectoryClient {
  register(tenant: string, registration: Registration): Promise<void>;
  forget(tenant: string): Promise<void>;
  tenants(): Promise<readonly z.infer<typeof TenantRow>[]>;
  /** The tenant a token's SHA-256 belongs to. */
  tenantOf(tokenSha256: string): Promise<string | undefined>;
}

export function directoryClient(env: Pick<Env, "DIRECTORY" | "JURISDICTION">): DirectoryClient {
  const stub = objectNamed(env.DIRECTORY, DIRECTORY, env);
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
    const response = await stub.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
    );
    if (!response.ok && response.status !== HTTP_NOT_FOUND) {
      throw new Error(`the directory answered ${response.status}`);
    }
    return response;
  };
  return {
    register: async (tenant, registration) => {
      await call("PUT", `/tenants/${encodeURIComponent(tenant)}`, registration);
    },
    forget: async (tenant) => {
      await call("DELETE", `/tenants/${encodeURIComponent(tenant)}`);
    },
    tenants: async () => Listing.parse(await (await call("GET", "/tenants")).json()).tenants,
    tenantOf: async (tokenSha256) => {
      const response = await call("GET", `/tokens/${encodeURIComponent(tokenSha256)}`);
      return response.ok ? TokenRow.parse(await response.json()).tenant : undefined;
    },
  };
}
