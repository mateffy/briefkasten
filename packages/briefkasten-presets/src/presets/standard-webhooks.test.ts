import { describe, expect, it } from "vitest";
import { conformance } from "../conformance";
import { standardWebhooks } from "./standard-webhooks";

describe("the standard-webhooks preset", () => {
  conformance(standardWebhooks);

  it("verifies the spec's v2a example with the provider's public key and endpoint id", async () => {
    const body =
      '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}';
    const instance = standardWebhooks.create(
      {
        publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
        endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
      },
      {
        tenant: "t",
        project: "p",
        source: "standard-webhooks",
        secrets: ["whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"],
        now: () => 1_674_087_231_000,
      },
    );
    const result = await instance.handleWebhook(
      new Request("https://hooks.example/hooks/sw", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
          "webhook-timestamp": "1674087231",
          "webhook-signature":
            "v2a,kG9XaxZjAEpKB8KeQQb5G1Xp73YH5Rf5gxoWe7cg1kYMiyspdtZXe9w+dAwKeOurAwxfqmlOG/QR4m9s37DzAg==",
        },
        body,
      }),
      { rest: "" },
    );
    expect(result.response.status).toBe(200);
    expect(result.events).toMatchObject([
      {
        event: "contact.created",
        target: "1f81eb52-5198-4599-803e-771906343485",
        dedupe: { id: "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W" },
      },
    ]);
  });
});
