import { API_PREFIX, TENANT_HEADER, TenantId, constantTimeEqual, sha256Hex } from "briefkasten";
import { z } from "zod";
import { directoryClient, type DirectoryClient } from "./directory";
import { objectNamed, type Env } from "./runtime";
import { maxBodyBytes } from "./settings";
import { bearerOf } from "./sockets";
import { INSTANCE, OBJECT_HEADER } from "./tenant";

/**
 * The Worker: the front door of a `multi` instance. It answers `/health` itself and sends every
 * other request to the Durable Object of the tenant it names, where the gateway (the same `fetch`
 * handler as on Node) serves it:
 *
 *   POST /t/<tenant>/hooks/<project>/<source>   a provider's delivery (size and rate checked here first)
 *   GET  /t/<tenant>/api/v1/stream              the event stream (SSE, or a WebSocket upgrade)
 *   POST /t/<tenant>/api/v1/stream/receipts     an SSE client's delivery receipts
 *   *    /api/v1/tenants/<tenant>[/config]     an admin's change to one tenant, or its pushed config
 *   *    /api/v1/…  with `Briefkasten-Tenant`   an admin's call on a tenant's endpoints (the only way:
 *                                               there are no `/tenants/<tenant>/…` copies of them)
 *   *    /api/v1/…  with a tenant's token       that token's tenant (the directory knows whose it is)
 *
 * and fans out the calls that span tenants: `GET /api/v1/tenants` and `GET /api/v1/tenants/usage`.
 * What names no tenant (sign-in methods, the adapters) goes to one object without a tenant.
 */

const DIRECTORY_CACHE_MS = 60_000;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const HTTP_TOO_MANY = 429;
const HTTP_BAD_GATEWAY = 502;
const TENANTS_PATH = `${API_PREFIX}/tenants`;
const USAGE_PATH = `${TENANTS_PATH}/usage`;

