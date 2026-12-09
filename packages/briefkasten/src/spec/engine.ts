import type { z } from "zod";
import type { AdapterInstance, DeliveryContext, NewEvent, WebhookResult } from "../adapter";
import { compileFilter } from "../glob";
import { recordOf } from "../object";
import { encode, hmac, keyBytes } from "./codec";
import { jwksCache, type JwksCache } from "./jwt";
import { DEFAULT_DEDUPE_SECONDS, type Challenge, type GenericSpec } from "./schema";
import {
  atPath,
  jsonText,
  render,
  renderJson,
  textOf,
  valueOfTemplate,
  type Scope,
} from "./template";
import { endpointChallenge, standardId, toleranceOf } from "./standard";
import { verifyDelivery, type Verified } from "./verify";

/**
 * The engine: a delivery, through a spec, to an answer and the events to publish. In order:
 * challenges are answered; the delivery is verified; its body is read; required values, the
 * delivery's shape and its timestamp are checked; then each item (the body, or each one a split
 * finds) is named, filtered, checked against its event's schema, addressed, projected and
 * renamed, and a preset's code may refine it.
 */

const HTTP_BAD_REQUEST = 400;
const HTTP_METHOD_NOT_ALLOWED = 405;
const MS_PER_SECOND = 1000;

/** What a spec cannot say as data: the shapes a delivery and its events must have. */
export interface Checks {
  /** The delivery as a whole: one that fails is refused, `payload is not a <name> delivery`. */
  readonly delivery?: z.ZodType;
  /**
   * The schema of an event's payload, by the provider's event name (a glob); the first that
   * matches is used. One that fails is refused, `unreadable <label>`, naming the fields; what it
   * parses to is what the rest reads.
   */
  readonly payloads?: readonly {
    readonly match: string;
    readonly label: string;
    readonly schema: z.ZodType;
  }[];
}

/** What a preset's code sees of a delivery besides the event made from it. */
export interface RefineContext {
  readonly headers: Headers;
  /** The parsed body. */
  readonly json: unknown;
  /** The item of a split, else the body. */
  readonly item: unknown;
  /** The verified timestamp, epoch ms. */
  readonly timestamp: number | undefined;
  readonly now: number;
}

/** What a preset's code makes of an event: events, nothing (and why), or a refusal. */
export type Refined =
  | readonly NewEvent[]
  | { readonly ignored: string }
  | { readonly refused: number; readonly body: Readonly<Record<string, unknown>> };

export type Refine = (event: NewEvent, context: RefineContext) => Refined | Promise<Refined>;

export interface EngineOptions {
  /** The provider's name, for refusals (`payload is not a Sentry delivery`). */
  readonly name: string;
  readonly spec: GenericSpec;
  /** The source's live secrets, newest first. */
  readonly secrets: readonly string[];
  /** The values the user entered (`{input:…}`). */
  readonly inputs: Readonly<Record<string, string>>;
  readonly checks?: Checks;
  readonly refine?: Refine;
  readonly now?: () => number;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly jwks?: JwksCache;
}

const SHARED_JWKS = jwksCache();

function json(status: number, value: unknown, contentType = "application/json"): Response {
  return new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status,
    headers: { "content-type": contentType },
  });
}

function answer(status: number, value: unknown): WebhookResult {
  return { response: json(status, value), events: [] };
}

/** The body as read: JSON (a form's fields, or its JSON field), or why it cannot be. */
function readBody(
  spec: GenericSpec,
  headers: Headers,
  body: Uint8Array,
): { readonly json: unknown; readonly form: URLSearchParams | undefined; readonly error?: string } {
  const text = new TextDecoder().decode(body);
  const types = spec.accepts.contentTypes;
  const formType = (headers.get("content-type") ?? "").includes(
    "application/x-www-form-urlencoded",
  );
  if (types.includes("form") && (formType || !types.includes("json"))) {
    const form = new URLSearchParams(text);
    const field = spec.accepts.formJsonField;
    if (field === undefined) {
      return { json: Object.fromEntries(form), form };
    }
    try {
      return { json: JSON.parse(form.get(field) ?? ""), form };
    } catch {
      return { json: undefined, form, error: `the form field ${field} is not JSON` };
    }
  }
  if (types.includes("json")) {
    try {
      return { json: text.trim() === "" ? {} : JSON.parse(text), form: undefined };
    } catch {
      return types.includes("text")
        ? { json: undefined, form: undefined }
        : { json: undefined, form: undefined, error: "payload is not JSON" };
    }
  }
  return { json: undefined, form: undefined };
}

