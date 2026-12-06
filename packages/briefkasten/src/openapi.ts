import { z } from "zod";
import { API_PREFIX, inQuery, operations, pathParameters, type Operation } from "./api";
import { TENANT_HEADER } from "./api-operation";
import { ERROR_STATUS } from "./errors";
import { recordOf } from "./object";

/** The OpenAPI 3.1 document of the management API, made from the operations' definitions. */

const ApiErrorBody = z.object({
  error: z.object({ code: z.enum(Object.keys(ERROR_STATUS)), message: z.string() }),
});

function schemaOf(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" });
  return rest;
}

function openApiPath(path: string): string {
  return path.replaceAll(/:(\w+)/g, "{$1}");
}

function parametersOf(operation: Operation): readonly Record<string, unknown>[] {
  const input = schemaOf(operation.input, "input");
  const properties = recordOf(input["properties"]);
  const required: unknown = input["required"];
  const needed = new Set(Array.isArray(required) ? required.map(String) : []);
  const inPath = pathParameters(operation.path);
  const names = [
    ...new Set([...inPath, ...(inQuery(operation.method) ? Object.keys(properties) : [])]),
  ];
  return names.map((name) => ({
    name,
    in: inPath.includes(name) ? "path" : "query",
    required: inPath.includes(name) || needed.has(name),
    schema: properties[name],
  }));
}

function bodyOf(operation: Operation): Record<string, unknown> | undefined {
  if (inQuery(operation.method)) {
    return undefined;
  }
  const input = schemaOf(operation.input, "input");
  const properties = recordOf(input["properties"]);
  const inPath = pathParameters(operation.path);
  const required: unknown = input["required"];
  const body = {
    ...input,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([name]) => !inPath.includes(name)),
    ),
    ...(Array.isArray(required)
      ? { required: required.filter((name) => !inPath.includes(String(name))) }
      : {}),
  };
  return { required: true, content: { "application/json": { schema: body } } };
}

function entryOf(operation: Operation): Record<string, unknown> {
  const body = bodyOf(operation);
  return {
    operationId: operation.id,
    summary: operation.summary,
    tags: [operation.id.split(".")[0]],
    ...(operation.access === "public" ? { security: [] } : {}),
    parameters: [
      ...parametersOf(operation),
      // An admin token names the tenant it acts on; a tenant's own token names it itself.
      ...(operation.tenant
        ? [
            {
              name: TENANT_HEADER,
              in: "header",
              required: false,
              description: "The tenant an admin token acts on",
              schema: { type: "string" },
            },
          ]
        : []),
    ],
    ...(body === undefined ? {} : { requestBody: body }),
    responses: {
      "200": {
        description: "OK",
        content: { "application/json": { schema: schemaOf(operation.output, "output") } },
      },
      default: {
        description: "A refusal: `error.code` says why",
        content: { "application/json": { schema: schemaOf(ApiErrorBody, "output") } },
      },
    },
  };
}

export function openApiDocument(version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of operations()) {
    const key = `${API_PREFIX}${openApiPath(operation.path)}`;
    paths[key] = { ...paths[key], [operation.method.toLowerCase()]: entryOf(operation) };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "briefkasten management API",
      version,
      description:
        "Every briefkasten instance serves this API. The event stream (`GET /api/v1/stream`, SSE or WebSocket) is described in docs/briefkasten-protocol.md.",
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    },
    security: [{ bearer: [] }],
    paths,
  };
}
