import { runCommand } from "citty";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCli } from "./cli";
import { catalogue, type CatalogueCommand } from "./commands";
import { skillCommand, skillDir } from "./skill-command";
import { harness, SKILL } from "./test-kit";

/** The skill as the package ships it. */
const SHIPPED = await readFile(new URL("../SKILL.md", import.meta.url), "utf8");

describe("briefkasten skill", () => {
  it("prints the skill exactly as it is", async () => {
    const h = await harness();
    await runCommand(skillCommand(h.deps), { rawArgs: [] });
    expect(`${h.io.out.join("\n")}\n`).toBe(SKILL);
    expect(h.io.exitCode).toBe(0);
  });

  it("says where --install writes it: Claude Code's skills folder, or --dir", async () => {
    const h = await harness();
    await runCommand(skillCommand(h.deps), { rawArgs: ["--path"] });
    await runCommand(skillCommand(h.deps), { rawArgs: ["--path", "--dir", "skills/bk", "--json"] });
    await runCommand(skillCommand(h.deps), { rawArgs: ["--path", "--dir", "/opt/bk"] });
    expect(h.io.out).toEqual([
      join(h.dir, ".claude", "skills", "briefkasten", "SKILL.md"),
      JSON.stringify({ path: join(h.dir, "skills", "bk", "SKILL.md") }, null, 2),
      "/opt/bk/SKILL.md",
    ]);
    expect(skillDir(h.deps, undefined)).toBe(join(h.dir, ".claude", "skills", "briefkasten"));
  });

  it("installs it, making the folders, and leaves the same file as it is", async () => {
    const h = await harness();
    const path = join(h.dir, ".claude", "skills", "briefkasten", "SKILL.md");
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install"] });
    expect(await readFile(path, "utf8")).toBe(SKILL);
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install"] });
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install", "--json"] });
    expect(h.io.out).toEqual([
      `installed the skill at ${path}`,
      `${path} is the current skill already`,
      JSON.stringify({ path, status: "unchanged" }, null, 2),
    ]);
    expect(h.io.answers).toEqual([]);
  });

  it("asks before it replaces a different file, and replaces it on yes", async () => {
    const h = await harness();
    const dir = join(h.dir, "bk");
    const path = join(dir, "SKILL.md");
    await mkdir(dir);
    await writeFile(path, "mine\n");
    h.io.answers.push("no");
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install", "--dir", dir] });
    expect(h.io.err).toEqual([`error: ${path} exists and differs; left as it is`]);
    expect(h.io.exitCode).toBe(1);
    expect(await readFile(path, "utf8")).toBe("mine\n");

    h.io.answers.push(" Yes ");
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install", "--dir", dir] });
    expect(h.io.out).toEqual([`replaced the skill at ${path}`]);
    expect(await readFile(path, "utf8")).toBe(SKILL);
  });

  it("refuses to replace a different file with no terminal, unless --force", async () => {
    const h = await harness();
    const path = join(h.dir, "SKILL.md");
    await writeFile(path, "mine\n");
    await runCommand(skillCommand(h.deps), { rawArgs: ["--install", "--dir", ".", "--json"] });
    expect(JSON.parse(h.io.out[0] ?? "")).toEqual({
      error: {
        code: "conflict",
        message: `${path} exists and differs; run with --force to overwrite it`,
      },
    });
    expect(await readFile(path, "utf8")).toBe("mine\n");

    await runCommand(skillCommand(h.deps), {
      rawArgs: ["--install", "--dir", ".", "--force", "--json"],
    });
    expect(h.io.out[1]).toBe(JSON.stringify({ path, status: "replaced" }, null, 2));
    expect(await readFile(path, "utf8")).toBe(SKILL);
  });
});

/** One `briefkasten …` call in the skill: the command and subcommand words, and its flags. */
interface Use {
  readonly line: string;
  readonly words: readonly string[];
  readonly flags: readonly string[];
}

/** The shell in the skill: its bash code blocks, and its inline code. Continued lines are joined. */
function shellOf(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^ *```bash\n([\s\S]*?)^ *```$/gm)].map((m) =>
    (m[1] ?? "").replace(/\\\n\s*/g, " "),
  );
  const prose = markdown.replace(/^ *```[\s\S]*?^ *```$/gm, "");
  const inline = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
  return [...blocks.flatMap((block) => block.split("\n")), ...inline];
}

/**
 * Every `briefkasten` call in a line of shell: the words after it up to the end of that command
 * (a pipe, `;`, `&&`, `)`, a redirection or `&`), and the `--flags` among them. The package names
 * and paths that contain the word (`@briefkasten/cli`, `~/.cache/briefkasten/…`) are no calls.
 */
function usesOf(line: string): Use[] {
  // A quoted argument is one word, whatever it holds (a glob, a JSON body, a shell command).
  const unquoted = line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "Q");
  return [
    ...unquoted.matchAll(/(?<![\w@/.-])briefkasten(?![\w/.-])((?:[^|;&)>]|&(?!&)(?=\S))*)/g),
  ].map((m) => {
    const tokens = (m[1] ?? "")
      .trim()
      .split(/\s+/)
      .filter((token) => token !== "");
    const firstFlag = tokens.findIndex((token) => token.startsWith("-"));
    return {
      line,
      words: firstFlag === -1 ? tokens : tokens.slice(0, firstFlag),
      flags: tokens
        .filter((token) => token.startsWith("--"))
        .map((token) => token.slice(2).split("=")[0] ?? ""),
    };
  });
}

