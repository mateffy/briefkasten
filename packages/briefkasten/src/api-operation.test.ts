import { describe, expect, it } from "vitest";
import { z } from "zod";
import { API_PREFIX, TENANT_HEADER, op } from "./api-operation";

describe("an operation", () => {
  it("parses its input and its answer", () => {
    const echo = op({
      id: "echo",
      method: "POST",
      path: "/echo",
      summary: "Echo",
      access: "public",
      tenant: false,
      input: z.object({ text: z.string() }),
      output: z.object({ text: z.string() }),
    });
    expect(echo.readInput({ text: "a" }).success).toBe(true);
    expect(echo.readOutput({}).success).toBe(false);
    expect(`${API_PREFIX} ${TENANT_HEADER}`).toBe("/api/v1 briefkasten-tenant");
  });
});