function json(
  status: number,
  value: unknown,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function failure(
  status: number,
  code: string,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return json(status, { error: { code, message } }, headers);
}

function tenantName(text: string | undefined): string | undefined {
  const decoded = text === undefined ? undefined : decodeURIComponent(text);
  return TenantId.safeParse(decoded).success ? decoded : undefined;
}

class TooLarge extends Error {}

/** The body, read up to `max` bytes; a longer one is refused without reading the rest. */
async function readLimited(request: Request, max: number): Promise<ArrayBuffer | undefined> {
  if (request.body === null) {
    return undefined;
  }
  if (Number(request.headers.get("content-length") ?? "0") > max) {
    throw new TooLarge();
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new TooLarge();
    }
    chunks.push(chunk.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

const Frame = z.object({
  from: z.string(),
  to: z.string(),
  by: z.array(z.string()),
  rows: z.array(z.unknown()),
});
const TenantList = z.object({ tenants: z.array(z.unknown()) });

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const token = bearerOf(request);
  if (token === undefined || env.ADMIN_TOKEN === undefined || env.ADMIN_TOKEN === "") {
    return false;
  }
  return constantTimeEqual(await sha256Hex(token), await sha256Hex(env.ADMIN_TOKEN));
}

/** Sends a request to a tenant's object, its body already read. */
function forward(
  env: Env,
  tenant: string,
  request: Request,
  body: ArrayBuffer | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set(OBJECT_HEADER, tenant);
  return objectNamed(env.TENANTS, tenant, env).fetch(
    new Request(url, { method: request.method, headers, ...(body === undefined ? {} : { body }) }),
  );
}

export interface WorkerOptions {
  readonly now?: () => number;
}

export interface WorkerHandler {
  fetch(request: Request, env: Env): Promise<Response>;
}

export function createWorker(options: WorkerOptions = {}): WorkerHandler {
  const now = options.now ?? Date.now;
  /** Which tenant a token's hash belongs to, for a minute: the directory is one object for all. */
  const cache = new Map<string, { readonly tenant: string | undefined; readonly until: number }>();

  async function tenantOfToken(
    directory: DirectoryClient,
    token: string,
  ): Promise<string | undefined> {
    const hash = await sha256Hex(token);
    const known = cache.get(hash);
    if (known !== undefined && known.until > now()) {
      return known.tenant;
    }
    const tenant = await directory.tenantOf(hash);
    cache.set(hash, { tenant, until: now() + DIRECTORY_CACHE_MS });
    return tenant;
  }

  async function hook(env: Env, request: Request, tenant: string): Promise<Response> {
    if (request.method !== "POST") {
      return failure(HTTP_NOT_FOUND, "not_found", "hooks take POST");
    }
    const max = maxBodyBytes(env);
    let body: ArrayBuffer | undefined;
    try {
      body = await readLimited(request, max);
    } catch (error) {
      if (error instanceof TooLarge) {
        return failure(HTTP_TOO_LARGE, "payload_too_large", `the body is larger than ${max} bytes`);
      }
      throw error;
    }
    const allowed = (await env.HOOK_LIMITER?.limit({ key: `tenant:${tenant}` }))?.success ?? true;
    if (!allowed) {
      return failure(
        HTTP_TOO_MANY,
        "rate_limited",
        "too many deliveries for this tenant: try again in a minute",
        {
          "retry-after": "60",
        },
      );
    }
    return forward(env, tenant, request, body);
  }

  /** A call that spans tenants: asked of each tenant's object, the answers merged. */
  async function fanOut(
    env: Env,
    request: Request,
    tenants: readonly string[],
    merge: (answers: readonly unknown[]) => unknown,
  ): Promise<Response> {
    if (tenants.length === 0) {
      return forward(env, INSTANCE, request, undefined);
    }
    const answers: unknown[] = [];
    for (const tenant of tenants) {
      const url = new URL(request.url);
      if (url.pathname.replace(/\/+$/, "") === USAGE_PATH) {
        url.searchParams.set("tenant", tenant);
      }
      const response = await forward(env, tenant, new Request(url, request), undefined);
      if (response.status === HTTP_NOT_FOUND) {
        continue;
      }
      if (!response.ok) {
        return failure(
          HTTP_BAD_GATEWAY,
          "upstream",
          `tenant ${tenant} answered ${response.status}`,
        );
      }
      answers.push(await response.json());
    }
    return json(HTTP_OK, merge(answers));
  }

  async function spanning(env: Env, request: Request, path: string): Promise<Response> {
    if (!(await isAdmin(request, env))) {
      return failure(HTTP_UNAUTHORIZED, "unauthorized", "this needs an admin token");
    }
    const directory = directoryClient(env);
    const named = tenantName(new URL(request.url).searchParams.get("tenant") ?? undefined);
    const tenants =
      named === undefined ? (await directory.tenants()).map((each) => each.name) : [named];
    if (path === USAGE_PATH) {
      return fanOut(env, request, tenants, (answers) => {
        const frames = answers.map((answer) => Frame.parse(answer));
        return { ...frames[0], rows: frames.flatMap((frame) => frame.rows) };
      });
    }
    return fanOut(env, request, tenants, (answers) => ({
      tenants: answers.flatMap((answer) => TenantList.parse(answer).tenants),
    }));
  }

  async function route(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "GET" && path === "/health") {
      return json(HTTP_OK, {
        ok: true,
        ...(env.VERSION === undefined ? {} : { version: env.VERSION }),
      });
    }
    const addressed = /^\/t\/([^/]+)\/(hooks(?:\/.*)?|api\/v1\/stream(?:\/receipts)?)$/.exec(path);
    if (addressed !== null) {
      const tenant = tenantName(addressed[1]);
      if (tenant === undefined) {
        return failure(HTTP_NOT_FOUND, "not_found", "no such tenant");
      }
      if (addressed[2] === "api/v1/stream/receipts") {
        return forward(env, tenant, request, await request.arrayBuffer());
      }
      return addressed[2] === "api/v1/stream"
        ? forward(env, tenant, request, undefined)
        : hook(env, request, tenant);
    }
    if (request.method === "GET" && (path === TENANTS_PATH || path === USAGE_PATH)) {
      return spanning(env, request, path);
    }
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.arrayBuffer();
    if (request.method === "POST" && path === TENANTS_PATH) {
      return forward(env, createdName(body) ?? INSTANCE, request, body);
    }
    const scoped = /^\/api\/v1\/tenants\/([^/]+)(?:\/config)?$/.exec(path);
    const named = scoped === null ? (request.headers.get(TENANT_HEADER) ?? undefined) : scoped[1];
    if (named !== undefined) {
      const tenant = tenantName(named);
      return tenant === undefined
        ? failure(HTTP_NOT_FOUND, "not_found", "no such tenant")
        : forward(env, tenant, request, body);
    }
    const token = path.startsWith(`${API_PREFIX}/`) ? bearerOf(request) : undefined;
    const owner =
      token === undefined ? undefined : await tenantOfToken(directoryClient(env), token);
    return forward(env, owner ?? INSTANCE, request, body);
  }

  return {
    fetch: (request, env) => route(request, env),
  };
}

/** The name of the tenant a create (`POST /api/v1/tenants`) asks for, if its body says one. */
function createdName(body: ArrayBuffer | undefined): string | undefined {
  try {
    const parsed = z
      .object({ name: z.string() })
      .safeParse(JSON.parse(new TextDecoder().decode(body)));
    return parsed.success ? tenantName(parsed.data.name) : undefined;
  } catch {
    return undefined;
  }
}
