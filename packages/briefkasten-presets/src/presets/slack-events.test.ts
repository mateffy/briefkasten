import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NOW, conformance, testSecret } from "../conformance";
import { slackEvents } from "./slack-events";

function hmacHex(secret: string, message: string): Promise<string> {
  return Promise.resolve(createHmac("sha256", secret).update(message).digest("hex"));
}

describe("the slack-events preset", () => {
  conformance(slackEvents);

  it("answers Slack's url_verification with its challenge, once verified", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
    });
    const t = String(NOW / 1000);
    const signature = await hmacHex(testSecret("hex"), `v0:${t}:${body}`);
    const instance = slackEvents.create(
      {},
      { tenant: "t", project: "p", source: "slack", secrets: [testSecret("hex")], now: () => NOW },
    );
    const answer = await instance.handleWebhook(
      new Request("https://hooks.example/x", {
        method: "POST",
        headers: { "x-slack-request-timestamp": t, "x-slack-signature": `v0=${signature}` },
        body,
      }),
      { rest: "" },
    );
    expect(await answer.response.json()).toEqual({
      challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
    });
    expect(answer.events).toEqual([]);
  });
});
