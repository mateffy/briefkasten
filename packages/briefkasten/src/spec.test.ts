import { describe, expect, it } from "vitest";
import * as spec from "./spec";

describe("briefkasten/spec", () => {
  it("offers the engine, its signer, presets, and the shapes a form reads", () => {
    for (const name of [
      "GenericSpec",
      "SpecInstance",
      "signerOf",
      "presetAdapter",
      "presetBuilder",
      "definePreset",
      "eventTable",
      "adapterView",
      "jwksCache",
      "parseTemplate",
      "AdapterView",
      "AdapterForm",
      "OptionField",
      "MIN_SECRET_LENGTH",
      "verifyWebhook",
      "signWebhook",
      "challengeResponse",
    ]) {
      expect(name in spec, name).toBe(true);
    }
  });
});
