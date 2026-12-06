import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { standardWebhooksId, standardWebhooksVerify } from "../schemes";

/**
 * OpenAI (https://developers.openai.com/api/docs/guides/webhooks): Standard Webhooks
 * (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,…`), five minutes either way, keyed
 * with the endpoint's signing secret. The event is the payload's `type` (`response.completed`),
 * the target the resource (`data.id`); `webhook-id` names the delivery.
 */
export const openai = presetAdapter(
  definePreset({
    id: "openai",
    name: "OpenAI",
    category: "data",
    description:
      "Background responses, batches and fine-tuning jobs from OpenAI.",
    verification:
      "OpenAI signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the endpoint's signing secret; the timestamp must be within five minutes.",
    docs: "https://developers.openai.com/api/docs/guides/webhooks",
    setup: [
      "Project settings → Webhooks → Create, the hook URL as its endpoint, and the events",
      "Paste the signing secret OpenAI shows once here",
    ],
    secret: { origin: "provider", format: "whsec", label: "Signing secret" },
    inputs: {},
    spec: {
      verify: standardWebhooksVerify("webhook"),
      event: { template: "{json:type}" },
      target: { template: "{json:data.id}" },
      dedupe: { id: standardWebhooksId("webhook") },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "response.completed",
      "response.failed",
      "response.cancelled",
      "batch.completed",
      "batch.failed",
      "fine_tuning.job.succeeded",
      "fine_tuning.job.failed",
    ]),
    targetDescription: "an OpenAI resource id, e.g. a response's",
    fixtures: [
      {
        event: "response.completed",
        title: "A background response completed",
        payload: {
          object: "event",
          id: "evt_acme1",
          type: "response.completed",
          created_at: 1_796_558_400,
          data: { id: "resp_acme1" },
        },
        expect: { event: "response.completed", target: "resp_acme1", dedupe: "dlv_test" },
      },
    ],
  }),
);
