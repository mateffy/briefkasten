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
import { EVENT_PREFIX, alertBodySchema, events, type PostHogAlertBody } from "./posthog-schemas";
import { deliveries, samples } from "./samples";
import { keyOf, signatureOf, signedWith } from "./signature";

/**
 * The PostHog adapter: an error tracking alert (an issue created, reopened, resolved, …) becomes
 * an `error` event, addressed `<project>.<issue>`.
 *
 * PostHog's HTTP Webhook destination signs a request when it has a **Signing secret**, in one of
 * two formats. This adapter takes the default one, **Standard Webhooks**
 * (https://www.standardwebhooks.com), because it signs a timestamp too: `webhook-signature:
 * v1,<base64>` is HMAC-SHA256, keyed with the base64-decoded secret (`whsec_` prefix optional),
 * over `<webhook-id>.<webhook-timestamp>.<raw body>`; `webhook-timestamp` is in seconds, and a
 * delivery more than `DELIVERY_WINDOW_MS` away from now is refused, so a captured one cannot be
 * replayed later. A request with no signature, or none that matches, fails closed. The other
 * format (`X-Hub-Signature-256`, the body alone) signs no time, and is not accepted.
 */

const ID_HEADER = "webhook-id";
const TIMESTAMP_HEADER = "webhook-timestamp";
const SIGNATURE_HEADER = "webhook-signature";
const SECONDS = /^[0-9]+$/;
const MS_PER_SECOND = 1000;

const ACCEPTED = 202;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;

/** How far a delivery's `webhook-timestamp` may be from now, either way: the spec's tolerance. */
export const DELIVERY_WINDOW_MS = 5 * 60_000;

/**
 * PostHog needs no options: the destination's Signing secret is the source's secret, a Standard
 * Webhooks secret (`whsec_` and the base64 of at least 24 bytes). The gateway makes one in that
 * form when it makes a source's secret, to paste into PostHog.
 */
export const posthogOptionsSchema = z.object({});
export type PostHogOptions = NoOptions;

/** Whether `seconds` (a `webhook-timestamp`) is within `windowMs` of `now`. */
export function isFresh(seconds: string, now: number, windowMs: number): boolean {
  return SECONDS.test(seconds) && Math.abs(now - Number(seconds) * MS_PER_SECOND) <= windowMs;
}

/** The action of an error tracking event (`$error_tracking_issue_reopened` → `reopened`). */
export function actionOf(event: string): string | undefined {
  const action = event.startsWith(EVENT_PREFIX) ? event.slice(EVENT_PREFIX.length) : "";
  return /^[a-z][a-z_]*$/.test(action) ? action : undefined;
}

/**
 * The target of an issue: its project and its id. A client may treat it as the issue's key:
 * fabrik's PostHog tracker keys an error the same way (`errorKey` in `fabrik-plugin-posthog`),
 * and its gateway plugin reads the target as that key.
 */
export function targetOf(project: string, issue: string): string {
  return `${project}.${issue}`;
}

/** The `error` event of an alert the schema accepted. */
export function toErrorEvent(
  action: string,
  alert: PostHogAlertBody,
  delivery: string,
  at: string,
): NewEvent {
  return {
    event: "error",
    target: targetOf(alert.project, alert.issue),
    body: {
      action,
      project: alert.project,
      issue: alert.issue,
      ...(alert.title === undefined ? {} : { title: alert.title }),
      ...(alert.status === undefined ? {} : { status: alert.status }),
      ...(alert.fingerprint === undefined ? {} : { fingerprint: alert.fingerprint }),
      delivery,
      at,
    },
  };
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

/** The fields a rejected body got wrong, path by path: no values. */
function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** The headers a signed delivery carries, or none when one is missing. */
function signedHeaders(
  request: Request,
): { readonly id: string; readonly timestamp: string; readonly signature: string } | undefined {
  const id = request.headers.get(ID_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  const signature = request.headers.get(SIGNATURE_HEADER);
  return id === null || id === "" || timestamp === null || signature === null
    ? undefined
    : { id, timestamp, signature };
}

/** One PostHog destination, verified with its signing secret. */
export function posthogInstance(
  secret: string,
  now: () => number = (): number => Date.now(),
): AdapterInstance {
  // A secret that is not a Standard Webhooks one has no key, and verifies nothing.
  const key = keyOf(secret);
  return {
    async handleWebhook(request: Request): Promise<WebhookResult> {
      const raw = new Uint8Array(await request.arrayBuffer());
      const signed = signedHeaders(request);
      if (
        key === undefined ||
        signed === undefined ||
        !signedWith(signed.signature, signatureOf(key, signed.id, signed.timestamp, raw))
      ) {
        return refused(UNAUTHORIZED, { error: "invalid signature" });
      }
      if (!isFresh(signed.timestamp, now(), DELIVERY_WINDOW_MS)) {
        // A captured delivery replayed later must not count as news.
        return refused(UNAUTHORIZED, { error: "stale delivery" });
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return refused(BAD_REQUEST, { error: "payload is not JSON" });
      }
      const event = z.object({ event: z.string() }).safeParse(decoded);
      const action = event.success ? actionOf(event.data.event) : undefined;
      if (action === undefined) {
        // PostHog's "Test function", or a destination on another event: nothing to retry.
        return {
          response: json({ ignored: event.success ? event.data.event : "unknown" }, ACCEPTED),
          events: [],
        };
      }
      const alert = alertBodySchema.safeParse(decoded);
      if (!alert.success) {
        // Name the fields, so a JSON Body that differs from docs/posthog.md's can be fixed.
        return refused(BAD_REQUEST, { error: "unreadable alert", at: issuesOf(alert.error) });
      }
      const at = new Date(Number(signed.timestamp) * MS_PER_SECOND).toISOString();
      return {
        response: json({ ok: true }, ACCEPTED),
        events: [toErrorEvent(action, alert.data, signed.id, at)],
      };
    },
  };
}

/** The `posthog` adapter's definition, which a JSON config names as `"adapter": "posthog"`. */
export const adapter: Adapter<PostHogOptions> = {
  id: "posthog",
  name: "PostHog",
  samples,
  optionsSchema: posthogOptionsSchema,
  events,
  targetDescription: "a PostHog error tracking issue: <project id>.<issue id>",
  create: (_options: PostHogOptions, context: AdapterContext): AdapterInstance =>
    posthogInstance(context.secret),
};

/**
 * The `posthog` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { posthog: posthog({ secret: env("POSTHOG_WEBHOOK_SECRET") }) }
 */
export const posthog = Object.assign(
  (
    input: PostHogOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"posthog", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({ id: "posthog", events, options, secret, definition: adapter });
  },
  { events: deliveries },
);

/** The PostHog adapter's event tables, for a client's typed handlers. */
export type PostHogEvents = typeof events;
