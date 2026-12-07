import { definePreset, eventTable, presetAdapter } from "briefkasten";
import { SLACK_DOCS, SLACK_SECRET, SLACK_VERIFY } from "../schemes";

/**
 * Slack's slash commands (https://docs.slack.dev/interactivity/implementing-slash-commands): a
 * form, signed as every Slack request. An event is `command` and the command (`command/deploy`),
 * addressed to its workspace and channel. An empty 200 posts nothing back. The fixture's request
 * is Slack's own worked example of a signature.
 */
export const slackCommands = presetAdapter(
  definePreset({
    id: "slack-commands",
    name: "Slack slash commands",
    category: "chat",
    description: "Slash commands from a Slack app.",
    verification:
      "Slack signs each request with HMAC-SHA256 of `v0:<timestamp>:<body>` (`X-Slack-Signature`), keyed with the app's signing secret; the timestamp must be within five minutes.",
    docs: SLACK_DOCS,
    setup: [
      "Your Slack app → Slash Commands → Create New Command, the hook URL as its Request URL",
      "Paste the app's Signing Secret (Basic Information) here",
    ],
    secret: SLACK_SECRET,
    inputs: {},
    spec: {
      verify: SLACK_VERIFY,
      accepts: { contentTypes: ["form"] },
      event: { template: "command{form:command}" },
      target: { template: "{form:team_id}:{form:channel_id}" },
      dedupe: { id: "{form:trigger_id}" },
      respond: { accepted: { status: 200, contentType: "text/plain", body: "" } },
    },
    events: eventTable(["command/deploy"]),
    targetDescription: "a workspace and channel: T123:C456",
    fixtures: [
      {
        event: "command/deploy",
        title: "Somebody ran /deploy",
        payload: {
          token: "unused",
          team_id: "T0ACME",
          team_domain: "acme",
          channel_id: "C0SHOP",
          user_id: "U0ADA",
          command: "/deploy",
          text: "shop production",
          trigger_id: "1796558400.acme.command",
        },
        expect: {
          event: "command/deploy",
          target: "T0ACME:C0SHOP",
          dedupe: "1796558400.acme.command",
        },
      },
    ],
    vectors: [
      {
        title: "Slack's worked example",
        secret: "8f742231b10e8888abcd99yyyzzz85a5",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": "1531420618",
          "x-slack-signature":
            "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
        },
        body: "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
        now: 1_531_420_618_000,
        valid: true,
      },
    ],
  }),
);