/** What is published of a value when the spec keeps it raw. */
function publishedOf(value: unknown, body: Uint8Array): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? recordOf(value)
    : { text: new TextDecoder().decode(body) };
}

function matches(glob: string, name: string): boolean {
  return compileFilter(glob).test(name);
}

/** Whether a value is there as text (not empty), and is `expected` when that is given. */
function equal(value: unknown, expected: string | undefined): boolean {
  const text = textOf(value);
  return text !== undefined && (expected === undefined || text === expected);
}

/** Whether a request is this challenge. */
function isChallenge(challenge: Challenge, request: Request, scope: Scope): boolean {
  const { when } = challenge;
  return (
    (when.method === undefined || request.method === when.method) &&
    (when.header === undefined || equal(scope.headers.get(when.header.name), when.header.equals)) &&
    (when.query === undefined || equal(scope.query.get(when.query.name), when.query.equals)) &&
    (when.json === undefined || equal(atPath(scope.json, when.json.path), when.json.equals))
  );
}

async function challengeAnswer(challenge: Challenge, scope: Scope): Promise<Response> {
  const { respond } = challenge;
  const headers: Record<string, string> = { "content-type": respond.contentType };
  for (const [name, template] of Object.entries(respond.headers)) {
    headers[name] = (await render(template, scope)) ?? "";
  }
  const rendered = respond.body === undefined ? undefined : await renderJson(respond.body, scope);
  const body =
    rendered === undefined
      ? null
      : respond.contentType.includes("json")
        ? JSON.stringify(rendered)
        : jsonText(rendered);
  return new Response(body, { status: respond.status, headers });
}

