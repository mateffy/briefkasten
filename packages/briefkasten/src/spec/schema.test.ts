import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GenericSpec, Verify } from "./schema";

describe("the spec", () => {
  it("defaults to the generic adapter's behaviour", () => {
    const spec = GenericSpec.parse({});
    expect(spec.verify).toEqual({
      scheme: "token",
      in: [
        { from: { header: "authorization" }, prefix: "Bearer " },
        { from: { header: "x-briefkasten-secret" }, prefix: "" },
      ],
    });
    expect(spec.event).toEqual({
      template: "{header:x-briefkasten-event}",
      default: "hook",
      rename: {},
    });
    expect(spec.target.template).toBe("{header:x-briefkasten-target|query:target|rest}");
    expect(spec.respond.accepted).toEqual({
      status: 202,
      contentType: "application/json",
      body: { accepted: true },
    });
    expect(spec.accepts).toEqual({ contentTypes: ["json"], methods: ["POST"] });
  });

  it("fills a scheme's defaults, and refuses what is not a spec", () => {
    expect(
      Verify.parse({ scheme: "hmac", signature: { from: { header: "x-sig" } } }),
    ).toMatchObject({
      algorithm: "sha256",
      encoding: "hex",
      key: "utf8",
      signed: "{body}",
      signature: { format: { kind: "plain", prefix: "" } },
    });
    expect(GenericSpec.safeParse({ verify: { scheme: "nope" } }).success).toBe(false);
    expect(GenericSpec.safeParse({ unknown: true }).success).toBe(false);
  });

  it("is a JSON Schema for a form", () => {
    expect(z.toJSONSchema(GenericSpec, { io: "input" })).toMatchObject({ type: "object" });
  });
});
