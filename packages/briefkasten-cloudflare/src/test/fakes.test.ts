import { canonicalJson, verifyEd25519 } from "briefkasten";
import { describe, expect, it } from "vitest";
import { desiredConfig, fakeEnv, fakeSql, fakeState, githubDelivery, signingKeys } from "./fakes";

/**
 * The fakes' own guards: the parts of the Workers runtime the unit tests do not reach on the
 * way, checked here so a fake fails loudly instead of answering wrong.
 */

describe("fakeSql", () => {
  it("runs a script of several statements, writes, and reads rows", () => {
    const sql = fakeSql();
    expect(sql.exec("CREATE TABLE a (x INTEGER); CREATE TABLE b (y TEXT)").toArray()).toEqual([]);
    expect(sql.exec("INSERT INTO a (x) VALUES (?)", 7).toArray()).toEqual([]);
    expect(sql.exec("SELECT x FROM a").toArray()).toEqual([{ x: 7 }]);
  });
});

describe("fakeState", () => {
  it("accepts only its own fake sockets", () => {
    const state = fakeState();
    expect(() =>
      state.acceptWebSocket({
        send: () => undefined,
        close: () => undefined,
        serializeAttachment: () => undefined,
        deserializeAttachment: () => undefined,
      }),
    ).toThrow("not a fake socket");
  });
});

describe("fakeEnv", () => {
  it("has no Durable Objects unless the test gives them", async () => {
    const env = fakeEnv();
    const stub = env.TENANTS.get(env.TENANTS.idFromName("acme"));
    await expect(stub.fetch(new Request("http://do/"))).rejects.toThrow("no such object");
  });
});

describe("signingKeys", () => {
  it("signs a desired config so its public key verifies it", async () => {
    const keys = await signingKeys();
    const config = await desiredConfig("acme", 1);
    const signature = await keys.sign(config);
    expect(await verifyEd25519(keys.publicKey, canonicalJson(config), signature)).toBe(true);
  });
});

describe("githubDelivery", () => {
  it("signs the adapter's sample of an event, and refuses an event it has no sample of", async () => {
    const delivery = await githubDelivery("push");
    expect(delivery.headers["x-github-event"]).toBe("push");
    await expect(githubDelivery("nope")).rejects.toThrow("no github sample nope");
  });
});
