import {
  defineBinding,
  type Adapter,
  type AdapterBinding,
  type AdapterContext,
  type AdapterInstance,
  type NewEvent,
  type NoOptions,
  type WebhookResult,
} from "briefkasten";
import { z } from "zod";
import { deliveries, samples } from "./samples";
import { signatureOf, signaturesEqual } from "./signature";
import {
  RESOURCES,
  deliverySchema,
  errorEventSchema,
  eventAlertEventSchema,
  events,
  issueEventSchema,
  metricAlertEventSchema,
  type SentryDelivery,
  type SentryResource,
} from "./sentry-schemas";

/**
 * The Sentry adapter: an internal integration's webhooks become events named
 * `<resource>.<action>` (`issue.created`, `error.created`, `event_alert.triggered`,
 * `metric_alert.critical`), each carrying the delivery as Sentry posted it.
 *
 * Verification is Sentry's own, as documented: HMAC-SHA256 of the **raw body** with the
 * integration's Client Secret, lowercase hex, in `Sentry-Hook-Signature`; anything else fails
 * closed. The resource is `Sentry-Hook-Resource`. Sentry also sends `Sentry-Hook-Timestamp`, but
 * the signature does not cover it, so it proves nothing about when the delivery was made and is
 * not checked: a delivery is as fresh as its signed body says. `Request-ID` identifies a delivery.
 */

const SIGNATURE_HEADER = "sentry-hook-signature";
const RESOURCE_HEADER = "sentry-hook-resource";

const ACCEPTED = 202;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;

/**
 * Sentry needs no options: the Client Secret of the internal integration (Settings → Developer
 * Settings → Custom Integrations) is the source's secret.
 */
export const sentryOptionsSchema = z.object({});
export type SentryOptions = NoOptions;

/** Whether a resource is one this adapter publishes (`installation`, `comment`, … are not). */
export function isResource(resource: string): resource is SentryResource {
  return Object.hasOwn(RESOURCES, resource);
}

/** Whether an action is one Sentry documents for the resource. */
export function isAction(resource: SentryResource, action: string): boolean {
  const actions: readonly string[] = RESOURCES[resource];
  return actions.includes(action);
}

/** The target of an issue: every event about one Sentry issue shares it. */
export function issueTarget(issue: string): string {
  return `issue:${issue}`;
}

/** The target of a metric alert: its rule, so `critical` and `resolved` of one rule share it. */
export function alertRuleTarget(rule: string): string {
  return `alert_rule:${rule}`;
}

/** Reads a resource's delivery into its event, or says which fields it got wrong. */
type Reader = (name: string, delivery: SentryDelivery) => NewEvent | z.ZodError;

function reader<T extends Record<string, unknown>>(
  schema: z.ZodType<T>,
  target: (body: T) => string,
): Reader {
  return (name, delivery) => {
    const parsed = schema.safeParse(delivery);
    return parsed.success
      ? { event: name, target: target(parsed.data), body: parsed.data }
      : parsed.error;
  };
}

const READERS: Readonly<Record<SentryResource, Reader>> = {
  issue: reader(issueEventSchema, (body) => issueTarget(body.data.issue.id)),
  error: reader(errorEventSchema, (body) => issueTarget(body.data.error.issue_id)),
  event_alert: reader(eventAlertEventSchema, (body) => issueTarget(body.data.event.issue_id)),
  metric_alert: reader(metricAlertEventSchema, (body) =>
    alertRuleTarget(body.data.metric_alert.alert_rule.id),
  ),
};

/**
 * The `<resource>.<action>` event of a delivery, its body the delivery as the resource's schema
 * reads it; or the schema's error.
 */
export function toSentryEvent(
  resource: SentryResource,
  delivery: SentryDelivery,
): NewEvent | z.ZodError {
  return READERS[resource](`${resource}.${delivery.action}`, delivery);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function refused(status: number, body: unknown): WebhookResult {
  return { response: json(body, status), events: [] };
}

function ignored(name: string): WebhookResult {
  // An event this adapter does not publish is not an error for Sentry to retry.
  return { response: json({ ignored: name }, ACCEPTED), events: [] };
}

/** The fields a rejected payload got wrong, path by path: no values, so no event text. */
function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** The delivery, or why it is not one. */
function deliveryOf(raw: Uint8Array): SentryDelivery | string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return "payload is not JSON";
  }
  const parsed = deliverySchema.safeParse(decoded);
  return parsed.success ? parsed.data : "payload is not a Sentry delivery";
}

/** One Sentry integration's webhooks, verified with its Client Secret. */
export function sentryInstance(secret: string): AdapterInstance {
  return {
    async handleWebhook(request: Request): Promise<WebhookResult> {
      const raw = new Uint8Array(await request.arrayBuffer());
      const signature = request.headers.get(SIGNATURE_HEADER);
      if (signature === null || !signaturesEqual(signatureOf(secret, raw), signature)) {
        return refused(UNAUTHORIZED, { error: "invalid signature" });
      }
      const resource = request.headers.get(RESOURCE_HEADER);
      if (resource === null || resource === "") {
        return refused(BAD_REQUEST, { error: "no Sentry-Hook-Resource header" });
      }
      const delivery = deliveryOf(raw);
      if (typeof delivery === "string") {
        return refused(BAD_REQUEST, { error: delivery });
      }
      const name = `${resource}.${delivery.action}`;
      if (!isResource(resource) || !isAction(resource, delivery.action)) {
        return ignored(name);
      }
      const event = toSentryEvent(resource, delivery);
      if (event instanceof z.ZodError) {
        // Name the fields, so a shape that changed upstream can be fixed; Sentry shows the 4xx.
        return refused(BAD_REQUEST, {
          error: `unreadable ${resource}`,
          at: issuesOf(event),
          keys: Object.keys(delivery.data),
        });
      }
      return { response: json({ ok: true }, ACCEPTED), events: [event] };
    },
  };
}

/** The `sentry` adapter's definition, which a JSON config names as `"adapter": "sentry"`. */
export const adapter: Adapter<SentryOptions> = {
  id: "sentry",
  name: "Sentry",
  samples,
  optionsSchema: sentryOptionsSchema,
  events,
  targetDescription:
    "a Sentry issue (issue:<issue id>) or metric alert rule (alert_rule:<rule id>)",
  create: (_options: SentryOptions, context: AdapterContext): AdapterInstance =>
    sentryInstance(context.secret),
};

/**
 * The `sentry` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { sentry: sentry({ secret: env("SENTRY_CLIENT_SECRET") }) }
 */
export const sentry = Object.assign(
  (
    input: SentryOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"sentry", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({ id: "sentry", events, options, secret, definition: adapter });
  },
  { events: deliveries },
);

/** The Sentry adapter's event tables, for a client's typed handlers. */
export type SentryEvents = typeof events;
