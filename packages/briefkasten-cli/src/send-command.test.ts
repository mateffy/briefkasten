import { github } from "@briefkasten/adapter-github";
import { briefkasten } from "briefkasten";
import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { durationOf, sendCommand } from "./send-command";
import { harness, json, on, type Harness } from "./test-kit";

const SECRET = "whsec_github";
const HOOK = "https://hooks.example/t/acme/hooks/default/gh";

function source(options: Readonly<Record<string, unknown>> = {}) {
  return {
    project: "default",
    name: "gh",
    adapter: "github",
    options,
    hookUrl: HOOK,
  };
}

/** A remote target whose source posts to an embedded app that verifies it as GitHub's. */
function remote(h: Harness, options: Readonly<Record<string, unknown>> = {}) {
  const hooks = briefkasten({ sources: { gh: github({ secret: SECRET }) }, log: () => undefined });
  const seen: { event: string; repo: string; title: string }[] = [];
  hooks.on("gh:**", (event) => {
    const body = event.body;
    const pull = Reflect.get(Object(body), "pull_request");
    seen.push({
      event: event.event,
      repo: String(Reflect.get(Object(Reflect.get(Object(body), "repository")), "full_name")),
      title: String(Reflect.get(Object(pull), "title") ?? ""),
    });
  });
  h.routes.push(
    on("GET", "/api/v1/projects/default/sources", () => json({ sources: [source(options)] })),
  );
  h.routes.push((request) =>
    new URL(request.url).pathname === "/t/acme/hooks/default/gh" ? hooks.fetch(request) : undefined,
  );
  return { hooks, seen };
}

async function sendWith(h: Harness, args: readonly string[]): Promise<void> {
  await runCommand(sendCommand(h.deps), { rawArgs: ["gh", ...args] });
}

