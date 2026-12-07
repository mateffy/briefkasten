import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { SLACK_DOCS, SLACK_SECRET, SLACK_VERIFY } from "../schemes";

/**
 * Slack's Events API (https://docs.slack.dev/apis/events-api/): signed as every Slack request
 * (`X-Slack-Signature`, see `../schemes.ts`). The `url_verification` handshake is answered with
 * its challenge, once verified. An event is the inner event's type (`app_mention`, `message`),
 * addressed to its workspace and channel; `event_id` names it across retries.
 */
export const slackEvents = presetAdapter(
  definePreset({
    id: "slack-events",
    name: "Slack Events API",
    category: "chat",
    description: "Mentions, messages and reactions from a Slack app's Events API.",
    verification:
      "Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.",
    docs: SLACK_DOCS,
    setup: [
      "Your Slack app → Event Subscriptions → Enable, the hook URL as its Request URL (verified at once)",
      "Subscribe to the bot events, and paste the app's Signing Secret (Basic Information) here",
    ],
    secret: SLACK_SECRET,
    inputs: {},
    spec: {
      verify: SLACK_VERIFY,
      challenges: [
        {
          when: { json: { path: "type", equals: "url_verification" } },
          verified: true,
          respond: { body: { challenge: "{json:challenge}" } },
        },
      ],
      event: { template: "{json:event.type}", default: "event" },
      target: { template: "{json:team_id}[:{json:event.channel}]" },
      dedupe: { id: "{json:event_id}" },
      respond: { accepted: { status: 200, body: { ok: true } } },
    },
    events: eventTable(["app_mention", "message", "reaction_added", "member_joined_channel"]),
    targetDescription: "a workspace and channel: T123:C456",
    fixtures: [
      {
        event: "app_mention",
        title: "The bot was mentioned",
        payload: {
          token: "unused",
          team_id: "T0ACME",
          api_app_id: "A0ACME",
          type: "event_callback",
          event_id: "Ev0ACME1",
          event_time: 1_796_558_400,
          event: {
            type: "app_mention",
            user: "U0ADA",
            text: "<@U0BOT> deploy the shop",
            channel: "C0SHOP",
            ts: "1796558400.000100",
          },
        },
        expect: { event: "app_mention", target: "T0ACME:C0SHOP", dedupe: "Ev0ACME1" },
      },
    ],
  }),
);
