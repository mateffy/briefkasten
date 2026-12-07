import { describe, expect, it } from "vitest";
import { eventEnv, run, runForEvent } from "./exec";
import type { BriefkastenEvent } from "./events";

const event: BriefkastenEvent = {
  id: "e1",
  event: "push",
  source: "gh",
  tenant: "default",
  project: "app",
  adapter: "github",
  target: "octo/repo:refs/heads/main",
  at: "2024-01-01T00:00:00Z",
  body: {},
};

describe("run", () => {
  it("runs an array command and captures stdout", async () => {
    const result = await run(["node", "-e", "console.log('hello')"]);
    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain("hello");
  });

  it("runs a shell command string", async () => {
    const result = await run("printf shellout");
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("shellout");
  });

  it("does not throw on a non-zero exit code", async () => {
    const result = await run(["node", "-e", "process.exit(7)"]);
    expect(result.exitCode).toBe(7);
    expect(result.ok).toBe(false);
  });

  it("merges the environment", async () => {
    const result = await run(["node", "-e", "console.log(process.env.FOO)"], {
      env: { FOO: "bar" },
    });
    expect(result.stdout.trim()).toBe("bar");
  });

  it("kills the child when the signal aborts", async () => {
    const controller = new AbortController();
    const pending = run(["node", "-e", "setTimeout(() => {}, 5000)"], {
      signal: controller.signal,
    });
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.exitCode).not.toBe(0);
  });

  it("kills the child after its timeout, which has no exit code", async () => {
    const result = await run(["node", "-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 50 });
    expect(result).toMatchObject({ ok: false, exitCode: -1 });
  });

  it("refuses an empty command", async () => {
    await expect(run([])).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
  });

  it("runs a command that exits without reading its input", async () => {
    const result = await run(["node", "-e", "process.exit(0)"], { input: "x".repeat(8_000_000) });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
  });

  it("merges the working directory", async () => {
    const result = await run(["node", "-e", "console.log(process.cwd())"], {
      cwd: "/tmp",
    });
    expect(result.stdout.trim()).toBe("/tmp");
  });
});

describe("runForEvent", () => {
  it("injects the BRIEFKASTEN_* environment contract", async () => {
    const script = [
      "console.log([process.env.BRIEFKASTEN_TYPE, process.env.BRIEFKASTEN_SOURCE,",
      "process.env.BRIEFKASTEN_ADAPTER, process.env.BRIEFKASTEN_PROJECT, process.env.BRIEFKASTEN_TENANT, process.env.BRIEFKASTEN_TARGET].join('|'))",
    ].join("");
    const result = await runForEvent(["node", "-e", script], event);
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("push|gh|github|app|default|octo/repo:refs/heads/main");
  });

  it("exposes the full event as JSON", async () => {
    const result = await runForEvent(
      ["node", "-e", "console.log(process.env.BRIEFKASTEN_EVENT)"],
      event,
    );
    expect(result.ok).toBe(true);
    const roundTrip = JSON.parse(result.stdout);
    expect(roundTrip.id).toBe("e1");
    expect(roundTrip.event).toBe("push");
  });

  it("gives the event on standard input, which ends", async () => {
    const result = await runForEvent("cat", event);
    expect(JSON.parse(result.stdout)).toEqual(event);
    const plain = await run("cat");
    expect(plain).toMatchObject({ ok: true, stdout: "" });
    const piped = await run(["node", "-e", "process.stdin.pipe(process.stdout)"], {
      input: "hello",
    });
    expect(piped.stdout).toBe("hello");
  });
});

describe("eventEnv", () => {
  it("produces the documented variable names", () => {
    const envVars = eventEnv(event);
    expect(envVars["BRIEFKASTEN_EVENT_ID"]).toBe("e1");
    expect(envVars["BRIEFKASTEN_TYPE"]).toBe("push");
    expect(envVars["BRIEFKASTEN_AT"]).toBe("2024-01-01T00:00:00Z");
  });
});
