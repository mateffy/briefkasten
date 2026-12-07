import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Microsoft Teams outgoing webhooks
 * (https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook):
 * `Authorization: HMAC <base64>`, HMAC-SHA256 of the UTF-8 body, keyed with the **base64-decoded**
 * security token Teams shows when the webhook is made. Teams waits five seconds for a message to
 * post back; this answers one at once.
 */
export const teams = presetAdapter(
  definePreset({
    id: "teams",
    name: "Microsoft Teams outgoing webhook",
    category: "chat",
    description: "Messages that mention a Microsoft Teams outgoing webhook.",
    verification:
      "Teams signs each delivery with HMAC-SHA256 of the body (`Authorization: HMAC …`), keyed with the base64-decoded security token Teams shows you.",
    docs: "https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook",
    setup: [
      "Team → Manage team → Apps → Create an outgoing webhook, the hook URL as its Callback URL",
      "Paste the security token Teams shows once here",
    ],
    secret: { origin: "provider", format: "base64", label: "Security token" },
    inputs: {},
    spec: {
      verify: {
        scheme: "hmac",
        key: "base64",
        encoding: "base64",
        signature: {
          from: { header: "authorization" },
          format: { kind: "plain", prefix: "HMAC " },
        },
      },
      event: { template: "{json:type}", default: "message" },
      target: { template: "{json:conversation.id}" },
      dedupe: { id: "{json:id}" },
      respond: { accepted: { status: 200, body: { type: "message", text: "Received." } } },
    },
    events: eventTable(["message"]),
    targetDescription: "a Teams conversation id",
    fixtures: [
      {
        event: "message",
        title: "Somebody mentioned the webhook",
        payload: {
          type: "message",
          id: "1796558400000",
          text: "<at>Acme</at> deploy the shop",
          from: { id: "29:ada", name: "Ada Example" },
          conversation: { id: "19:acme-shop@thread.skype" },
          serviceUrl: "https://smba.trafficmanager.net/amer/",
        },
        expect: { event: "message", target: "19:acme-shop@thread.skype", dedupe: "1796558400000" },
      },
    ],
  }),
);
