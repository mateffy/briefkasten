import { describe, expect, it } from "vitest";
import { SLACK_VERIFY } from "./schemes";

describe("the shared schemes", () => {
  it("sign Slack's way", () => {
    expect(SLACK_VERIFY).toMatchObject({ scheme: "hmac" });
  });
});
