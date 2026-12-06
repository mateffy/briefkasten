import { definePreset, eventTable, presetAdapter } from "briefkasten";

/** The update kinds Telegram sends, at most one per update. */
const KINDS = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
  "inline_query",
  "chosen_inline_result",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
  "message_reaction",
  "poll",
  "poll_answer",
] as const;

/**
 * Telegram bots (https://core.telegram.org/bots/api#setwebhook): no signature; the `secret_token`
 * given to `setWebhook` (1–256 of `A-Za-z0-9_-`, which our base64url secret is) comes back in
 * `X-Telegram-Bot-Api-Secret-Token`. An event is the update's kind (`message`), addressed to its
 * chat; `update_id` names it.
 */
export const telegram = presetAdapter(
  definePreset({
    id: "telegram",
    name: "Telegram",
    category: "chat",
    description:
      "Messages and button presses sent to a Telegram bot.",
    verification:
      "Telegram sends the source's secret as it is, in `X-Telegram-Bot-Api-Secret-Token`.",
    docs: "https://core.telegram.org/bots/api#setwebhook",
    setup: [
      "Call setWebhook with the hook URL as url and this source's secret as secret_token",
    ],
    secret: { origin: "generated", format: "token", label: "Secret token" },
    inputs: {},
    spec: {
      verify: { scheme: "token", in: [{ from: { header: "x-telegram-bot-api-secret-token" } }] },
      event: { template: `{firstKey:${KINDS.join(",")}}`, default: "update" },
      target: {
        template:
          "{json:message.chat.id|edited_message.chat.id|channel_post.chat.id|edited_channel_post.chat.id|callback_query.message.chat.id|my_chat_member.chat.id|chat_member.chat.id}",
      },
      dedupe: { id: "{json:update_id}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([...KINDS]),
    targetDescription: "a Telegram chat id",
    fixtures: [
      {
        event: "message",
        title: "Somebody wrote to the bot",
        payload: {
          update_id: 100_000_001,
          message: {
            message_id: 7,
            from: { id: 42, is_bot: false, first_name: "Ada" },
            chat: { id: -100_123, title: "Acme shop", type: "group" },
            date: 1_796_558_400,
            text: "/deploy shop",
          },
        },
        expect: { event: "message", target: "-100123", dedupe: "100000001" },
      },
    ],
  }),
);
