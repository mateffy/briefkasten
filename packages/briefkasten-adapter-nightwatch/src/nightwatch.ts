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
  ACTIONS,
  deliverySchema,
  events,
  issuePayloadSchema,
  type NightwatchAction,
  type NightwatchDelivery,
  type NightwatchIssuePayload,
} from "./nightwatch-schemas";

/**
 * The Laravel Nightwatch adapter: an issue opened, reopened, ignored or resolved becomes an
 * `error` event, addressed `<application>.<ref>`.
 *
 * Verification is Nightwatch's own, as documented: HMAC-SHA256 of the **raw body** with the
 * webhook's signing secret, in `Nightwatch-Signature`. The documentation's Laravel example
 * compares the header with PHP's `hash_hmac('sha256', …)`, which is lowercase hex, so that is the
 * one form accepted; anything else fails closed. The signature covers no timestamp of its own,
 * but it covers the body, and the body carries `timestamp` (when Nightwatch sent it): a delivery
 * older than `DELIVERY_WINDOW_MS` is refused, so a captured one cannot be replayed later.
 */

const SIGNATURE_HEADER = "nightwatch-signature";
const EVENT_PREFIX = "issue.";

const ACCEPTED = 202;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;

/** How far a delivery's `timestamp` may be from now, either way, for it to be acted on. */
export const DELIVERY_WINDOW_MS = 5 * 60_000;

/**
 * Nightwatch needs no options: the signing secret from the application's Issues settings →
 * Webhooks → Edit is the source's secret.
 */
export const nightwatchOptionsSchema = z.object({});
export type NightwatchOptions = NoOptions;

/** Whether `sent` (ISO 8601) is within `windowMs` of `now`; a time that does not parse is not. */
export function isFresh(sent: string, now: number, windowMs: number): boolean {
  const at = Date.parse(sent);
  return !Number.isNaN(at) && Math.abs(now - at) <= windowMs;
}

/** The action of a delivery's event (`issue.resolved` → `resolved`), or none for another event. */
export function actionOf(event: string): NightwatchAction | undefined {
  const action = event.startsWith(EVENT_PREFIX) ? event.slice(EVENT_PREFIX.length) : "";
  return ACTIONS.find((each) => each === action);
}

/**
 * The target of an issue: its application and its ref, the pair Nightwatch finds it by. A client
 * may treat it as the issue's key: fabrik's Nightwatch tracker keys an error the same way
 * (`issueKey` in `fabrik-plugin-nightwatch`), and its gateway plugin reads the target as that key.
 */
export function targetOf(application: string, ref: number): string {
  return `${application}.${ref}`;
}

/** The fields present, as the event body carries them: absent and null are left out. */
function present(
  fields: Readonly<Record<string, string | null | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/** The `error` event of an issue delivery the schema accepted. */
export function toErrorEvent(
  action: NightwatchAction,
  payload: NightwatchIssuePayload,
  sent: string,
): NewEvent {
  const { issue } = payload;
  return {
    event: "error",
    target: targetOf(payload.application_id, issue.ref),
    body: {
      action,
      application: payload.application_id,
      ref: issue.ref,
      issue: issue.id,
      ...present({
        status: issue.status,
        type: issue.type,
        title: issue.title,
        priority: issue.priority,
        url: issue.url,
        environment: payload.environment?.name,
        actor: payload.actor?.email ?? payload.actor?.name,
      }),
      at: sent,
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

/** The fields a rejected payload got wrong, path by path: no values, so no issue text. */
function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** The delivery's envelope, or why it is not one. */
function envelopeOf(raw: Uint8Array): NightwatchDelivery | string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return "payload is not JSON";
  }
  const parsed = deliverySchema.safeParse(decoded);
  return parsed.success ? parsed.data : "payload is not a Nightwatch delivery";
}

/** One Nightwatch webhook, verified with its signing secret. */
export function nightwatchInstance(
  secret: string,
  now: () => number = (): number => Date.now(),
): AdapterInstance {
  return {
    async handleWebhook(request: Request): Promise<WebhookResult> {
      const raw = new Uint8Array(await request.arrayBuffer());
      const signature = request.headers.get(SIGNATURE_HEADER);
      if (signature === null || !signaturesEqual(signatureOf(secret, raw), signature)) {
        return refused(UNAUTHORIZED, { error: "invalid signature" });
      }
      const delivery = envelopeOf(raw);
      if (typeof delivery === "string") {
        return refused(BAD_REQUEST, { error: delivery });
      }
      if (!isFresh(delivery.timestamp, now(), DELIVERY_WINDOW_MS)) {
        // A captured delivery replayed later must not count as news.
        return refused(UNAUTHORIZED, { error: "stale delivery" });
      }
      const action = actionOf(delivery.event);
      if (action === undefined) {
        // An event this adapter does not know is not an error to retry.
        return { response: json({ ignored: delivery.event }, ACCEPTED), events: [] };
      }
      const payload = issuePayloadSchema.safeParse(delivery.payload);
      if (!payload.success) {
        // Name the fields, so a shape that changed upstream can be fixed; Nightwatch shows the 4xx.
        return refused(BAD_REQUEST, {
          error: "unreadable issue",
          at: issuesOf(payload.error),
          keys: Object.keys(delivery.payload),
        });
      }
      return {
        response: json({ ok: true }, ACCEPTED),
        events: [toErrorEvent(action, payload.data, delivery.timestamp)],
      };
    },
  };
}

/** The `nightwatch` adapter's definition, which a JSON config names as `"adapter": "nightwatch"`. */
export const adapter: Adapter<NightwatchOptions> = {
  id: "nightwatch",
  name: "Nightwatch",
  samples,
  optionsSchema: nightwatchOptionsSchema,
  events,
  targetDescription: "a Nightwatch issue: <application id>.<ref>",
  create: (_options: NightwatchOptions, context: AdapterContext): AdapterInstance =>
    nightwatchInstance(context.secret),
};

/**
 * The `nightwatch` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { nightwatch: nightwatch({ secret: env("NIGHTWATCH_WEBHOOK_SECRET") }) }
 */
export const nightwatch = Object.assign(
  (
    input: NightwatchOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"nightwatch", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({ id: "nightwatch", events, options, secret, definition: adapter });
  },
  { events: deliveries },
);

/** The Nightwatch adapter's event tables, for a client's typed handlers. */
export type NightwatchEvents = typeof events;
