import { afterEach, describe, expect, it, vi } from "vitest";
import { INSTANCE_ENV, instanceId, processEnv } from "./instance";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("instanceId", () => {
  it("takes the given id, else the environment's, and an empty one as none", () => {
    expect(instanceId("given", { [INSTANCE_ENV]: "env" })).toBe("given");
    expect(instanceId(undefined, { [INSTANCE_ENV]: "env" })).toBe("env");
    expect(instanceId(undefined, {})).toBeUndefined();
    expect(instanceId("", { [INSTANCE_ENV]: "env" })).toBeUndefined();
    expect(instanceId(undefined, { [INSTANCE_ENV]: "" })).toBeUndefined();
  });

  it("reads the process's environment by default", () => {
    vi.stubEnv(INSTANCE_ENV, "worker-1");
    expect(instanceId(undefined)).toBe("worker-1");
  });
});

describe("processEnv", () => {
  it("is the process's environment, and empty where there is no process", () => {
    expect(processEnv()).toBe(process.env);
    vi.stubGlobal("process", undefined);
    const env = processEnv();
    vi.unstubAllGlobals();
    expect(env).toEqual({});
  });
});
