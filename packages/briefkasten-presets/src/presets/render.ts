import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { standardWebhooksId, standardWebhooksVerify } from "../schemes";

/**
 * Render (https://render.com/docs/webhooks): Standard Webhooks (`webhook-id`,
 * `webhook-timestamp`, `webhook-signature: v1,…`), keyed with the `whsec_` signing secret from the
 * webhook's settings. The event is the payload's `type` (`deploy_ended`), the target its service.
 */
export const render = presetAdapter(
  definePreset({
    id: "render",
    name: "Render",
    category: "ci-deploy",
    description: "Builds, deploys and failures of Render services.",
    verification:
      "Render signs each delivery the Standard Webhooks way (`webhook-signature`), keyed with the webhook's signing secret; the timestamp must be within five minutes.",
    docs: "https://render.com/docs/webhooks",
    setup: [
      "Workspace Settings → Webhooks → Create webhook, the hook URL as its URL, and the events",
      "Paste the webhook's signing secret (whsec_…) here",
    ],
    secret: { origin: "provider", format: "whsec", label: "Signing secret" },
    inputs: {},
    spec: {
      verify: standardWebhooksVerify("webhook"),
      event: { template: "{json:type}" },
      target: { template: "{json:data.serviceId}" },
      dedupe: { id: standardWebhooksId("webhook") },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "build_started",
      "build_ended",
      "deploy_started",
      "deploy_ended",
      "server_failed",
      "cron_job_run_ended",
    ]),
    targetDescription: "a Render service id",
    fixtures: [
      {
        event: "deploy_ended",
        title: "A deploy ended",
        payload: {
          type: "deploy_ended",
          timestamp: "2026-12-06T12:00:00.000Z",
          data: {
            id: "evt-acme1",
            serviceId: "srv-acmeshop",
            serviceName: "acme-shop",
            status: "succeeded",
          },
        },
        expect: { event: "deploy_ended", target: "srv-acmeshop", dedupe: "dlv_test" },
      },
    ],
  }),
);
