import { describe, expect, it } from "vitest";
import { LegalDocuments, LegalStatus, StreamEvent, TokenWithSecret } from "./api-shapes";

describe("the API's shapes", () => {
  it("read a stream event, a token by its kind, and an instance's terms", () => {
    expect(
      TokenWithSecret.safeParse({
        id: "ci",
        kind: "management",
        name: "ci",
        scopes: [],
        createdAt: "t",
        token: "x",
      }).success,
    ).toBe(true);
    expect(StreamEvent.safeParse({ target: "" }).success).toBe(false);
    const documents = {
      terms_url: "https://cloud.example/legal/terms",
      privacy_url: "https://cloud.example/legal/privacy",
      terms_version: "2026-12-04",
      privacy_version: "2026-12-04",
    };
    expect(LegalDocuments.safeParse(documents).success).toBe(true);
    expect(
      LegalStatus.safeParse({ ...documents, accepted: null, needs_acceptance: true }).success,
    ).toBe(true);
    expect(LegalDocuments.safeParse({ version: "1", termsUrl: "u" }).success).toBe(false);
  });
});
