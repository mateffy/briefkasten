import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { SLACK_DOCS, SLACK_SECRET, SLACK_VERIFY } from "../schemes";

/**
 * Slack's interactivity (https://docs.slack.dev/interactivity/handling-user-interaction): a form
 * whose `payload` field is the JSON, signed as every Slack request. An event is
 * `interaction.<type>` (`interaction.block_actions`), addressed to its workspace and channel (or
 * view). Slack wants an empty 200 within three seconds.
 */
export const slackInteractivity = presetAdapter(
  definePreset({
    id: "slack-interactivity",
    name: "Slack interactivity",
    category: "chat",
    description: "Button presses, menus and modal submissions from a Slack app.",
    verification:
      "Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.",
    docs: SLACK_DOCS,
    setup: [
      "Your Slack app → Interactivity & Shortcuts → On, the hook URL as its Request URL",
      "Paste the app's Signing Secret (Basic Information) here",
    ],
    secret: SLACK_SECRET,
    inputs: {},
    spec: {
      verify: SLACK_VERIFY,
      accepts: { contentTypes: ["form"], formJsonField: "payload" },
      event: { template: "interaction.{json:type}" },
      target: { template: "{json:team.id}[:{json:channel.id|view.id}]" },
      dedupe: { id: "{json:trigger_id}" },
      respond: { accepted: { status: 200, contentType: "text/plain", body: "" } },
    },
    events: eventTable([
      "interaction.block_actions",
      "interaction.view_submission",
      "interaction.shortcut",
      "interaction.message_action",
    ]),
    targetDescription: "a workspace and channel or view: T123:C456",
    fixtures: [
      {
        event: "interaction.block_actions",
        title: "A button was pressed",
        payload: {
          type: "block_actions",
          team: { id: "T0ACME", domain: "acme" },
          user: { id: "U0ADA", username: "ada" },
          channel: { id: "C0SHOP", name: "shop" },
          trigger_id: "1796558400.acme.trigger",
          actions: [{ action_id: "approve", type: "button", value: "deploy-42" }],
        },
        expect: {
          event: "interaction.block_actions",
          target: "T0ACME:C0SHOP",
          dedupe: "1796558400.acme.trigger",
        },
      },
    ],
  }),
);
