import { createHmac, timingSafeEqual } from "node:crypto";
import {
  defineBinding,
  recordOf,
  type Adapter,
  type AdapterBinding,
  type AdapterContext,
  type AdapterInstance,
  type NewEvent,
  type NoOptions,
  type WebhookResult,
} from "briefkasten";
import { z } from "zod";
import {
  agentSessionEventSchema,
  envelopeOf,
  issueEventSchema,
  typeOf,
  events,
  type LinearAgentSessionEvent,
  type LinearEnvelope,
  type LinearIssueEvent,
} from "./linear-schemas";
import { deliveries, samples } from "./samples";

/**
 * The Linear adapter: a mention or a delegation becomes a run, and an issue change is
 * forwarded.
 *
 * Linear's agents are first-class users, so the trigger is not a label but a **session**:
 * mentioning or delegating the agent opens an `AgentSession` and Linear sends an
 * `AgentSessionEvent` webhook, `created` for the first message and `prompted` for every
 * follow-up. That maps onto automatik's model exactly — a work item with turns — and it is
 * also why the "is this comment ours?" problem disappears here: the human's messages are
 * `prompt` activities, and ours are not.
 *
 * Linear's data-change webhooks are forwarded too: an `Issue` delivery (`create`, `update`,
 * `remove`) becomes an `issue` event keyed on the issue identifier, so fabrik hears when an
 * issue it tracks is removed.
 *
 * Signature verification is Linear's own: HMAC-SHA256 over the **raw body**, hex, in
 * `Linear-Signature`, with `webhookTimestamp` checked for freshness so a captured delivery
 * cannot be replayed later.
 */

const SIGNATURE_HEADER = "linear-signature";
const DELIVERY_HEADER = "linear-delivery";
/**
 * Linear's own timestamp header. Used only when the body has no `webhookTimestamp`: a
 * delivery with no freshness signal at all would be refused as stale, which is how a
 * perfectly good agent session would silently never start.
 */
const TIMESTAMP_HEADER = "linear-timestamp";
const SHA256_ALGORITHM = "sha256";

/** Linear expects an answer within five seconds, so verification happens before anything else. */
const ACCEPTED = 202;
const UNAUTHORIZED = 401;
const BAD_REQUEST = 400;

/**
 * How far a delivery's timestamp may be from now, either way, for it to be acted on: Linear
 * retries within minutes, so an older one is a captured delivery replayed.
 */
export const DELIVERY_WINDOW_MS = 5 * 60_000;

/**
 * Linear needs no options: the signing secret from the app's webhook configuration is the
 * source's secret.
 */
export const linearOptionsSchema = z.object({});

export type LinearOptions = NoOptions;

/** HMAC-SHA256 of the raw body, as Linear computes it. */
export function signatureOf(secret: string, body: Uint8Array): string {
  return createHmac(SHA256_ALGORITHM, secret).update(body).digest("hex");
}

/** Constant-time comparison, so a near-miss signature cannot be discovered byte by byte. */
export function signaturesEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Whether a delivery is within `windowMs` of `now`, and so fresh enough to act on. */
export function isFresh(timestamp: number | undefined, now: number, windowMs: number): boolean {
  if (timestamp === undefined) {
    // Linear always sends it; a payload without one is not something to trust.
    return false;
  }
  return Math.abs(now - timestamp) <= windowMs;
}

/**
 * What automatik needs from a delivery, as a body it can consume.
 *
 * The target is the issue identifier (an ENG-issue key) rather than the session id, because that
 * is stable across sessions: Linear opens a new session each time somebody mentions the
 * agent, and a work item that changed its key every time would be unusable.
 */
/**
 * Who the allowlist should see.
 *
 * Linear's own field is `actor` on the envelope — the person who caused this delivery — and
 * it is the one that is reliably present. The session's `creator` is the fallback, and which
 * of `email`, `name` and `id` a delivery carries varies (an agent session delegated from the
 * UI comes through with less than a mention does), so all three are tried in order of how
 * well they identify a person. Getting this wrong is not a cosmetic bug: an empty actor means
 * the router refuses the work with "not allowed" and the session silently never starts.
 */
export function actorOf(
  envelope: LinearEnvelope,
  session: { readonly creator?: unknown } | undefined | null,
): string {
  const creator = recordOf(session?.creator);
  const candidates = [
    envelope.actor?.email,
    envelope.actor?.name,
    envelope.actor?.id,
    creator["email"],
    creator["name"],
    creator["id"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate !== "") {
      return candidate;
    }
  }
  return "";
}

/**
 * The human's words in an agent activity, or `undefined` when a person did not write it.
 *
 * Captured from a real delivery rather than guessed: Linear nests the message under
 * `content`, and that is where every `prompted` payload carries the text somebody typed.
 * The activity's own `body` is read only when there is no `content` at all, which is what
 * the first version of this adapter assumed — and reading that field alone is why a run was
 * woken with the *issue description* instead of the message that was actually sent.
 *
 * Requiring `content.type === "prompt"` matters as much as finding the body: an agent's own
 * `thought` and `response` activities carry a `body` too, and treating one as a person's
 * message would hand the agent its own words as a request.
 */
