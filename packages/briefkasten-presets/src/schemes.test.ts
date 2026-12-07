import { describe, expect, it } from "vitest";
import { SLACK_VERIFY, standardWebhooksId, standardWebhooksVerify } from "./schemes";

describe("the shared schemes", () => {
  it("read Standard Webhooks from webhook-*, svix-* or either headers", () => {
    expect(standardWebhooksVerify("svix")).toMatchObject({
      signed: "{header:svix-id}.{header:svix-timestamp}.{body}",
    });
    expect(standardWebhooksVerify("either")).toMatchObject({
      signed:
        "{header:webhook-id|header:svix-id}.{header:webhook-timestamp|header:svix-timestamp}.{body}",
    });
    expect(standardWebhooksId("webhook")).toBe("{header:webhook-id}");
    expect(standardWebhooksId("either")).toBe("{header:webhook-id|header:svix-id}");
    expect(SLACK_VERIFY).toMatchObject({ scheme: "hmac" });
  });
});