/** The fields a schema found wrong, path by path: no values, so no payload text. */
function issuesOf(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** The fields of the top-level object the first wrong field is nested in, to name what came. */
function keysAround(error: z.ZodError, value: unknown): string[] | undefined {
  const [head, next] = error.issues.slice(0, 1).flatMap((issue) => issue.path);
  const around =
    head === undefined || next === undefined ? undefined : atPath(value, `["${String(head)}"]`);
  return typeof around === "object" && around !== null ? Object.keys(around) : undefined;
}

function renamed(spec: GenericSpec, name: string): string {
  const { rename } = spec.event;
  const exact = Object.hasOwn(rename, name) ? rename[name] : undefined;
  return exact ?? Object.entries(rename).find(([glob]) => matches(glob, name))?.[1] ?? name;
}

type ItemOutcome =
  | { readonly kind: "events"; readonly events: readonly NewEvent[] }
  | { readonly kind: "ignored"; readonly reason: string }
  | { readonly kind: "refused"; readonly result: WebhookResult };

export class SpecInstance implements AdapterInstance {
  private readonly now: () => number;
  private readonly fetch: (request: Request) => Promise<Response>;

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? fetch;
  }

  async handleWebhook(request: Request, delivery: DeliveryContext): Promise<WebhookResult> {
    const { spec } = this.options;
    const body = new Uint8Array(await request.arrayBuffer());
    const read = readBody(spec, request.headers, body);
    const now = this.now();
    const base: Scope = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      query: new URL(request.url).searchParams,
      body,
      json: read.json,
      form: read.form,
      rest: delivery.rest,
      pairs: new Map(),
      item: undefined,
      inputs: this.options.inputs,
      timestamp: undefined,
      hmac: undefined,
    };
    const verify = (): Promise<Verified> =>
      verifyDelivery(spec.verify, {
        scope: base,
        secrets: this.options.secrets,
        fetch: this.fetch,
        jwks: this.options.jwks ?? SHARED_JWKS,
        now,
      });
    const challenge = spec.challenges.find((each) => isChallenge(each, request, base));
    if (challenge !== undefined) {
      return this.challenge(challenge, base, verify);
    }
    const endpointCheck = await endpointChallenge(spec.verify, base, this.options.secrets);
    if (endpointCheck !== undefined) {
      return endpointCheck === "unanswerable"
        ? this.rejected("no key to answer the challenge with")
        : { response: endpointCheck, events: [] };
    }
    if (!spec.accepts.methods.some((method) => method === request.method)) {
      return answer(HTTP_METHOD_NOT_ALLOWED, { error: `${request.method} is not accepted here` });
    }
    const verified = await verify();
    if (!verified.ok) {
      return this.rejected(this.authError());
    }
    if (read.error !== undefined) {
      return answer(HTTP_BAD_REQUEST, { error: read.error });
    }
    const scope = { ...base, ...this.signedScope(verified) };
    for (const required of spec.require) {
      if ((await render(required.value, scope)) === undefined) {
        return answer(HTTP_BAD_REQUEST, { error: required.error });
      }
    }
    const shape = this.options.checks?.delivery;
    if (shape !== undefined && !shape.safeParse(scope.json).success) {
      return answer(HTTP_BAD_REQUEST, { error: `payload is not a ${this.options.name} delivery` });
    }
    const timestamp = this.freshness(verified, now);
    if (timestamp === "stale") {
      return this.rejected("stale delivery");
    }
    return this.publish({ ...scope, timestamp }, now);
  }

  private authError(): string {
    const { scheme } = this.options.spec.verify;
    return scheme === "token" || scheme === "basic" || scheme === "jwt"
      ? "unauthorized"
      : "invalid signature";
  }

  private rejected(error: string): WebhookResult {
    return answer(this.options.spec.respond.rejectedStatus, { error });
  }

  private async challenge(
    challenge: Challenge,
    scope: Scope,
    verify: () => Promise<Verified>,
  ): Promise<WebhookResult> {
    let answered = scope;
    if (challenge.verified) {
      const verified = await verify();
      if (!verified.ok) {
        return this.rejected(this.authError());
      }
      answered = { ...scope, ...this.signedScope(verified) };
    }
    if (challenge.check !== undefined) {
      const value = await render(challenge.check.value, answered);
      const expected = await render(challenge.check.equals, answered);
      if (value === undefined || value !== expected) {
        return this.rejected("the challenge does not match");
      }
    }
    return { response: await challengeAnswer(challenge, answered), events: [] };
  }

  /** What verification adds to the scope: the timestamp and the HMAC with the secret that verified. */
  private signedScope(
    verified: Extract<Verified, { ok: true }>,
  ): Pick<Scope, "hmac" | "timestamp"> {
    const { verify } = this.options.spec;
    const key =
      verify.scheme === "hmac" && verified.secret !== undefined
        ? keyBytes(verified.secret, verify.key)
        : undefined;
    return {
      timestamp: typeof verified.timestamp === "number" ? verified.timestamp : undefined,
      hmac:
        verify.scheme === "hmac" && key !== undefined
          ? async (message) => encode(await hmac(verify.algorithm, key, message), verify.encoding)
          : undefined,
    };
  }

  /** The verified timestamp when it is fresh; `stale` when it is not, or does not read. */
  private freshness(
    verified: Extract<Verified, { ok: true }>,
    now: number,
  ): number | undefined | "stale" {
    const { verify } = this.options.spec;
    const tolerance = toleranceOf(verify);
    if (verified.timestamp === "none") {
      return undefined;
    }
    if (verified.timestamp === "invalid" || tolerance === undefined) {
      return "stale";
    }
    return Math.abs(now - verified.timestamp) <= tolerance * MS_PER_SECOND
      ? verified.timestamp
      : "stale";
  }

  private async publish(scope: Scope, now: number): Promise<WebhookResult> {
    const { spec } = this.options;
    const items: readonly unknown[] =
      spec.split === undefined ? [undefined] : this.itemsOf(atPath(scope.json, spec.split.json));
    const events: NewEvent[] = [];
    const ignored: string[] = [];
    for (const item of items) {
      const outcome = await this.item({ ...scope, item }, now);
      if (outcome.kind === "refused") {
        return outcome.result;
      }
      if (outcome.kind === "ignored") {
        ignored.push(outcome.reason);
      } else {
        events.push(...outcome.events);
      }
    }
    const [reason] = ignored;
    if (events.length === 0 && reason !== undefined) {
      const { status, fields } = spec.respond.ignored;
      return answer(status, { ...fields, ignored: reason });
    }
    const { accepted } = spec.respond;
    const rendered = await renderJson(accepted.body, scope);
    return { response: json(accepted.status, rendered, accepted.contentType), events };
  }

  private itemsOf(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [];
  }

  private async item(given: Scope, now: number): Promise<ItemOutcome> {
    const { spec, checks } = this.options;
    const split = spec.split !== undefined;
    const name = (await render(spec.event.template, given)) ?? spec.event.default;
    const { only, ignore } = spec.filter;
    if (
      ignore.some((glob) => matches(glob, name)) ||
      (only !== undefined && !only.some((glob) => matches(glob, name)))
    ) {
      return { kind: "ignored", reason: name };
    }
    let scope = given;
    const payload = checks?.payloads?.find((each) => matches(each.match, name));
    if (payload !== undefined) {
      const value = split ? scope.item : scope.json;
      const parsed = payload.schema.safeParse(value);
      if (!parsed.success) {
        const keys = keysAround(parsed.error, value);
        return {
          kind: "refused",
          result: answer(HTTP_BAD_REQUEST, {
            error: `unreadable ${payload.label}`,
            at: issuesOf(parsed.error),
            ...(keys === undefined ? {} : { keys }),
          }),
        };
      }
      scope = split ? { ...scope, item: parsed.data } : { ...scope, json: parsed.data };
    }
    const byEvent = Object.entries(spec.target.byEvent).find(([glob]) => matches(glob, name));
    const target =
      (await render(byEvent?.[1] ?? spec.target.template, scope)) ?? spec.target.default;
    const event: NewEvent = {
      event: renamed(spec, name),
      target,
      body: await this.bodyOf(scope, split),
      ...(await this.dedupeOf(scope)),
    };
    const refine = this.options.refine;
    if (refine === undefined) {
      return { kind: "events", events: [event] };
    }
    const refined = await refine(event, {
      headers: scope.headers,
      json: scope.json,
      item: split ? scope.item : scope.json,
      timestamp: scope.timestamp,
      now,
    });
    if ("ignored" in refined) {
      return { kind: "ignored", reason: refined.ignored };
    }
    if ("refused" in refined) {
      return { kind: "refused", result: answer(refined.refused, refined.body) };
    }
    return { kind: "events", events: refined };
  }

  private async bodyOf(scope: Scope, split: boolean): Promise<Record<string, unknown>> {
    const { body } = this.options.spec;
    if (body.mode === "raw") {
      return publishedOf(split ? scope.item : scope.json, scope.body);
    }
    const out: Record<string, unknown> = {};
    for (const [field, source] of Object.entries(body.fields)) {
      const template = typeof source === "string" ? source : source.template;
      const value = await valueOfTemplate(template, scope);
      if (value !== undefined) {
        const prefix = typeof source === "string" ? "" : source.dropPrefix;
        out[field] =
          typeof value === "string" && value.startsWith(prefix)
            ? value.slice(prefix.length)
            : value;
      }
    }
    return out;
  }

  /** The delivery id: the spec's, else Standard Webhooks' own, so a replay is not published. */
  private async dedupeOf(scope: Scope): Promise<Pick<NewEvent, "dedupe">> {
    const { dedupe, verify } = this.options.spec;
    const id =
      dedupe === undefined ? standardId(verify, scope.headers) : await render(dedupe.id, scope);
    return id === undefined
      ? {}
      : { dedupe: { id, ttlSeconds: dedupe?.ttlSeconds ?? DEFAULT_DEDUPE_SECONDS } };
  }
}
