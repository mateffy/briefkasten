import { describe, expect, it } from "vitest";
import { NOW } from "../conformance";
import { discord } from "./discord";

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A test key pair standing in for the application's: Discord signs with its own. */
async function keyPair(): Promise<{
  readonly publicKey: string;
  sign(text: string): Promise<string>;
}> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("a key pair");
  }
  return {
    publicKey: hex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    sign: async (text) =>
      hex(
        new Uint8Array(
          await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(text)),
        ),
      ),
  };
}

async function deliver(
  key: Awaited<ReturnType<typeof keyPair>>,
  publicKey: string,
  payload: unknown,
  at = NOW,
): Promise<{
  readonly status: number;
  readonly answer: unknown;
  readonly events: readonly unknown[];
}> {
  const body = JSON.stringify(payload);
  const timestamp = String(at / 1000);
  const instance = discord.create(
    { publicKey },
    { tenant: "t", project: "p", source: "discord", secrets: [], now: () => NOW },
  );
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/x", {
      method: "POST",
      headers: {
        "x-signature-ed25519": await key.sign(`${timestamp}${body}`),
        "x-signature-timestamp": timestamp,
      },
      body,
    }),
    { rest: "" },
  );
  return {
    status: result.response.status,
    answer: await result.response.json(),
    events: result.events,
  };
}

describe("the discord preset", () => {
  it("answers a PING with a PONG, and refuses one with a bad signature, as Discord checks", async () => {
    const key = await keyPair();
    expect(await deliver(key, key.publicKey, { type: 1 })).toEqual({
      status: 200,
      answer: { type: 1 },
      events: [],
    });
    const stranger = await keyPair();
    expect((await deliver(stranger, key.publicKey, { type: 1 })).status).toBe(401);
  });

  it("publishes each fixture as the event and target it names, and defers its answer", async () => {
    const key = await keyPair();
    for (const fixture of discord.preset.fixtures) {
      const result = await deliver(key, key.publicKey, fixture.payload);
      expect(result.status).toBe(200);
      expect(result.answer).toEqual({ type: 5 });
      expect(result.events).toEqual([
        expect.objectContaining({
          event: fixture.expect.event,
          target: fixture.expect.target,
          dedupe: { id: fixture.expect.dedupe, ttlSeconds: 86_400 },
        }),
      ]);
    }
  });

  it("refuses a stale one, and one signed for another application", async () => {
    const key = await keyPair();
    const [fixture] = discord.preset.fixtures;
    expect((await deliver(key, key.publicKey, fixture?.payload, NOW - 3_600_000)).answer).toEqual({
      error: "stale delivery",
    });
    const other = await keyPair();
    expect((await deliver(key, other.publicKey, fixture?.payload)).status).toBe(401);
  });

  it("has no send builders: only Discord can sign", () => {
    expect(discord.deliveries).toEqual({});
    expect(discord.samples).toEqual([]);
    expect(discord.secret?.origin).toBe("none");
  });
});
