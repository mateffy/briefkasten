import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Discord interactions (https://docs.discord.com/developers/interactions/overview): Ed25519,
 * Discord's signature in `X-Signature-Ed25519` (hex) over `X-Signature-Timestamp` and the raw body,
 * verified with the application's public key (hex, from the Developer Portal); a signature that
 * fails is answered 401, which Discord checks on purpose. A PING (`type: 1`) is answered
 * `{"type":1}`. An event is `interaction.<kind>` (`interaction.command`), and the answer defers
 * (`{"type":5}`) so an agent can follow up. Only Discord can sign one: there are no send builders.
 */
export const discord = presetAdapter(
  definePreset({
    id: "discord",
    name: "Discord interactions",
    category: "chat",
    description: "Slash commands, buttons and modals from a Discord application.",
    verification:
      "Discord signs each interaction with Ed25519 (`X-Signature-Ed25519`) over the timestamp and the body; it is checked with the application's public key.",
    docs: "https://docs.discord.com/developers/interactions/overview",
    setup: [
      "Developer Portal → your application → General Information: paste its Public Key here",
      "Then set the hook URL as the Interactions Endpoint URL (Discord verifies it at once)",
    ],
    secret: { origin: "none", format: "token", label: "None: Discord signs with its private key" },
    inputs: {
      publicKey: {
        label: "Public key",
        kind: "text",
        required: true,
        help: "The application's public key, hex (Developer Portal → General Information)",
        pattern: "[0-9a-fA-F]{64}",
      },
    },
    spec: {
      verify: {
        scheme: "ed25519",
        publicKey: "{input:publicKey}",
        publicKeyFormat: "hex",
        encoding: "hex",
        signature: { from: { header: "x-signature-ed25519" } },
        signed: "{header:x-signature-timestamp}{body}",
        timestamp: { from: { header: "x-signature-timestamp" } },
      },
      challenges: [
        {
          when: { json: { path: "type", equals: "1" } },
          verified: true,
          respond: { body: { type: 1 } },
        },
      ],
      event: {
        template: "interaction.{json:type}",
        rename: {
          "interaction.2": "interaction.command",
          "interaction.3": "interaction.component",
          "interaction.4": "interaction.autocomplete",
          "interaction.5": "interaction.modal",
        },
      },
      target: { template: "[{json:guild_id}:]{json:channel_id|channel.id}" },
      dedupe: { id: "{json:id}" },
      respond: { accepted: { status: 200, body: { type: 5 } } },
    },
    events: eventTable([
      "interaction.command",
      "interaction.component",
      "interaction.autocomplete",
      "interaction.modal",
    ]),
    targetDescription: "a guild and channel: <guild id>:<channel id>",
    fixtures: [
      {
        event: "interaction.command",
        title: "Somebody ran a slash command",
        payload: {
          id: "1300000000000000001",
          application_id: "1200000000000000001",
          type: 2,
          guild_id: "1100000000000000001",
          channel_id: "1000000000000000001",
          data: { id: "900", name: "deploy", type: 1 },
          member: { user: { id: "800", username: "ada" } },
          token: "interaction-token",
          version: 1,
        },
        expect: {
          event: "interaction.command",
          target: "1100000000000000001:1000000000000000001",
          dedupe: "1300000000000000001",
        },
      },
    ],
  }),
);
