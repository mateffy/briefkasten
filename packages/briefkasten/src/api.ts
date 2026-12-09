import { z } from "zod";
import { DEFAULT_DELIVERY, DEFAULT_PROJECT, DeliveryPolicy, Endpoint, Name, Route } from "./model";
import { PUSH_DELIVERY } from "./endpoint";
import { secretBytes } from "./standard-webhooks";
import { DEFAULT_GRACE_SECONDS, MAX_GRACE_SECONDS, MIN_SECRET_LENGTH } from "./secrets";
import { AUTH_API } from "./api-auth";
import { DELIVERY_API } from "./api-delivery";
import { TENANTS_API } from "./api-tenants";
import { op, type Method, type Operation } from "./api-operation";
import {
  AdapterView,
  Deleted,
  ManagementScope,
  Options,
  UsageQuery,
  EventDetail,
  EventSummary,
  EventsPage,
  ProjectView,
  SourceView,
  SourceWithSecret,
  SubscriberUpdated,
  TokenView,
  TokenWithSecret,
  UsageView,
} from "./api-shapes";

/**
 * The management API, described once. Every instance serves it under `/api/v1`; the OpenAPI
 * document, the HTTP client, the CLI's targets and the MCP server's tools are all made from these
 * definitions, so a person, a script and an agent manage briefkasten the same way.
 *
 * An operation's input is one object: the path's parameters, then the query (GET, DELETE) or the
 * JSON body (everything else). A `tenant` operation acts on one tenant: a tenant's token acts on
 * its own, and an admin token names the tenant in the `Briefkasten-Tenant` header, which is how a
 * control plane reads a tenant's events and runs its tests (docs/briefkasten-protocol.md).
 */

export * from "./api-operation";
export * from "./api-shapes";

// ── Operations ────────────────────────────────────────────────────────────

/** A push endpoint as a subscriber is made with it: its URL, and its secret when not made here. */
const EndpointInput = z.object({
  url: Endpoint.shape.url,
  secret: z
    .string()
    .refine((secret) => secret.startsWith("whsec_") && secretBytes(secret) !== undefined, {
      message: "a Standard Webhooks secret: whsec_ and at least 24 bytes, base64",
    })
    .optional()
    .describe("Its whsec_ secret (default: a new one, answered once)"),
});

/** The project an operation acts on: the tenant's default project when none is given. */
const project = {
  project: Name.default(DEFAULT_PROJECT).describe(
    `The project (default: ${DEFAULT_PROJECT}, which every tenant has)`,
  ),
};

