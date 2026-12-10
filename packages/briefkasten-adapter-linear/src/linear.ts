import {
  presetAdapter,
  presetBuilder,
  recordOf,
  type NewEvent,
  type NoOptions,
  type Refined,
  type RefineContext,
} from "briefkasten";
import type { z } from "zod";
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
import { linearPreset } from "./preset";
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
 * issue it tracks is removed. A change on an issue (a `Comment`, an `Attachment`, an
 * `IssueRelation`) becomes a `comment`, `attachment` or `issue_relation` event keyed on the same
 * identifier, read off the delivery's issue page (`url`), so fabrik loads that issue again
 * instead of waiting for its sweep.
 *
 * Signature verification is Linear's own, and declarative: the preset (`./preset.ts`). What
 * a delivery becomes is the code here, through the preset's one door (`refine`).
 */

const DELIVERY_HEADER = "linear-delivery";
const BAD_REQUEST = 400;

/**
 * Linear needs no options: the signing secret from the app's webhook configuration is the
 * source's secret.
 */
export type LinearOptions = NoOptions;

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

/** The changes on an issue that are forwarded, by Linear's type, and the event each becomes. */
const ISSUE_PARTS: Readonly<Record<string, string>> = {
  Comment: "comment",
  Attachment: "attachment",
  IssueRelation: "issue_relation",
};

/** An issue's identifier in its page's URL: `https://linear.app/acme/issue/ENG-12/title`. */
const ISSUE_PAGE = /\/issue\/([A-Za-z][A-Za-z\d]*-\d+)(?:[/?#]|$)/;

/**
 * A change on an issue (a comment, an attachment, a relation) as one event keyed on the issue's
 * identifier, which Linear gives only in the delivery's page of it (`url`); what names no issue,
 * or no action, is ignored: nothing in it is worth a retry.
 */
function issuePartEvent(event: string, envelope: LinearEnvelope, deliveryId: string): Refined {
  const identifier = ISSUE_PAGE.exec(envelope.url)?.[1];
  if (identifier === undefined || envelope.action === "") {
    return { ignored: `${event} without an issue` };
  }
  const id = envelope.data["id"];
  return [
    {
      event,
      target: identifier,
      body: {
        action: envelope.action,
        identifier,
        delivery: deliveryId,
        ...(typeof id === "string" ? { id } : {}),
        ...(envelope.createdAt === "" ? {} : { createdAt: envelope.createdAt }),
      },
    },
  ];
}

/** The fields a rejected payload got wrong, path by path, for the refusal to name them. */
function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/**
 * What a verified delivery becomes: an `issue` event for an `Issue` change, a `comment`,
 * `attachment` or `issue_relation` event for a change on an issue, an `agent_session` event for
 * an `AgentSessionEvent`, a refusal naming the fields of one that cannot be read (Linear
 * retries a 4xx, which is what we want until the shape matches), and nothing for any other
 * Linear event (a 4xx would make Linear retry something we are never going to want).
 */
export function refineDelivery(_event: NewEvent, context: RefineContext): Refined {
  const deliveryId = context.headers.get(DELIVERY_HEADER) ?? "";
  const envelope = envelopeOf(context.json, context.timestamp, context.now);
  if (envelope === undefined) {
    // Say *what* was wrong: field paths and the top-level keys are enough to fix a schema, and
    // they carry no issue text or secrets.
    return { refused: BAD_REQUEST, body: { error: "payload is not an object" } };
  }
  const type = typeOf(envelope);
  if (type === "Issue") {
    const read = readIssue(envelope, deliveryId);
    // An issue change we cannot read is worth naming: fabrik needs the removal, and a silent 202
    // would leave the provider green and the operator guessing.
    return read.ok
      ? [read.event]
      : {
          refused: BAD_REQUEST,
          body: { error: "unreadable issue", at: read.issues, keys: Object.keys(envelope.data) },
        };
  }
  const part = ISSUE_PARTS[type];
  if (part !== undefined) {
    return issuePartEvent(part, envelope, deliveryId);
  }
  if (type !== "AgentSessionEvent") {
    return { ignored: type || "unknown" };
  }
  const read = readAgentSession(envelope, deliveryId);
  // The session is the whole point of the delivery: a silent 202 would leave it never started.
  return read.ok
    ? [read.event]
    : {
        refused: BAD_REQUEST,
        body: {
          error: "unreadable agent session",
          at: read.issues,
          keys: Object.keys(envelope.data),
        },
      };
}

/** The `linear` adapter's definition, which a JSON config names as `"adapter": "linear"`. */
export const adapter = presetAdapter(linearPreset, {
  deliveries,
  samples,
  refine: () => refineDelivery,
});

/**
 * The `linear` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { linear: linear({ secrets: [env("LINEAR_WEBHOOK_SECRET")] }) }
 */
export const linear = presetBuilder(adapter, deliveries);

/** The Linear adapter's event tables, for a client's typed handlers. */
export type LinearEvents = typeof events;
