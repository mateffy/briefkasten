import { describe, expect, it } from "vitest";
import * as briefkasten from "./index";

describe("briefkasten barrel", () => {
  it("exposes the model, the API, the SDK and the protocol", () => {
    for (const name of [
      "API",
      "READERS",
      "createApiClient",
      "createBriefkastenClient",
      "defineBinding",
      "defineBriefkasten",
      "parseDocument",
      "settingsOf",
      "applyMutation",
      "verifyEnvelope",
      "openApiDocument",
      "hookPath",
      "encodeSse",
      "loadConfigFile",
      "eventAddress",
      "env",
      "run",
      "instanceId",
    ]) {
      expect(name in briefkasten).toBe(true);
    }
    expect(briefkasten.MODES.personal.hookPath).toBe("/hooks/:project/:source");
    expect(briefkasten.DEFAULT_TENANT).toBe("default");
  });
});
