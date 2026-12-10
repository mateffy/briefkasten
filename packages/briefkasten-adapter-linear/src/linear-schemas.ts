import { z } from "zod";

/**
 * Linear's webhook envelope, and the event families that matter here.
 *
 * Every delivery carries `{ action, type, data, createdAt, url, actor, webhookTimestamp }`,
 * and the agent events nest an `AgentSessionEventWebhookPayload` under `data`. Schemas are
 * permissive where Linear is still a Developer Preview: the fields automatik needs are
 * required, and the rest passes through so a schema change upstream does not drop a
 * delivery on the floor.
 *
 * Besides the agent events there are Linear's data-change webhooks: an `Issue` delivery
 * carries `action` (`create`, `update` or `remove`) and the issue under `data`, which is
 * how fabrik hears that an issue was deleted.
 */

const issueSchema = z.object({
  id: z.string(),
  /** The identifier a human uses, and the work-item key we publish. */
  identifier: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  url: z.string().nullish(),
  team: z
    .object({ id: z.string(), key: z.string().nullish(), name: z.string().nullish() })
    .nullish(),
});

const commentSchema = z.object({
  id: z.string(),
  body: z.string().nullish(),
  url: z.string().nullish(),
});

/** The session Linear created, which is the conversation our run answers in. */
const agentSessionSchema = z.object({
  id: z.string(),
  status: z.string().nullish(),
  issue: issueSchema.nullish(),
  comment: commentSchema.nullish(),
  /** The pre-formatted context Linear assembles: issue, comments and guidance. */
  promptContext: z.string().nullish(),
  externalUrls: z.unknown().nullish(),
  creator: z
    .object({ id: z.string(), name: z.string().nullish(), email: z.string().nullish() })
    .nullish(),
});

/** The human's message, or ours: `prompt` is theirs, the rest are ours. */
const agentActivitySchema = z.object({
  id: z.string(),
  /** One of `thought`, `action`, `elicitation`, `response`, `error`, `prompt`. */
  type: z.string().nullish(),
  body: z.string().nullish(),
  /**
   * Where the words actually are, taken from a real delivery.
   *
   * Linear nests the message: `content: { type: "prompt", body: "…" }`. The activity's own
   * `type` above is null in those deliveries, so `content.type` is the only thing that says
   * whether a person wrote it or the agent did — and the agent's own thoughts and responses
   * carry a `body` too.
   */
  content: z.object({ type: z.string().nullish(), body: z.string().nullish() }).nullish(),
});

/** Guidance configured in Linear: workspace, then parent team, then the current team. */
const guidanceSchema = z.array(
  z.object({ body: z.string().nullish(), origin: z.string().nullish() }),
);

/** The delivery's type, taken from Linear or read off the payload it sent. */
export function typeOf(envelope: {
  readonly type?: string | null | undefined;
  readonly data: Record<string, unknown>;
}): string {
  if (envelope.type != null && envelope.type !== "") {
    return envelope.type;
  }
  if (envelope.data["agentSession"] !== undefined) {
    return "AgentSessionEvent";
  }
  if (envelope.data["agentActivity"] !== undefined) {
    return "AgentSessionEvent";
  }
  if (envelope.data["notification"] !== undefined) {
    return "AppUserNotification";
  }
  return "";
}

export const agentSessionEventSchema = z.object({
  agentSession: agentSessionSchema,
  agentActivity: agentActivitySchema.nullish(),
  guidance: guidanceSchema.nullish(),
  appUserId: z.string().nullish(),
  organizationId: z.string().nullish(),
});

/**
 * An `Issue` data-change delivery's resource: the issue Linear created, changed or removed.
 *
 * The action lives on the envelope, not here. `id` is the uuid and `identifier` is the
 * human's ENG key, which is what fabrik publishes as the work-item key; `title` and
 * `team.key` are copied into the event body when Linear sends them, and everything else
 * passes through so a field Linear adds later does not drop the delivery.
 */
export const issueEventSchema = z
  .object({
    id: z.string(),
    /** The human's identifier, and the only target fabrik publishes: an ENG-issue key. */
    identifier: z.string().min(1),
    title: z.string().nullish(),
    team: z.object({ key: z.string().nullish() }).nullish(),
  })
  .passthrough();

/**
 * The envelope, normalised — and this is the part that took a real delivery to get right.
 *
 * Linear does **not** nest everything under `data`. Its agent deliveries arrive flat:
 *
 *   { type, action, createdAt, organizationId, oauthClientId, appUserId,
 *     agentSession: { … }, webhookTimestamp }
 *
 * while other events put the resource under `data`. Requiring the wrapper meant every
 * `Issue` event parsed and every `AgentSessionEvent` — the only one that matters — was
 * refused with "data: expected record, received undefined".
 *
 * So there is no strict envelope to fail: the payload is read, `data` is unwrapped when it
 * exists, and the resource-bearing object is whatever is left. Only a body that is not an
 * object at all is unreadable.
 */
export function envelopeOf(
  decoded: unknown,
  headerTimestamp?: number,
  now: number = Date.now(),
): LinearEnvelope | undefined {
  const top = recordOf(decoded);
  if (Object.keys(top).length === 0) {
    return undefined;
  }
  const data = top["data"] === undefined ? top : recordOf(top["data"]);
  const actor = recordOf(top["actor"]);
  const timestamp = numberField(top, "webhookTimestamp") ?? headerTimestamp ?? now;
  return {
    action: stringOf(top["action"]),
    type: typeOf({ type: stringOf(top["type"]), data }),
    data,
    createdAt: stringOf(top["createdAt"]),
    url: stringOf(top["url"]),
    ...(Object.keys(actor).length === 0
      ? {}
      : {
          actor: {
            id: stringOf(actor["id"]),
            name: stringOf(actor["name"]),
            email: stringOf(actor["email"]),
          },
        }),
    webhookTimestamp: timestamp,
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface LinearEnvelope {
  readonly action: string;
  readonly type: string;
  /** The resource-bearing object, whether Linear wrapped it in `data` or not. */
  readonly data: Record<string, unknown>;
  readonly createdAt: string;
  readonly url: string;
  readonly actor?: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
  };
  /** Milliseconds since the epoch, checked for freshness so a replay is refused. */
  readonly webhookTimestamp: number;
}

/**
 * The event table. `agent_session` is the family: a mention or a delegation opens a
 * session (`created`), and a follow-up message arrives as `prompted` — the two things
 * that start or continue a run. `issue` is Linear's data-change webhook for an issue:
 * `create`, `update` or `remove`.
 */
export const events = {
  agent_session: z.object({}).passthrough(),
  issue: z.object({}).passthrough(),
  comment: z.object({}).passthrough(),
  attachment: z.object({}).passthrough(),
  issue_relation: z.object({}).passthrough(),
};

export type LinearAgentSessionEvent = z.infer<typeof agentSessionEventSchema>;
export type LinearIssueEvent = z.infer<typeof issueEventSchema>;
