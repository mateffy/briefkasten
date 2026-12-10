import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  acceptTerms,
  ask,
  exitOnClosedPipe,
  localInstances,
  nodeDeps,
  pause,
  resolveHost,
  stopSignal,
  watchFile,
  type ProcessLike,
  type Terminal,
} from "./node-deps";

function terminal(
  tty: boolean,
): Terminal & { readonly written: string[]; readonly input: PassThrough } {
  const input = new PassThrough();
  const written: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  return {
    stdin: Object.assign(input, { isTTY: tty }),
    stdout: sink,
    stderr: sink,
    written,
    input,
  };
}

interface FakeProcess extends ProcessLike {
  emit(event: string): boolean;
}

function fakeProcess(): FakeProcess {
  const emitter = new EventEmitter();
  const process: FakeProcess = {
    once: (event, listener) => emitter.once(event, listener),
    emit: (event) => emitter.emit(event),
    env: { A: "1" },
    cwd: () => "/work",
  };
  return process;
}

describe("exitOnClosedPipe", () => {
  it("ends the process with 0 when the output's pipe closes, and throws any other error", () => {
    const output = new EventEmitter();
    const exits: number[] = [];
    exitOnClosedPipe(output, (code) => exits.push(code));
    output.emit("error", Object.assign(new Error("closed"), { code: "EPIPE" }));
    expect(exits).toEqual([0]);
    expect(() =>
      output.emit("error", Object.assign(new Error("full"), { code: "ENOSPC" })),
    ).toThrow("full");
    expect(exits).toEqual([0]);
  });
});

describe("ask", () => {
  it("asks only on a terminal", async () => {
    expect(await ask(terminal(false), "Code: ")).toBeUndefined();
    const tty = terminal(true);
    const answer = ask(tty, "Code: ");
    tty.input.write("XSU1-SI2A\n");
    expect(await answer).toBe("XSU1-SI2A");
  });
});

describe("stopSignal", () => {
  it("aborts on SIGINT or SIGTERM", () => {
    for (const name of ["SIGINT", "SIGTERM"]) {
      const process = fakeProcess();
      const signal = stopSignal(process);
      expect(signal.aborted).toBe(false);
      process.emit(name);
      expect(signal.aborted).toBe(true);
    }
  });
});

describe("pause", () => {
  it("waits, or ends early when aborted", async () => {
    await pause(1);
    const stop = new AbortController();
    const waiting = pause(60_000, stop.signal);
    stop.abort();
    await waiting;
  });
});

describe("resolveHost", () => {
  it("gives the addresses of a name, and none for a name that does not resolve", async () => {
    expect(await resolveHost("127.0.0.1")).toEqual(["127.0.0.1"]);
    expect(await resolveHost("nothing.invalid")).toEqual([]);
  });
});

describe("watchFile", () => {
  it("calls once a burst of writes to the file settles, ignores its neighbours, and stops", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-watch-"));
    const path = join(dir, "briefkasten.forward.json");
    let changes = 0;
    const settled = new Promise<void>((resolve) => {
      const stop = watchFile(
        path,
        () => {
          changes += 1;
          stop();
          resolve();
        },
        50,
      );
    });
    await writeFile(join(dir, "other.json"), "{}");
    await writeFile(path, "{}");
    await writeFile(path, "{ }");
    await settled;
    await pause(100);
    expect(changes).toBe(1);
  });
});

describe("nodeDeps", () => {
  it("wires the terminal, the process and the clock", async () => {
    const tty = terminal(false);
    const process = fakeProcess();
    const deps = nodeDeps({
      terminal: tty,
      process,
      openLocal: () => Promise.reject(new Error("unused")),
      serveInstance: () => Promise.reject(new Error("unused")),
      version: "1.0.0",
      skill: "# skill\n",
    });
    deps.io.out("out");
    deps.io.err("err");
    deps.io.exit(3);
    expect(process.exitCode).toBe(3);
    expect(await deps.io.prompt("q")).toBeUndefined();
    expect(deps.env).toEqual({ A: "1" });
    expect(deps.cwd).toBe("/work");
    expect(deps.home).not.toBe("");
    expect(deps.version).toBe("1.0.0");
    expect(deps.skill).toBe("# skill\n");
    expect(deps.now()).toBeGreaterThan(0);
    await deps.sleep(1);
    expect(deps.timeout(60_000).aborted).toBe(false);
    expect(deps.random()).toBeLessThan(1);
    expect(deps.stopped()).toBe(deps.stopped());
    expect(await deps.resolve("localhost")).not.toEqual([]);
    const dir = await mkdtemp(join(tmpdir(), "bk-watch-"));
    deps.watch(join(dir, "a.json"), () => undefined)();
    const fetched = await deps.fetch(new Request("data:text/plain,hi"));
    expect(await fetched.text()).toBe("hi");
    const lines: string[] = [];
    const reading = (async () => {
      for await (const line of deps.lines()) {
        lines.push(line);
      }
    })();
    tty.input.end("a\nb\n");
    await reading;
    expect(lines).toEqual(["a", "b"]);
    expect(tty.written.join("")).toBe("out\nerr\n");
  });
});

describe("acceptTerms", () => {
  it("reads one key in raw mode on a terminal, and puts the mode back", async () => {
    const tty = terminal(true);
    const modes: boolean[] = [];
    const stdin = Object.assign(tty.input, {
      isRaw: false,
      setRawMode: (raw: boolean) => {
        modes.push(raw);
        return tty.input;
      },
    });
    const answer = acceptTerms({ ...tty, stdin });
    tty.input.write("q");
    expect(await answer).toBe("quit");
    expect(modes).toEqual([true, false]);
    expect(tty.written.join("")).toContain("Press Enter to accept, Esc to quit");
  });

  it("asks nothing where keys cannot be read one by one", async () => {
    expect(await acceptTerms(terminal(false))).toBe("no-terminal");
    expect(
      await nodeDeps({
        terminal: terminal(false),
        process: fakeProcess(),
        openLocal: () => Promise.reject(new Error("none")),
        serveInstance: () => Promise.reject(new Error("none")),
        version: "0",
        skill: "",
      }).io.acceptTerms(),
    ).toBe("no-terminal");
  });
});

describe("localInstances", () => {
  it("opens and serves a config with briefkasten's Node server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bk-local-"));
    const config = join(dir, "briefkasten.config.json");
    await writeFile(config, JSON.stringify({ mode: "single" }));
    const { openLocal, serveInstance } = localInstances([dir]);
    const local = await openLocal(config);
    try {
      expect(await local.caller.call("projects.list", {})).toHaveProperty("projects");
      expect(await local.secret("default", "none")).toBeUndefined();
    } finally {
      await local.close();
    }
    const served = await serveInstance({
      configPath: config,
      port: 0,
      host: "127.0.0.1",
      log: () => undefined,
    });
    try {
      expect(served.main.port).toBeGreaterThan(0);
      const answer = await fetch(`http://127.0.0.1:${served.main.port}/api/v1/projects`);
      expect(answer.status).toBe(401);
    } finally {
      await served.close();
    }
  });
});