export function promptOf(
  activity:
    | {
        readonly content?:
          | { readonly type?: string | null | undefined; readonly body?: string | null | undefined }
          | null
          | undefined;
        readonly body?: string | null | undefined;
      }
    | null
    | undefined,
): string | undefined {
  if (activity === null || activity === undefined) {
    return undefined;
  }
  const content = activity.content;
  if (content !== null && content !== undefined) {
    return content.type === "prompt" && content.body != null ? content.body : undefined;
  }
  return activity.body ?? undefined;
}

export function toLinearEvent(envelope: LinearEnvelope, deliveryId: string): NewEvent | undefined {
  const read = readAgentSession(envelope, deliveryId);
  return read.ok ? read.event : undefined;
}

/**
 * Reading an agent-session delivery: the event, or the fields that stopped it.
 *
 * One parse feeds both the event and the refusal, so a payload that cannot be read is
 * named from the same result that produced no event. `ok: false` with no issues is the
 * payload that named nothing wrong.
 */
type SessionRead =
  | { readonly ok: true; readonly event: NewEvent }
  | { readonly ok: false; readonly issues: readonly string[] };

function readAgentSession(envelope: LinearEnvelope, deliveryId: string): SessionRead {
  const parsed = agentSessionEventSchema.safeParse(envelope.data);
  if (!parsed.success) {
    return { ok: false, issues: issuesOf(parsed.error) };
  }
  return { ok: true, event: agentSessionEventOf(parsed.data, envelope, deliveryId) };
}

/** The agent-session event, built from a payload the schema already accepted. */
function agentSessionEventOf(
  data: LinearAgentSessionEvent,
  envelope: LinearEnvelope,
  deliveryId: string,
): NewEvent {
  const session = data.agentSession;
  const identifier = session.issue?.identifier;
  const target = identifier === undefined || identifier === "" ? session.id : identifier;
  const prompt = promptOf(data.agentActivity);
  return {
    event: "agent_session",
    target,
    body: {
      action: envelope.action,
      // The *home*: where the work was asked for. Not to be confused with a pi session's id, which
      // automatik stamps on its own records — reading this one as a conversation produced a session
      // per Linear thread with nothing in it.
      homeId: session.id,
      delivery: deliveryId,
      ...(identifier === undefined ? {} : { identifier }),
      ...(session.issue?.title == null ? {} : { title: session.issue.title }),
      ...(session.issue?.description == null ? {} : { description: session.issue.description }),
      ...(session.issue?.url == null ? {} : { url: session.issue.url }),
      // The team and the guidance come from Linear, so a project never has to restate them.
      ...(session.issue?.team?.key == null ? {} : { team: session.issue.team.key }),
      ...(data.guidance == null ? {} : { guidance: data.guidance }),
      // A human's message: `prompt` is theirs, everything else is ours.
      ...(prompt === undefined ? {} : { prompt }),
      // Who acted *now* — the person steering.
      actor: actorOf(envelope, session),
      ...(session.creator?.email == null ? {} : { creator: session.creator.email }),
      at: envelope.webhookTimestamp,
    },
  };
}

/**
 * An `Issue` data-change delivery as one event, or `undefined` when it cannot be read.
 *
 * The action (`create`, `update`, `remove`) comes from the envelope and is required: it is
 * half of the event type fabrik publishes (`linear.issue.remove`). The target is the issue
 * identifier, the same stable ENG key the agent-session path publishes, so the two families
 * address the same work item. `createdAt` is the time Linear says the change happened; it is
 * left out rather than defaulted when the delivery does not carry it.
 */
export function toIssueEvent(envelope: LinearEnvelope, deliveryId: string): NewEvent | undefined {
  const read = readIssue(envelope, deliveryId);
  return read.ok ? read.event : undefined;
}

/** Reading an issue delivery: the event, or the fields that stopped it. */
type IssueRead =
  | { readonly ok: true; readonly event: NewEvent }
  | { readonly ok: false; readonly issues: readonly string[] };

function readIssue(envelope: LinearEnvelope, deliveryId: string): IssueRead {
  if (envelope.action === "") {
    // The action is half the event type; without one there is nothing to publish, and
    // nothing in the payload is wrong to name.
    return { ok: false, issues: [] };
  }
  const parsed = issueEventSchema.safeParse(envelope.data);
  if (!parsed.success) {
    return { ok: false, issues: issuesOf(parsed.error) };
  }
  return { ok: true, event: issueEventOf(parsed.data, envelope, deliveryId) };
}

