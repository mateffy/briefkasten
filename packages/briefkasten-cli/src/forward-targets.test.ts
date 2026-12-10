import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newWebhookSecret } from "briefkasten";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { forwardingOf, forwardsOf, type Forwarding, type ForwardsQuery } from "./forward-targets";
import type { Notice } from "./output";
import { harness, type Harness } from "./test-kit";

const TARGET = "http://127.0.0.1:3000/hooks";
const SECRET = newWebhookSecret((size) => Uint8Array.from({ length: size }, (_, index) => index));

const StatusLine = z.record(z.string(), z.unknown());

/** The status lines a run wrote, read as JSON. */
function lines(h: Harness): Record<string, unknown>[] {
  return h.io.err.map((line) => {
    const parsed: unknown = JSON.parse(line);
    return StatusLine.parse(parsed);
  });
}

/** A notice that keeps each status line, with its words, as JSON on the harness's stderr. */
function noticeOf(h: Harness): Notice {
  return (type, words, fields) => h.io.err.push(JSON.stringify({ type, words, ...fields }));
}

const QUIET = { noAck: false, quiet: false, verbose: false };

async function forwardsOfFile(
  h: Harness,
  value: unknown,
  name = "briefkasten.forward.json",
): Promise<void> {
  await writeFile(join(h.dir, name), JSON.stringify(value), { mode: 0o600 });
}

const NONE: ForwardsQuery = { noForwards: false, allowPrivate: false };

describe("what a run forwards to", () => {
  it("forwards nothing when no flag and no file says where", async () => {
    const h = await harness();
    expect(await forwardsOf(h.deps, NONE)).toEqual({ forwards: [], inline: [] });
    expect(await forwardsOf(h.deps, { ...NONE, noForwards: true })).toEqual({
      forwards: [],
      inline: [],
    });
  });

  it("makes one target of --forward-to, named default, with a secret it prints once", async () => {
    const h = await harness();
    const result = await forwardsOf(h.deps, { ...NONE, inline: TARGET });
    expect(result.forwards.map((forward) => forward.name)).toEqual(["default"]);
    expect(result.inline).toEqual(result.forwards);
    expect(result.forwards[0]?.as).toBe("standard-webhooks");
    expect(result.minted).toMatch(/^whsec_/);
    expect(result.forwards[0]?.secrets).toEqual([result.minted]);
  });

  it("takes the shape and the timeout from the flags, and no secret for a raw target", async () => {
    const h = await harness();
    h.hosts["app.example"] = ["93.184.216.34"];
    // A secret from the environment is for signed forwards; a raw one just goes without it.
    const result = await forwardsOf(h.deps, {
      ...NONE,
      inline: "https://app.example/hooks",
      shape: "raw",
      secret: SECRET,
      timeoutSeconds: 5,
    });
    expect(result.minted).toBeUndefined();
    expect(result.forwards[0]).toMatchObject({ as: "raw", secrets: [], timeoutSeconds: 5 });
  });

  it("reads the file beside the person, and adds --forward-to to it", async () => {
    const h = await harness();
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET, secret: SECRET }] });
    const file = await forwardsOf(h.deps, NONE);
    expect(file.forwards.map((forward) => forward.name)).toEqual(["shop"]);
    expect(file.file).toBe(join(h.dir, "briefkasten.forward.json"));
    expect(file.warning).toBeUndefined();
    const both = await forwardsOf(h.deps, {
      ...NONE,
      inline: "http://localhost:3000/x",
      secret: SECRET,
    });
    expect(both.forwards.map((forward) => forward.name)).toEqual(["shop", "default"]);
  });

  it("leaves the file out with --no-forwards, and reads the one --forwards-file names", async () => {
    const h = await harness();
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET, secret: SECRET }] });
    expect(await forwardsOf(h.deps, { ...NONE, noForwards: true })).toEqual({
      forwards: [],
      inline: [],
    });
    await forwardsOfFile(
      h,
      { forwards: [{ name: "other", to: TARGET, secret: SECRET }] },
      "elsewhere.json",
    );
    const named = await forwardsOf(h.deps, {
      ...NONE,
      path: join(h.dir, "elsewhere.json"),
      noForwards: true,
    });
    expect(named.forwards.map((forward) => forward.name)).toEqual(["other"]);
  });

  it("refuses a named file that is missing, is not JSON, or breaks a rule", async () => {
    const h = await harness();
    await expect(
      forwardsOf(h.deps, { ...NONE, path: join(h.dir, "missing.json") }),
    ).rejects.toThrow("missing.json: no such file");
    await writeFile(join(h.dir, "bad.json"), "{nope");
    await expect(forwardsOf(h.deps, { ...NONE, path: join(h.dir, "bad.json") })).rejects.toThrow(
      "bad.json: not JSON",
    );
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET }] }, "unsigned.json");
    await expect(
      forwardsOf(h.deps, { ...NONE, path: join(h.dir, "unsigned.json") }),
    ).rejects.toThrow('unsigned.json: the forward "shop" needs a secret');
  });

  it("warns once when others can read a file that holds secrets", async () => {
    const h = await harness();
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET, secret: SECRET }] });
    const path = join(h.dir, "briefkasten.forward.json");
    await chmod(path, 0o644);
    expect((await forwardsOf(h.deps, NONE)).warning).toBe(
      `${path} holds secrets and other users can read it: chmod 600 ${path}`,
    );
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET, as: "raw" }] });
    await chmod(path, 0o644);
    expect((await forwardsOf(h.deps, NONE)).warning).toBeUndefined();
  });

  it("refuses an inline target whose name the file already has", async () => {
    const h = await harness();
    await forwardsOfFile(h, { forwards: [{ name: "default", to: TARGET, secret: SECRET }] });
    await expect(forwardsOf(h.deps, { ...NONE, inline: TARGET, secret: SECRET })).rejects.toThrow(
      "already has one named",
    );
  });

  it("refuses a private target unless --allow-private says otherwise", async () => {
    const h = await harness();
    const query = { ...NONE, inline: "http://10.0.0.5:3000/hooks", secret: SECRET };
    await expect(forwardsOf(h.deps, query)).rejects.toThrow("private or link-local");
    const allowed = await forwardsOf(h.deps, { ...query, allowPrivate: true });
    expect(allowed.forwards[0]?.to).toBe("http://10.0.0.5:3000/hooks");
  });

  it("looks up a target's name, and refuses one that resolves into a private network", async () => {
    const h = await harness();
    h.hosts["devbox.example"] = ["100.64.0.7"];
    const query = { ...NONE, inline: "http://devbox.example:3000/hooks", secret: SECRET };
    await expect(forwardsOf(h.deps, query)).rejects.toThrow(
      'the forward "default": devbox.example resolves to 100.64.0.7, a private or link-local address',
    );
    expect((await forwardsOf(h.deps, { ...query, allowPrivate: true })).forwards).toHaveLength(1);
    await expect(
      forwardsOf(h.deps, { ...query, inline: "http://nowhere.example/hooks" }),
    ).rejects.toThrow("nowhere.example does not resolve");
  });
});

