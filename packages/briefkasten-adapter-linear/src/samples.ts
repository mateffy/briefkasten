import {
  builtSample,
  type AdapterSample,
  type DeliveryBuilder,
  type DeliveryFields,
  type WebhookDelivery,
} from "briefkasten";
import { createHmac } from "node:crypto";

/**
 * Linear's deliveries, typed: a builder per event makes a realistic payload with the fields a
 * caller gives (`repo` is the team's key, `number` the issue's), signed the way Linear signs
 * (`linear-signature`, HMAC-SHA256 of the raw body, hex) and stamped with `webhookTimestamp` when
 * signed, so they pass the adapter's verification and freshness check.
 */
const ISSUE = {
  id: "8f3b2c1e-6a4d-4b0e-9f1a-2c7d5e8b9a01",
  identifier: "DEV-42",
  title: "Letterbox jams on Mondays",
  description: "Since Monday the slot jams after ten letters.",
  url: "https://linear.app/acme/issue/DEV-42",
  team: { id: "f1e2d3c4-b5a6-4789-9abc-def012345678", key: "DEV", name: "Development" },
};
const ACTOR = {
  id: "a7c3e1f9-2b4d-4c6e-8a0b-9d1f3e5a7c2b",
  name: "Ada",
  email: "ada@example.com",
  type: "user",
};
const ORGANIZATION = "4d1c9a2b-8e7f-4a6b-b3c2-1d0e9f8a7b6c";

/** Signs a payload as Linear does, stamping it with the time it is sent. */
function signer(type: string): WebhookDelivery["sign"] {
  return (payload, context) => {
    const body = JSON.stringify({
      ...payload,
      organizationId: ORGANIZATION,
      webhookTimestamp: context.now,
    });
    return {
      headers: {
        "content-type": "application/json",
        "user-agent": "Linear-Webhook",
        "linear-event": type,
        "linear-delivery": context.id,
        "linear-signature": createHmac("sha256", context.secret).update(body).digest("hex"),
      },
      body,
    };
  };
}

const NOW = "2026-12-03T12:00:00.000Z";

function issueData(fields: DeliveryFields): Record<string, unknown> {
  const team = fields.repo ?? ISSUE.team.key;
  const identifier = `${team}-${fields.number ?? 42}`;
  return {
    ...ISSUE,
    identifier,
    title: fields.title ?? ISSUE.title,
    url: `https://linear.app/acme/issue/${identifier}`,
    team: { ...ISSUE.team, key: team },
  };
}

function actor(fields: DeliveryFields): Record<string, unknown> {
  return fields.author === undefined
    ? ACTOR
    : { ...ACTOR, name: fields.author, email: `${fields.author}@example.com` };
}

function issue(action: string, state: string): DeliveryBuilder {
  return (fields = {}) => {
    const data = issueData(fields);
    return {
      adapter: "linear",
      event: "issue",
      payload: {
        action,
        type: "Issue",
        createdAt: NOW,
        url: data["url"],
        actor: actor(fields),
        data: { ...data, state: { name: state }, updatedAt: NOW },
      },
      sign: signer("Issue"),
    };
  };
}

const agentSessionCreated: DeliveryBuilder = (fields = {}) => {
  const who = actor(fields);
  return {
    adapter: "linear",
    event: "agent_session",
    payload: {
      action: "created",
      type: "AgentSessionEvent",
      createdAt: NOW,
      actor: who,
      agentSession: {
        id: "5b7d9f1a-3c5e-4a7c-9e1b-3d5f7a9c1e3b",
        status: "pending",
        issue: issueData(fields),
        comment: {
          id: "c2d4f6a8-1b3e-4d5f-a7c9-e1f3a5c7e9b1",
          body: "@fabrik please take this one",
        },
        creator: { id: ACTOR.id, name: who["name"], email: who["email"] },
      },
      agentActivity: {
        id: "e1f3a5c7-9b1d-4f3a-8c5e-7a9b1d3f5a7c",
        content: { type: "prompt", body: "please take this one" },
      },
    },
    sign: signer("AgentSessionEvent"),
  };
};

/** Linear's typed event builders: `linear.events.issue.create({ repo: "DEV", title })`. */
export const deliveries = {
  issue: { create: issue("create", "Todo"), update: issue("update", "In Progress") },
  agentSession: { created: agentSessionCreated },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample("Issue.create", "An issue was created", deliveries.issue.create),
  builtSample("Issue.update", "An issue moved to In Progress", deliveries.issue.update),
  builtSample(
    "AgentSessionEvent.created",
    "An agent was mentioned on an issue",
    deliveries.agentSession.created,
  ),
];
