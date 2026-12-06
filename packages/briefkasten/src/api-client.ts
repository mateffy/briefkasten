import {
  API,
  API_PREFIX,
  DeviceError,
  TENANT_HEADER,
  inQuery,
  pathParameters,
  READERS,
  type InputOf,
  type Operation,
  type OperationId,
  type OutputOf,
} from "./api";
import { BriefkastenError, apiErrorOf, zodErrorSummary } from "./errors";
import { recordOf } from "./object";

/** A device sign-in that has no session yet, in RFC 8628's words. */
export class DeviceFlowError extends Error {
  constructor(readonly code: DeviceError["error"]) {
    super(`device sign-in: ${code}`);
    this.name = "DeviceFlowError";
  }
}

/** Calls the management API's operations by id. */
export interface ApiCaller {
  call<K extends OperationId>(id: K, input: InputOf<K>): Promise<OutputOf<K>>;
}

export interface ApiClientOptions {
  /** The instance's base URL, e.g. `https://hooks.example.com`. */
  readonly url: string;
  /** The bearer token, asked for on each call (a session refreshes it). */
  readonly token?: () => Promise<string | undefined>;
  /** Act on this tenant (an admin token): sent as `Briefkasten-Tenant` on a tenant's operations. */
  readonly tenant?: string;
  readonly fetch?: (request: Request) => Promise<Response>;
}

function text(value: unknown): string {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.map(text).join(",");
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The request an operation's input makes. */
export function requestFor(
  operation: Operation,
  input: Readonly<Record<string, unknown>>,
  base: string,
  tenant: string | undefined,
): Request {
  const parameters = pathParameters(operation.path);
  let path = operation.path;
  for (const name of parameters) {
    path = path.replace(`:${name}`, encodeURIComponent(text(input[name])));
  }
  const headers = new Headers();
  if (tenant !== undefined && operation.tenant) {
    headers.set(TENANT_HEADER, tenant);
  }
  const url = new URL(`${base.replace(/\/+$/, "")}${API_PREFIX}${path}`);
  const rest = Object.entries(input).filter(
    ([key, value]) => !parameters.includes(key) && value !== undefined,
  );
  if (inQuery(operation.method)) {
    for (const [key, value] of rest) {
      url.searchParams.set(key, text(value));
    }
    return new Request(url, { method: operation.method, headers });
  }
  headers.set("content-type", "application/json");
  return new Request(url, {
    method: operation.method,
    headers,
    body: JSON.stringify(Object.fromEntries(rest)),
  });
}

/** An HTTP client for every operation, against any instance. */
export function createApiClient(options: ApiClientOptions): ApiCaller {
  const send = options.fetch ?? ((request: Request): Promise<Response> => fetch(request));
  return {
    async call<K extends OperationId>(id: K, input: InputOf<K>): Promise<OutputOf<K>> {
      const operation: Operation = API[id];
      const parsed = operation.input.safeParse(input);
      if (!parsed.success) {
        throw new BriefkastenError("bad_request", `${id}: ${zodErrorSummary(parsed.error)}`);
      }
      const request = requestFor(operation, recordOf(parsed.data), options.url, options.tenant);
      const token = await options.token?.();
      if (token !== undefined) {
        request.headers.set("authorization", `Bearer ${token}`);
      }
      const response = await send(request);
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const device = DeviceError.safeParse(body);
        if (device.success) {
          throw new DeviceFlowError(device.data.error);
        }
        throw apiErrorOf(response.status, body);
      }
      const output = READERS[id].readOutput(body);
      if (!output.success) {
        throw new BriefkastenError(
          "bad_request",
          `${id}: the instance answered an unexpected shape: ${zodErrorSummary(output.error)}`,
        );
      }
      return output.data;
    },
  };
}
