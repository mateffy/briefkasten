import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BriefkastenError, ConfigError, ERROR_STATUS, apiErrorOf, zodErrorSummary } from "./errors";

describe("ConfigError", () => {
  it("is an Error with its own name", () => {
    const error = new ConfigError("bad");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ConfigError");
    expect(error.message).toBe("bad");
  });
});

describe("BriefkastenError", () => {
  it("carries its code and the code's status", () => {
    const error = new BriefkastenError("read_only", "a TypeScript config");
    expect(error.name).toBe("BriefkastenError");
    expect(error.code).toBe("read_only");
    expect(error.status).toBe(ERROR_STATUS.read_only);
  });
});

describe("apiErrorOf", () => {
  it("reads the code and message of an API error body", () => {
    const error = apiErrorOf(404, { error: { code: "not_found", message: "no project x" } });
    expect(error.code).toBe("not_found");
    expect(error.message).toBe("no project x");
    expect(error.details).toBeUndefined();
  });

  it("keeps what the error's details add", () => {
    const details = { terms_version: "2026-12-04" };
    const error = apiErrorOf(400, {
      error: { code: "terms_version_mismatch", message: "m", details },
    });
    expect(error.code).toBe("terms_version_mismatch");
    expect(error.status).toBe(400);
    expect(error.details).toEqual(details);
  });

  it("falls back to the status's code and the status as message", () => {
    const error = apiErrorOf(429, "not json");
    expect(error.code).toBe("rate_limited");
    expect(error.message).toBe("HTTP 429");
  });

  it("calls an unknown status a bad request", () => {
    expect(apiErrorOf(418, { error: { code: "teapot" } }).code).toBe("bad_request");
  });
});

describe("zodErrorSummary", () => {
  it("joins every issue with its path", () => {
    const result = z.object({ a: z.string(), b: z.object({ c: z.number() }) }).safeParse({ b: {} });
    expect(result.success).toBe(false);
    expect(zodErrorSummary(result.error)).toMatch(/^a: .+; b\.c: .+$/);
  });

  it("leaves the path out for a top-level issue", () => {
    expect(zodErrorSummary(z.string().safeParse(1).error)).toMatch(/^Invalid/);
  });

  it("says what it can of something that is not a zod error", () => {
    expect(zodErrorSummary("x")).toBe("invalid input");
    expect(zodErrorSummary(null)).toBe("invalid input");
    expect(zodErrorSummary({})).toBe("invalid input");
    expect(zodErrorSummary({ issues: "x" })).toBe("invalid input");
    expect(zodErrorSummary({ issues: [{ path: [], message: 1 }] })).toBe("invalid");
  });
});
