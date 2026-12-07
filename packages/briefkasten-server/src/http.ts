/**
 * The HTTP side of the gateway: answers and refusals, the management API's routes, a request's
 * bearer token and named tenant, an operation's input.
 */

import {
  API,
  BriefkastenError,
  DeviceFlowError,
  TENANT_HEADER,
  WS_BEARER_PREFIX,
  inQuery,
  messageOf,
  pathParameters,
  type Operation,
  type OperationId,
  type Principal,
} from "briefkasten";

export const HTTP_OK = 200;
export const BEARER = "Bearer ";

export function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof DeviceFlowError) {
    return json(400, { error: error.code });
  }
  if (error instanceof BriefkastenError) {
    return json(error.status, { error: { code: error.code, message: error.message } });
  }
  return json(500, { error: { code: "internal", message: messageOf(error) } });
}

export function pathOf(url: URL): string {
  const trimmed = url.pathname.replace(/\/+$/, "");
  return trimmed.length === 0 ? "/" : trimmed;
}

/** The bearer token of a request: the header, or a WebSocket's `bearer.<token>` subprotocol. */
export function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header?.startsWith(BEARER) === true) {
    const token = header.slice(BEARER.length).trim();
    return token.length > 0 ? token : undefined;
  }
  const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((each) => each.trim());
  return protocols
    .find((each) => each.startsWith(WS_BEARER_PREFIX))
    ?.slice(WS_BEARER_PREFIX.length);
}

export interface Compiled {
  readonly id: OperationId;
  readonly operation: Operation;
  readonly pattern: RegExp;
  readonly names: readonly string[];
}

export function compile(id: OperationId): Compiled {
  const operation: Operation = API[id];
  const source = operation.path.replaceAll(/:(\w+)/g, "([^/]+)");
  return {
    id,
    operation,
    pattern: new RegExp(`^${source}$`),
    names: pathParameters(operation.path),
  };
}

export function isOperationId(id: string): id is OperationId {
  return Object.hasOwn(API, id);
}

/** Literal paths first, so `/tenants/usage` is never read as the tenant `usage`. */
export const ROUTES: readonly Compiled[] = Object.keys(API)
  .filter(isOperationId)
  .map(compile)
  .toSorted((a, b) => a.names.length - b.names.length);

/**
 * Where a `multi` instance's subscribers connect out: `/t/<tenant>/api/v1/stream`, the stream
 * below the tenant's base URL, as a client builds it from `<base>/t/<tenant>`.
 */
export const TENANT_STREAM = /^\/t\/([^/]+)\/api\/v1\/stream$/;

/** The tenant a request names in the `Briefkasten-Tenant` header, if any. */
export function namedTenant(request: Request): string | undefined {
  const name = request.headers.get(TENANT_HEADER)?.trim();
  return name === undefined || name === "" ? undefined : name;
}

/** An operation's input: the query or the JSON body, then the path's parameters. */
export async function inputOf(
  request: Request,
  url: URL,
  compiled: Compiled,
  match: RegExpExecArray,
): Promise<Record<string, unknown>> {
  const input: Record<string, unknown> = {};
  if (inQuery(compiled.operation.method)) {
    for (const [key, value] of url.searchParams) {
      input[key] = value;
    }
  } else {
    const body: unknown = await request.json().catch(() => {
      throw new BriefkastenError("bad_request", "the body must be JSON");
    });
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new BriefkastenError("bad_request", "the body must be a JSON object");
    }
    Object.assign(input, body);
  }
  compiled.names.forEach((name, index) => {
    input[name] = decodeURIComponent(String(match[index + 1]));
  });
  return input;
}

export const DEVICE_PAGE = `<!doctype html><meta charset="utf-8"><title>briefkasten sign-in</title>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;line-height:1.5">
<h1>Approve a device</h1>
<p>On a machine where you are signed in to this instance, run:</p>
<pre>briefkasten login --approve &lt;the code the device shows&gt;</pre>
</body>`;

/**
 * Who may call an operation: anyone for a public one, else a valid token; an admin token for an
 * admin operation (in an instance with tenants), a manage token for a manager's.
 */
export function allowed(
  operation: Operation,
  principal: Principal | undefined,
  tenants: boolean,
): Principal | undefined {
  if (operation.access === "public") {
    return principal;
  }
  if (principal === undefined) {
    throw new BriefkastenError("unauthorized", "a bearer token is required");
  }
  const admin = principal.kind === "admin";
  if (operation.access === "admin") {
    if (!admin) {
      throw new BriefkastenError("forbidden", "this needs an admin token");
    }
    if (!tenants) {
      throw new BriefkastenError("unavailable", "tenants exist only in multi mode");
    }
  }
  if (operation.access === "manage" && !admin && principal.scope !== "manage") {
    throw new BriefkastenError("forbidden", "this needs a manage token");
  }
  return principal;
}
