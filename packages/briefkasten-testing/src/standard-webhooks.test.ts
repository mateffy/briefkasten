import { describe, expect, it } from "vitest";
import { standardWebhooksCases, standardWebhooksProblem } from "./standard-webhooks";

describe("the Standard Webhooks cases", () => {
  const cases = standardWebhooksCases();

  it("hold every verify vector and every challenge of the vectors file", () => {
    expect(cases.length).toBeGreaterThan(30);
    expect(cases.filter((each) => each.expect === "accepted").length).toBeGreaterThan(5);
    expect(cases.filter((each) => each.expect === "refused").length).toBeGreaterThan(5);
    const asymmetric = cases.find(
      (each) => each.title === "the spec's asymmetric example verifies",
    );
    expect(asymmetric?.source.options).toEqual({
      publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
      endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
    });
    expect(asymmetric?.source.secrets[0]).toMatch(/^whsec_/);
    const challenges = cases.filter((each) => typeof each.expect === "object");
    expect(challenges.map((each) => each.source.options)).toEqual([
      {},
      {
        publicKey: "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
        endpointId: "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
      },
    ]);
  });

  it("judge a runtime's answer", () => {
    const accepted = cases.find((each) => each.expect === "accepted");
    const refused = cases.find((each) => each.expect === "refused");
    const challenge = cases.find((each) => typeof each.expect === "object");
    if (accepted === undefined || refused === undefined || challenge === undefined) {
      throw new Error("the vectors have every kind of case");
    }
    expect(standardWebhooksProblem(accepted, new Response(null, { status: 202 }))).toBeUndefined();
    expect(standardWebhooksProblem(accepted, new Response(null, { status: 401 }))).toBe(
      "expected a 2xx, got 401",
    );
    expect(standardWebhooksProblem(refused, new Response(null, { status: 401 }))).toBeUndefined();
    expect(standardWebhooksProblem(refused, new Response(null, { status: 500 }))).toBe(
      "expected a 4xx, got 500",
    );
    expect(standardWebhooksProblem(refused, new Response(null, { status: 302 }))).toBeDefined();
    const header = "v1,2WoO4Z1kjgoudcvk4PX/8LDD6FNJDEUHMtYqZpNx/FA=";
    expect(
      standardWebhooksProblem(
        challenge,
        new Response(null, { status: 204, headers: { "webhook-challenge-response": header } }),
      ),
    ).toBeUndefined();
    expect(standardWebhooksProblem(challenge, new Response(null, { status: 202 }))).toBe(
      `expected 204 with ${header}, got 202 with null`,
    );
  });
});