/** The issue event, built from a payload the schema already accepted. */
function issueEventOf(
  data: LinearIssueEvent,
  envelope: LinearEnvelope,
  deliveryId: string,
): NewEvent {
  const { id, identifier } = data;
  return {
    event: "issue",
    target: identifier,
    body: {
      action: envelope.action,
      id,
      identifier,
      delivery: deliveryId,
      ...(envelope.createdAt === "" ? {} : { createdAt: envelope.createdAt }),
      ...(data.title == null ? {} : { title: data.title }),
      ...(data.team?.key == null ? {} : { team: data.team.key }),
    },
  };
}

class LinearInstance implements AdapterInstance {
  constructor(
    private readonly secret: string,
    private readonly now: () => number = (): number => Date.now(),
  ) {}

  async handleWebhook(request: Request): Promise<WebhookResult> {
    const raw = new Uint8Array(await request.arrayBuffer());
    const signature = request.headers.get(SIGNATURE_HEADER);
    if (signature === null || !signaturesEqual(signatureOf(this.secret, raw), signature)) {
      return { response: json({ error: "invalid signature" }, UNAUTHORIZED), events: [] };
    }
    let envelope: LinearEnvelope;
    try {
      const decoded: unknown = JSON.parse(new TextDecoder().decode(raw));
      const headerTimestamp = numberHeader(request, TIMESTAMP_HEADER);
      const normalized = envelopeOf(decoded, headerTimestamp, this.now());
      if (normalized === undefined) {
        // Say *what* was wrong. "unrecognised payload" on its own left a real Linear
        // delivery undiagnosable: the provider retried, we refused, and nothing anywhere
        // named the field that differed. Field paths and the top-level keys are enough to
        // fix a schema, and they carry no issue text or secrets.
        return {
          response: json({ error: "payload is not an object" }, BAD_REQUEST),
          events: [],
        };
      }
      envelope = normalized;
    } catch {
      return { response: json({ error: "payload is not JSON" }, BAD_REQUEST), events: [] };
    }
    if (!isFresh(envelope.webhookTimestamp, this.now(), DELIVERY_WINDOW_MS)) {
      // A captured delivery replayed later must not start work.
      return { response: json({ error: "stale delivery" }, UNAUTHORIZED), events: [] };
    }
    const deliveryId = request.headers.get(DELIVERY_HEADER) ?? "";
    const type = typeOf(envelope);
    if (type === "Issue") {
      const read = readIssue(envelope, deliveryId);
      if (!read.ok) {
        // An issue change we cannot read is worth naming: fabrik needs the removal, and a
        // silent 202 would leave the provider green and the operator guessing. Linear
        // retries a 4xx, which is what we want until the shape matches.
        return {
          response: json(
            { error: "unreadable issue", at: read.issues, keys: Object.keys(envelope.data) },
            BAD_REQUEST,
          ),
          events: [],
        };
      }
      return { response: json({ ok: true }, ACCEPTED), events: [read.event] };
    }
    if (type !== "AgentSessionEvent") {
      // Every other Linear event is out of scope here, and must not be a 4xx: Linear
      // would keep retrying something we are never going to want.
      return { response: json({ ignored: type || "unknown" }, ACCEPTED), events: [] };
    }
    const read = readAgentSession(envelope, deliveryId);
    if (!read.ok) {
      // An agent session we cannot read is worth saying so about: the session is the whole
      // point of the delivery, and a silent 202 leaves the provider green and the operator
      // guessing. Linear retries a 4xx, which is what we want until the shape matches.
      return {
        response: json(
          { error: "unreadable agent session", at: read.issues, keys: Object.keys(envelope.data) },
          BAD_REQUEST,
        ),
        events: [],
      };
    }
    return { response: json({ ok: true }, ACCEPTED), events: [read.event] };
  }
}

/** A numeric header, or `undefined` when it is missing or not a number. */
function numberHeader(request: Request, name: string): number | undefined {
  const raw = request.headers.get(name);
  if (raw === null) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The fields a rejected payload got wrong, path by path, for the refusal to name them. */
function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The `linear` adapter's definition, which a JSON config names as `"adapter": "linear"`. */
export const adapter: Adapter<LinearOptions> = {
  id: "linear",
  name: "Linear",
  samples,
  optionsSchema: linearOptionsSchema,
  events,
  targetDescription: "Linear issue identifier, e.g. an ENG issue key",
  create: (_options: LinearOptions, context: AdapterContext): AdapterInstance =>
    new LinearInstance(context.secret),
};

/**
 * The `linear` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { linear: linear({ secret: env("LINEAR_WEBHOOK_SECRET") }) }
 */
export const linear = Object.assign(
  (
    input: LinearOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"linear", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({ id: "linear", events, options, secret, definition: adapter });
  },
  { events: deliveries },
);

/** The Linear adapter's event tables, for a client's typed handlers. */
export type LinearEvents = typeof events;