/** What is wrong with one call, against the CLI's own commands. */
function problemsOf(
  use: Use,
  commands: readonly CatalogueCommand[],
  globalFlags: readonly string[],
): string[] {
  let level = commands;
  let flags = globalFlags;
  for (const word of use.words) {
    if (level.length === 0 || word.startsWith("<")) {
      // A positional, or a placeholder (`briefkasten <command>`).
      break;
    }
    const command = level.find((each) => each.name === word);
    if (command === undefined) {
      return [`${use.line}: no command ${word}`];
    }
    flags = [...globalFlags, ...command.flags.map((flag) => flag.name)];
    level = command.subcommands;
  }
  if (level.length > 0 && use.words.length > 0 && !(use.words.at(-1) ?? "").startsWith("<")) {
    return [`${use.line}: ${use.words.join(" ")} needs a subcommand`];
  }
  return use.flags.filter((flag) => !flags.includes(flag)).map((flag) => `${use.line}: --${flag}`);
}

describe("the agent skill (SKILL.md)", async () => {
  const h = await harness();
  const listed = await catalogue(buildCli(h.deps), "0");
  const uses = shellOf(SHIPPED).flatMap(usesOf);

  it("starts with Agent Skills frontmatter: its name, and a description that says when to use it", () => {
    const match = /^---\nname: (.+)\ndescription: (.+)\n---\n\n# briefkasten\n/.exec(SHIPPED);
    expect(match?.[1]).toBe("briefkasten");
    const description = match?.[2] ?? "";
    expect(description).toMatch(/^Receive/);
    expect(description).toContain("Use when");
    expect(description.length).toBeLessThanOrEqual(1024);
    for (const word of ["GitHub", "Linear", "Sentry", "PostHog", "Nightwatch", "webhooks"]) {
      expect(description).toContain(word);
    }
    // A plain YAML scalar: nothing YAML would read as a nested map, a comment or a tag.
    expect(description).not.toMatch(/: | #|[<>]/);
    // One newline at the end, which `briefkasten skill` prints back exactly.
    expect(SHIPPED.endsWith("\n")).toBe(true);
    expect(SHIPPED.endsWith("\n\n")).toBe(false);
  });

  it("calls the CLI only with commands and flags the CLI has", () => {
    expect(uses.length).toBeGreaterThan(50);
    expect(uses.flatMap((use) => problemsOf(use, listed.commands, listed.globalFlags))).toEqual([]);
  });

  it("finds a wrong command, subcommand or flag", () => {
    const check = (line: string): string[] =>
      usesOf(line).flatMap((use) => problemsOf(use, listed.commands, listed.globalFlags));
    expect(check("briefkasten nope")).toEqual(["briefkasten nope: no command nope"]);
    expect(check("briefkasten source")).toEqual(["briefkasten source: source needs a subcommand"]);
    expect(check("briefkasten listen --nope")).toEqual(["briefkasten listen --nope: --nope"]);
    expect(check("briefkasten --version && briefkasten <command> --help")).toEqual([]);
  });

  it("covers what an agent needs: sign-in, sources per provider, listening, routes, the skill itself", () => {
    const called = new Set(uses.map((use) => use.words.slice(0, 2).join(" ")));
    const calledOnce = new Set(uses.map((use) => use.words[0]));
    for (const command of [
      "project add",
      "source add",
      "source set",
      "source test",
      "source samples",
      "event show",
      "token create",
      "token rm",
      "route set",
      "source rm",
      "project rm",
    ]) {
      expect(called).toContain(command);
    }
    for (const command of ["login", "whoami", "send", "listen", "events", "skill"]) {
      expect(calledOnce).toContain(command);
    }
    expect(SHIPPED).toContain("This skill is also printed by `briefkasten skill`");
    for (const adapter of ["github", "linear", "sentry", "posthog", "nightwatch", "generic"]) {
      // A cell of the adapters' table, padded to its column.
      expect(SHIPPED).toMatch(new RegExp(`\\| \`${adapter}\` +\\|`));
    }
    for (const adapter of ["github", "linear", "posthog", "generic"]) {
      expect(SHIPPED).toContain(`source add ${adapter}`);
    }
    for (const flag of [
      "--no-wait",
      "--code",
      "--device",
      "--accept-terms",
      "--mfa",
      "--since",
      "--once",
      "--timeout",
      "--exec",
      "--filter",
      "--scope",
    ]) {
      expect(SHIPPED).toContain(flag);
    }
    // The workarounds the CLI made needless stay out: no waiting for a listener to connect.
    expect(SHIPPED).not.toMatch(/\bsleep \d/);
    expect(SHIPPED).toContain('gh api --method POST "repos/$REPO/hooks"');
    expect([...SHIPPED.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual([
      "1. Set up with the user",
      "2. Configure the webhooks you need",
      "3. Listen",
      "4. Routes and subscribers",
      "5. From code",
      "6. Recipes",
      "7. Troubleshooting",
      "Safety",
    ]);
  });

  it("names no real company or project in its examples", () => {
    const repos = [...SHIPPED.matchAll(/(?:REPO=|--repo |repos\/)([\w.-]+\/[\w.-]+)/g)].map(
      (m) => m[1],
    );
    const projects = [...SHIPPED.matchAll(/(?:PROJECT=|--project |project add )([\w-]+)/g)].map(
      (m) => m[1],
    );
    const emails = [...SHIPPED.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)].map((m) => m[0]);
    expect(repos.length).toBeGreaterThan(3);
    expect(new Set(repos)).toEqual(new Set(["acme/shop"]));
    expect(new Set(projects)).toEqual(new Set(["acme-shop"]));
    expect(new Set(emails)).toEqual(new Set(["you@example.com"]));
  });
});