describe("briefkasten send", () => {
  it("posts a real signed delivery of the asked event, with values set, that the receiver verifies", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const { hooks, seen } = remote(h);
    await sendWith(h, [
      "--secret",
      SECRET,
      "--event",
      "pull_request.opened",
      "--set",
      "pull_request.title=Fix login",
      "--set=repository.full_name=acme/api",
    ]);
    await hooks.idle();
    expect(h.io.err).toEqual([]);
    expect(h.io.out).toEqual([`sent github pull_request.opened to ${HOOK}: 202`]);
    expect(seen).toEqual([{ event: "pull_request.opened", repo: "acme/api", title: "Fix login" }]);
  });

  it("sends the adapter's first event by default, or a whole payload given as JSON", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const { hooks, seen } = remote(h);
    await sendWith(h, ["--secret", SECRET]);
    const payload = JSON.stringify({
      action: "opened",
      number: 1,
      pull_request: {
        number: 1,
        state: "open",
        title: "From JSON",
        html_url: "https://github.com/acme/web/pull/1",
        user: { login: "ada" },
        head: { ref: "a", sha: "b" },
        base: { ref: "main" },
      },
      repository: {
        id: 1,
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        default_branch: "main",
      },
    });
    await sendWith(h, ["--secret", SECRET, "--event", "pull_request.opened", "--json", payload]);
    await hooks.idle();
    expect(seen.map((each) => `${each.event} ${each.repo} ${each.title}`)).toEqual([
      "push acme/shop ",
      "pull_request.opened acme/web From JSON",
    ]);
  });

  it("reads a local target's secret from its config", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    h.local.answer = () => ({ sources: [source()] });
    h.local.secrets["acme-shop/gh"] = SECRET;
    const { hooks, seen } = remote(h);
    await sendWith(h, ["--project", "acme-shop", "--url", HOOK]);
    await hooks.idle();
    expect(h.local.calls).toEqual([{ id: "sources.list", input: { project: "acme-shop" } }]);
    expect(seen).toHaveLength(1);
  });

  it("keeps sending every 5s until --count, on the clock", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const { hooks, seen } = remote(h);
    const start = h.clock.now;
    await sendWith(h, ["--secret", SECRET, "--every", "5s", "--count", "3"]);
    await hooks.idle();
    expect(seen).toHaveLength(3);
    expect(h.clock.now - start).toBe(10_000);
  });

  it("with --every and no --count, sends until it is stopped", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const { hooks, seen } = remote(h);
    h.routes.unshift((request) => {
      if (request.method === "POST" && h.requests.length >= 5) {
        h.abort.abort();
      }
      return undefined;
    });
    await sendWith(h, ["--secret", SECRET, "--every", "500ms"]);
    await hooks.idle();
    expect(seen).toHaveLength(4);
  });

  it("simulates traffic with --random: random events of the adapter, the source's repositories, numbers, titles and authors", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const { hooks, seen } = remote(h, { repos: ["acme/only", 3] });
    await sendWith(h, ["--secret", SECRET, "--random", "--count", "6"]);
    await hooks.idle();
    expect(seen).toHaveLength(6);
    expect(new Set(seen.map((each) => each.event)).size).toBeGreaterThan(2);
    expect(new Set(seen.map((each) => each.repo))).toEqual(new Set(["acme/only"]));
    const again = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const replayed = remote(again, { repos: ["acme/only", 3] });
    await sendWith(again, ["--secret", SECRET, "--random", "--count", "6"]);
    await replayed.hooks.idle();
    expect(replayed.seen).toEqual(seen);
    const fixed = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    const pinned = remote(fixed);
    await sendWith(fixed, [
      "--secret",
      SECRET,
      "--random",
      "--event",
      "issues.opened",
      "--count",
      "2",
    ]);
    await pinned.hooks.idle();
    expect(pinned.seen.map((each) => each.event)).toEqual(["issues.opened", "issues.opened"]);
  });

  it("says a refused delivery and fails, and names what is missing", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    remote(h);
    await sendWith(h, ["--secret", "wrong"]);
    expect(h.io.out[0]).toMatch(/^refused github push to .*: 401 \{"error"/);
    expect(h.io.err).toEqual(["error: 1 delivery was refused"]);
    expect(h.io.exitCode).toBe(1);

    const twice = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    remote(twice);
    await sendWith(twice, ["--secret", "wrong", "--count", "2"]);
    expect(twice.io.err).toEqual(["error: 2 deliveries were refused"]);

    const cases: [readonly string[], string][] = [
      [[], "the target does not show gh's secret: pass it with --secret"],
      [
        ["--secret", SECRET, "--event", "star"],
        "github has no event star to send (it has: push, pull_request.opened",
      ],
      [["--secret", SECRET, "--project", "other"], "no source gh in project other"],
      [
        ["--secret", SECRET, "--every", "soon"],
        "--every takes a duration such as 5s, 500ms or 2m, not soon",
      ],
      [["--secret", SECRET, "--count", "0"], "--count takes a whole number of deliveries, not 0"],
      [["--secret", SECRET, "--set", "novalue"], "--set takes key=value, not novalue"],
    ];
    for (const [args, message] of cases) {
      const each = await harness({
        BRIEFKASTEN_URL: "https://a.example",
        BRIEFKASTEN_TOKEN: "tok",
      });
      remote(each);
      each.routes.push(on("GET", "/api/v1/projects/other/sources", () => json({ sources: [] })));
      await sendWith(each, args);
      expect(each.io.err.join("\n")).toContain(message);
    }
  });

  it("names the adapters it can build for an adapter it cannot", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    h.routes.push(
      on("GET", "/api/v1/projects/default/sources", () =>
        json({ sources: [{ ...source(), adapter: "gitlab" }] }),
      ),
    );
    await sendWith(h, ["--secret", SECRET]);
    expect(h.io.err).toEqual([
      "error: the CLI cannot build gitlab deliveries (it can: generic, github, linear, nightwatch, posthog, sentry)",
    ]);
  });
});

describe("durationOf", () => {
  it("reads milliseconds, seconds, minutes and hours", () => {
    expect(durationOf("500ms")).toBe(500);
    expect(durationOf("1.5s")).toBe(1500);
    expect(durationOf("2m")).toBe(120_000);
    expect(durationOf("1h")).toBe(3_600_000);
    expect(() => durationOf("0s")).toThrow("--every");
  });
});
