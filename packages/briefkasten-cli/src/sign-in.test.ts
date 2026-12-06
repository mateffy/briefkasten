import { describe, expect, it } from "vitest";
import { loginLines } from "./sign-in";

const URL_A = "https://a.example";

describe("loginLines", () => {
  it("says what each outcome means, and what to run next", () => {
    expect(
      loginLines({ status: "signed_in", url: URL_A, tenant: "t_1", message: "welcome" }),
    ).toEqual(["welcome", `signed in to ${URL_A} (tenant t_1); it is now the current target`]);
    expect(
      loginLines({
        status: "code_sent",
        url: URL_A,
        email: "me@a.example",
        expires_at: "2026-12-04T12:10:00.000Z",
        message: "sent",
        next: "briefkasten login --code <code>",
      }),
    ).toEqual([
      "The sign-in waits for the code until 2026-12-04T12:10:00.000Z. Finish it with:",
      "  briefkasten login --code <code>",
    ]);
    expect(
      loginLines({
        status: "mfa_required",
        url: URL_A,
        email: "me@a.example",
        expires_at: "2026-12-04T12:05:00.000Z",
        next: "briefkasten login --mfa <code>",
      }),
    ).toEqual([
      "The account has a second factor; the sign-in waits for it until 2026-12-04T12:05:00.000Z. Finish it with:",
      "  briefkasten login --mfa <code>",
    ]);
    expect(loginLines({ status: "approved", url: URL_A, user_code: "ABCD" })).toEqual([
      "approved ABCD",
    ]);
  });
});