describe("reading the file again", () => {
  async function running(): Promise<{ h: Harness; fwd: Forwarding; path: string }> {
    const h = await harness();
    await forwardsOfFile(h, { forwards: [{ name: "shop", to: TARGET, secret: SECRET }] });
    const query = { ...NONE, inline: "http://localhost:3000/x", secret: SECRET };
    const fwd = forwardingOf(h.deps, query, await forwardsOf(h.deps, query), QUIET);
    return { h, fwd, path: join(h.dir, "briefkasten.forward.json") };
  }

  it("watches the file it read, and none with --forward-to alone", async () => {
    const { fwd, path } = await running();
    expect(fwd.watched?.path).toBe(path);
    const h = await harness();
    const query = { ...NONE, inline: TARGET };
    expect(forwardingOf(h.deps, query, await forwardsOf(h.deps, query), QUIET).watched).toBe(
      undefined,
    );
  });

  it("takes the file's new forwards, keeping --forward-to's, and says so", async () => {
    const { h, fwd } = await running();
    await forwardsOfFile(h, {
      forwards: [
        { name: "shop", to: TARGET, secret: SECRET },
        { name: "tenant-b", to: "http://127.0.0.1:9000/b", secret: SECRET },
      ],
    });
    await fwd.watched?.reload(noticeOf(h));
    expect(fwd.forwards.map((forward) => forward.name)).toEqual(["shop", "tenant-b", "default"]);
    expect(lines(h)).toEqual([
      expect.objectContaining({ type: "reload", forwards: ["shop", "tenant-b", "default"] }),
    ]);
  });

  it("keeps the forwards it had when the file is now wrong or gone, and says why", async () => {
    const { h, fwd, path } = await running();
    const before = fwd.forwards;
    await writeFile(path, "{nope");
    await fwd.watched?.reload(noticeOf(h));
    await forwardsOfFile(h, { forwards: [{ name: "x", to: "http://10.0.0.1/", secret: SECRET }] });
    await fwd.watched?.reload(noticeOf(h));
    expect(fwd.forwards).toBe(before);
    expect(lines(h).map((line) => line["type"])).toEqual(["error", "error"]);
    expect(lines(h)[0]?.["message"]).toBe(`${path}: not JSON`);
    expect(String(lines(h)[1]?.["words"])).toContain("the forwards stay as they were");
  });
});
