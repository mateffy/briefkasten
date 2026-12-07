import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { standardWebhooksId, standardWebhooksVerify } from "../schemes";

/**
 * Clerk (https://clerk.com/docs/webhooks/overview): sent by Svix, so signed as Standard Webhooks
 * with `svix-*` headers (https://docs.svix.com/receiving/verifying-payloads/how-manual), keyed with
 * the endpoint's `whsec_` signing secret. The event is the payload's `type` (`user.created`), the
 * target its object's id; `svix-id` is the same on every attempt.
 */
export const clerk = presetAdapter(
  definePreset({
    id: "clerk",
    name: "Clerk",
    category: "identity",
    description: "Users, sessions and organizations from Clerk.",
    verification:
      "Clerk sends through Svix: Standard Webhooks signatures (`svix-signature`), keyed with the endpoint's signing secret; the timestamp must be within five minutes.",
    docs: "https://clerk.com/docs/webhooks/overview",
    setup: [
      "Dashboard → Webhooks → Add Endpoint, the hook URL as its URL, and the events",
      "Paste the endpoint's Signing Secret (whsec_…) here",
    ],
    secret: { origin: "provider", format: "whsec", label: "Signing Secret" },
    inputs: {},
    spec: {
      verify: standardWebhooksVerify("svix"),
      event: { template: "{json:type}" },
      target: { template: "{json:data.id}" },
      dedupe: { id: standardWebhooksId("svix") },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "user.created",
      "user.updated",
      "user.deleted",
      "session.created",
      "organization.created",
    ]),
    targetDescription: "a Clerk object id, e.g. a user's",
    fixtures: [
      {
        event: "user.created",
        title: "A user signed up",
        payload: {
          object: "event",
          type: "user.created",
          timestamp: 1_796_558_400_000,
          instance_id: "ins_acme",
          data: {
            id: "user_2acme",
            object: "user",
            first_name: "Ada",
            email_addresses: [{ email_address: "ada@example.com" }],
          },
        },
        expect: { event: "user.created", target: "user_2acme", dedupe: "dlv_test" },
      },
    ],
  }),
);