export const API = {
  ...AUTH_API,
  "projects.list": op({
    id: "projects.list",
    method: "GET",
    path: "/projects",
    summary: "List the projects",
    access: "manage",
    tenant: true,
    input: z.object({}),
    output: z.object({ projects: z.array(ProjectView) }),
  }),
  "projects.create": op({
    id: "projects.create",
    method: "POST",
    path: "/projects",
    summary: "Create a project",
    access: "manage",
    tenant: true,
    input: z.object({ name: Name }),
    output: z.object({ name: Name }),
  }),
  "projects.delete": op({
    id: "projects.delete",
    method: "DELETE",
    path: "/projects/:project",
    summary: "Delete a project and its sources",
    access: "manage",
    tenant: true,
    input: z.object(project),
    output: Deleted,
  }),
  "sources.list": op({
    id: "sources.list",
    method: "GET",
    path: "/projects/:project/sources",
    summary: "List a project's sources with their hook URLs",
    access: "manage",
    tenant: true,
    input: z.object(project),
    output: z.object({ sources: z.array(SourceView) }),
  }),
  "sources.create": op({
    id: "sources.create",
    method: "POST",
    path: "/projects/:project/sources",
    summary: "Add a source; answers its hook URL and its secret, once",
    access: "manage",
    tenant: true,
    input: z.object({
      ...project,
      name: Name.optional().describe("Default: the adapter's id"),
      adapter: z.string().min(1),
      options: Options.optional(),
      secret: z
        .string()
        .min(MIN_SECRET_LENGTH)
        .optional()
        .describe(
          "A secret the provider made (Linear's), or your own; generated in the adapter's format when left out",
        ),
    }),
    output: SourceWithSecret,
  }),
  "sources.update": op({
    id: "sources.update",
    method: "PATCH",
    path: "/projects/:project/sources/:source",
    summary:
      "Change a source's options, or rotate its secret: the old ones keep verifying for the grace window",
    access: "manage",
    tenant: true,
    input: z.object({
      ...project,
      source: Name,
      options: Options.optional(),
      rotateSecret: z.boolean().optional().describe("Generate a new secret and answer it once"),
      secret: z
        .string()
        .min(MIN_SECRET_LENGTH)
        .optional()
        .describe("A new secret the provider made, or your own"),
      graceSeconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_GRACE_SECONDS)
        .optional()
        .describe(
          `How long the old secrets keep verifying after a rotation (default ${DEFAULT_GRACE_SECONDS}; 0 drops them now)`,
        ),
    }),
    output: SourceView.extend({
      secret: z.string().nullable().describe("The new secret when rotated, shown only now"),
    }),
  }),
  "sources.delete": op({
    id: "sources.delete",
    method: "DELETE",
    path: "/projects/:project/sources/:source",
    summary: "Remove a source",
    access: "manage",
    tenant: true,
    input: z.object({ ...project, source: Name }),
    output: Deleted,
  }),
  "sources.test": op({
    id: "sources.test",
    method: "POST",
    path: "/projects/:project/sources/:source/test",
    summary: "Send a sample delivery through a source, marked as a test",
    access: "manage",
    tenant: true,
    input: z.object({
      ...project,
      source: Name,
      event: z
        .string()
        .min(1)
        .optional()
        .describe("A sample's event (see adapters.list); default the adapter's first"),
    }),
    output: z.object({ event: EventSummary }),
  }),
  "adapters.list": op({
    id: "adapters.list",
    method: "GET",
    path: "/adapters",
    summary:
      "The adapters a source can use: their docs, setup steps, secret, inputs (JSON Schema), events and samples",
    access: "any",
    tenant: false,
    input: z.object({}),
    output: z.object({ adapters: z.array(AdapterView) }),
  }),
  "routes.get": op({
    id: "routes.get",
    method: "GET",
    path: "/projects/:project/routes",
    summary: "A project's routes: which subscribers get which events",
    access: "manage",
    tenant: true,
    input: z.object(project),
    output: z.object({ routes: z.array(Route) }),
  }),
  "routes.put": op({
    id: "routes.put",
    method: "PUT",
    path: "/projects/:project/routes",
    summary: "Replace a project's routes (none: every subscriber gets every event)",
    access: "manage",
    tenant: true,
    input: z.object({ ...project, routes: z.array(Route) }),
    output: z.object({ routes: z.array(Route) }),
  }),
  "tokens.list": op({
    id: "tokens.list",
    method: "GET",
    path: "/tokens",
    summary: "List the management and subscriber tokens",
    access: "manage",
    tenant: true,
    input: z.object({ kind: z.enum(["management", "subscriber"]).optional() }),
    output: z.object({ tokens: z.array(TokenView) }),
  }),
  "tokens.create": op({
    id: "tokens.create",
    method: "POST",
    path: "/tokens",
    summary: "Create a token; answers it once",
    access: "manage",
    tenant: true,
    input: z
      .object({
        kind: z.enum(["management", "subscriber"]),
        name: Name,
        project: Name.nullable().optional().describe("A subscriber's one project (default: all)"),
        filters: z
          .array(z.string().min(1).max(200))
          .max(50)
          .optional()
          .describe("A subscriber's address globs (default: everything in its scope)"),
        scopes: z
          .array(ManagementScope)
          .min(1)
          .optional()
          .describe("A management token's scopes (default: read)"),
        delivery: DeliveryPolicy.optional().describe(
          `A subscriber's delivery policy (default: ${JSON.stringify(DEFAULT_DELIVERY)}; with an endpoint, ${JSON.stringify(PUSH_DELIVERY)})`,
        ),
        endpoint: EndpointInput.optional().describe(
          "A push subscriber's endpoint: the gateway POSTs its events there, signed per Standard Webhooks",
        ),
      })
      .refine(
        (input) =>
          input.kind === "subscriber" ||
          (input.project == null &&
            input.filters === undefined &&
            input.delivery === undefined &&
            input.endpoint === undefined),
        "a management token has no project, filters, delivery or endpoint",
      )
      .refine(
        (input) => input.kind === "management" || input.scopes === undefined,
        "a subscriber token has no scopes",
      ),
    output: TokenWithSecret,
  }),
  "tokens.update": op({
    id: "tokens.update",
    method: "PATCH",
    path: "/tokens/:id",
    summary:
      "Change a subscriber: its delivery policy (mode, strategy, prefetch, receipts), and its push endpoint (set, change the URL, rotate the secret, remove)",
    access: "manage",
    tenant: true,
    input: z
      .object({
        id: z.string().min(1),
        delivery: DeliveryPolicy.optional(),
        endpoint: z
          .object({ url: Endpoint.shape.url })
          .nullable()
          .optional()
          .describe(
            "The endpoint's URL (a subscriber without one gets one, with a new secret), or null to remove it",
          ),
        rotateSecret: z
          .boolean()
          .optional()
          .describe("Give the endpoint a new whsec_ secret, answered once"),
        graceSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_GRACE_SECONDS)
          .optional()
          .describe(
            `How long the old secrets keep signing after a rotation (default ${DEFAULT_GRACE_SECONDS})`,
          ),
      })
      .refine(
        (input) =>
          input.delivery !== undefined ||
          input.endpoint !== undefined ||
          input.rotateSecret === true,
        "give delivery, endpoint or rotateSecret",
      ),
    output: SubscriberUpdated,
  }),
  "tokens.delete": op({
    id: "tokens.delete",
    method: "DELETE",
    path: "/tokens/:id",
    summary: "Revoke a token",
    access: "manage",
    tenant: true,
    input: z.object({ id: z.string().min(1) }),
    output: Deleted,
  }),
  "events.list": op({
    id: "events.list",
    method: "GET",
    path: "/events",
    summary: "Event history, newest first",
    access: "manage",
    tenant: true,
    input: z.object({
      project: Name.optional(),
      source: Name.optional(),
      event: z.string().min(1).optional(),
      since: z.string().min(1).optional(),
      before: z.string().min(1).optional(),
      verified: z.enum(["true", "false"]).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: EventsPage,
  }),
  "events.get": op({
    id: "events.get",
    method: "GET",
    path: "/events/:id",
    summary: "One event with its body, headers and deliveries",
    access: "manage",
    tenant: true,
    input: z.object({ id: z.string().min(1) }),
    output: EventDetail,
  }),
  "events.redeliver": op({
    id: "events.redeliver",
    method: "POST",
    path: "/events/:id/redeliver",
    summary:
      "Send an event again (to every subscriber, or one): to every connection in mode all, to one instance in mode one; `queued` counts the instances it went to now",
    access: "manage",
    tenant: true,
    input: z.object({ id: z.string().min(1), subscriber: Name.optional() }),
    output: z.object({ queued: z.number().int().nonnegative() }),
  }),
  ...DELIVERY_API,
  "events.emit": op({
    id: "events.emit",
    method: "POST",
    path: "/projects/:project/events",
    summary: "Publish an event as if a source had received it",
    access: "manage",
    tenant: true,
    input: z.object({
      ...project,
      source: Name,
      event: z.string().min(1),
      target: z.string().min(1),
      body: z.record(z.string(), z.unknown()).optional(),
    }),
    output: z.object({ id: z.string() }),
  }),
  usage: op({
    id: "usage",
    method: "GET",
    path: "/usage",
    summary: "Counted usage between two times, grouped",
    access: "manage",
    tenant: true,
    input: UsageQuery,
    output: UsageView,
  }),
  ...TENANTS_API,
} as const;

export type Api = typeof API;
export type OperationId = keyof Api;
export type InputOf<K extends OperationId> = z.input<Api[K]["input"]>;
export type OutputOf<K extends OperationId> = z.output<Api[K]["output"]>;
/** An input after parsing: defaults applied, numbers coerced. */
export type ParsedInputOf<K extends OperationId> = z.output<Api[K]["input"]>;

/**
 * The operations' parsers as a mapped type over their ids, so code generic in the id (`call<K>`)
 * gets `OutputOf<K>` back rather than the union of every operation's answer.
 */
export type Readers = {
  readonly [K in OperationId]: {
    readInput(data: unknown): z.ZodSafeParseResult<ParsedInputOf<K>>;
    readOutput(data: unknown): z.ZodSafeParseResult<OutputOf<K>>;
  };
};
export const READERS: Readers = API;

/** Every operation, in the order the API lists them. */
export function operations(): readonly Operation[] {
  return Object.values(API);
}

/** The names of a path's parameters: `/projects/:project` has `project`. */
export function pathParameters(path: string): readonly string[] {
  return path
    .split("/")
    .filter((segment) => segment.startsWith(":"))
    .map((segment) => segment.slice(1));
}

/** Whether the input travels in the query (GET, DELETE) rather than a JSON body. */
export function inQuery(method: Method): boolean {
  return method === "GET" || method === "DELETE";
}
