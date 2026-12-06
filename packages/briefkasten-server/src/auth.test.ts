import {
  BriefkastenError,
  DeviceFlowError,
  sha256Hex,
  toBase64Url,
  type Principal,
  type TokenVerifier,
} from "briefkasten";
import { describe, expect, it } from "vitest";
import { Login, sessionVerifier, signedVerifier, staticVerifier, verifyToken } from "./auth";
import { NOW, memoryConfig, outbox, settingsFor, tenant, tokenFor } from "./test-kit";
import { memoryStores } from "./memory";
import { stateOf, type GatewayState } from "./state";

const MANAGER: Principal = {
  kind: "tenant",
  tenant: "default",
  scope: "manage",
  name: "ada",
  project: null,
  filters: [],
};

async function stateWith(
  document: Record<string, unknown>,
  owners: readonly string[] = [],
): Promise<GatewayState> {
  const settings = await settingsFor({
    mode: "personal",
    server: { port: 3000, publicUrl: "https://h.example/" },
    ...document,
  });
  return stateOf(
    await memoryConfig(settings, [
      tenant("default", { owners, tokens: { watcher: await tokenFor("sub-token", "subscribe") } }),
    ]).load(),
  );
}

function login(state: GatewayState, options: { mailer?: boolean } = {}) {
  const clock = { now: NOW };
  const { kv } = memoryStores({ now: () => clock.now });
  let call = 0;
  const mail = outbox();
  const flow = new Login({
    kv,
    runtime: {
      now: () => clock.now,
      random: (size) => {
        call += 1;
        return new Uint8Array(size).fill(call);
      },
    },
    state: () => state,
    ...(options.mailer === false ? {} : { mailer: mail }),
  });
  return { flow, kv, clock, mail };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "no refusal";
  } catch (error) {
    return error instanceof BriefkastenError
      ? `${error.code}: ${error.message}`
      : error instanceof DeviceFlowError
        ? error.code
        : String(error);
  }
}

describe("static tokens", () => {
  it("are known by their hash", async () => {
    const state = await stateWith({});
    const verifier = staticVerifier(() => state);
    expect(await verifier.verify("sub-token")).toMatchObject({
      kind: "tenant",
      scope: "subscribe",
      name: "watcher",
    });
    expect(await verifier.verify("other")).toBeUndefined();
  });
});

describe("sessions", () => {
  it("are known by their access token while it lasts", async () => {
    const { flow, kv, clock } = login(await stateWith({}));
    const tokens = await flow.session("default", "ada");
    const verifier = sessionVerifier(kv);
    expect(await verifier.verify(tokens.access_token)).toEqual(MANAGER);
    expect(await verifier.verify("bka_unknown")).toBeUndefined();
    expect(await verifier.verify("sub-token")).toBeUndefined();
    clock.now += 3601 * 1000;
    expect(await verifier.verify(tokens.access_token)).toBeUndefined();
  });

  it("refresh once and end", async () => {
    const { flow } = login(await stateWith({}));
    const tokens = await flow.session("default", "ada");
    const next = await flow.refresh(tokens.refresh_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(await refusal(flow.refresh(tokens.refresh_token))).toBe(
      "unauthorized: the session ended: sign in again",
    );
    await flow.logout(next.refresh_token);
    expect(await refusal(flow.refresh(next.refresh_token))).toBe(
      "unauthorized: the session ended: sign in again",
    );
  });
});

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error("Ed25519 makes a key pair");
  }
  const publicKey = toBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  );
  const sign = async (claims: unknown): Promise<string> => {
    const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
    const signature = new Uint8Array(
      await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(payload)),
    );
    return `bks1.${payload}.${toBase64Url(signature)}`;
  };
  return { publicKey, sign };
}

describe("signed tokens", () => {
  it("are known when the control plane's key signed them and they have not expired", async () => {
    const keys = await signer();
    const state = await stateWith({ controlPlane: { keys: { k1: keys.publicKey } } });
    const verifier = signedVerifier(
      () => state,
      () => NOW,
    );
    const claims = {
      tenant: "t_acme",
      scope: "subscribe",
      name: "laptop",
      exp: NOW / 1000 + 60,
      kid: "k1",
    };
    expect(await verifier.verify(await keys.sign(claims))).toEqual({
      kind: "tenant",
      tenant: "t_acme",
      scope: "subscribe",
      name: "laptop",
      project: null,
      filters: [],
    });
    expect(await verifier.verify(await keys.sign({ ...claims, exp: NOW / 1000 }))).toBeUndefined();
    expect(await verifier.verify(await keys.sign({ ...claims, kid: "k2" }))).toBeUndefined();
    expect(await verifier.verify(await keys.sign({ scope: "subscribe" }))).toBeUndefined();
    const forged = await (await signer()).sign(claims);
    expect(await verifier.verify(forged)).toBeUndefined();
    expect(await verifier.verify("bks1.%%%.x")).toBeUndefined();
    expect(await verifier.verify("bks1.")).toBeUndefined();
    expect(await verifier.verify("other")).toBeUndefined();
    const stateWithout = await stateWith({});
    const keyless = signedVerifier(
      () => stateWithout,
      () => NOW,
    );
    expect(await keyless.verify(await keys.sign(claims))).toBeUndefined();
  });
});

describe("verifyToken", () => {
  it("asks each verifier in turn", async () => {
    const none: TokenVerifier = { verify: () => Promise.resolve(undefined) };
    const admin: TokenVerifier = {
      verify: () => Promise.resolve({ kind: "admin" as const, name: "root" }),
    };
    expect(await verifyToken([none, admin], "t")).toEqual({ kind: "admin", name: "root" });
    expect(await verifyToken([none], "t")).toBeUndefined();
  });
});

describe("email codes", () => {
  it("are offered with a mailer and email sign-in on", async () => {
    expect(login(await stateWith({ auth: { email: true } })).flow.methods()).toEqual([
      "email_code",
      "token",
    ]);
    expect(
      login(await stateWith({ auth: { email: true } }), { mailer: false }).flow.methods(),
    ).toEqual(["token"]);
    expect(login(await stateWith({ auth: { device: true } })).flow.methods()).toEqual([
      "device_code",
      "token",
    ]);
    const { flow } = login(await stateWith({}));
    expect(await refusal(flow.emailStart("a@example.com"))).toBe(
      "unavailable: this instance does not offer email code sign-in",
    );
  });

  it("go to an owner, answer the same to anyone else, and sign the owner in", async () => {
    const { flow, mail } = login(await stateWith({ auth: { email: true } }, ["Ada@Example.com"]));
    const stranger = await flow.emailStart("eve@example.com");
    expect(mail.sent).toEqual([]);
    expect(stranger.message).toBe("we've sent you an email with an auth code [expires in 10m]");
    expect(await refusal(flow.emailVerify(stranger.login_id, "XXXX-XXXX"))).toBe(
      "unauthorized: the code is wrong",
    );
    const started = await flow.emailStart("ada@example.com");
    const code = /code is (\S+)\./.exec(mail.sent[0]?.text ?? "")?.[1] ?? "";
    expect(mail.sent[0]).toMatchObject({
      to: "ada@example.com",
      subject: `Your briefkasten sign-in code: ${code}`,
    });
    const signedIn = await flow.emailVerify(started.login_id, code.toLowerCase().replace("-", " "));
    expect(signedIn).toMatchObject({
      status: "signed_in",
      tenant: "default",
      welcome: "welcome to briefkasten [default, self-hosted]",
    });
    expect(await refusal(flow.emailVerify(started.login_id, code))).toBe(
      "unauthorized: the sign-in request expired: start again",
    );
  });

  it("allow five tries, then the request is gone", async () => {
    const { flow, mail } = login(await stateWith({ auth: { email: true } }, ["ada@example.com"]));
    const started = await flow.emailStart("ada@example.com");
    for (let attempt = 1; attempt < 5; attempt++) {
      expect(await refusal(flow.emailVerify(started.login_id, "WRONG-CODE"))).toBe(
        "unauthorized: the code is wrong",
      );
    }
    expect(await refusal(flow.emailVerify(started.login_id, "WRONG-CODE"))).toBe(
      "unauthorized: the code is wrong",
    );
    const code = /code is (\S+)\./.exec(mail.sent[0]?.text ?? "")?.[1] ?? "";
    expect(await refusal(flow.emailVerify(started.login_id, code))).toBe(
      "unauthorized: the sign-in request expired: start again",
    );
  });

  it("are refused when the instance does not offer them", async () => {
    const { flow } = login(await stateWith({}));
    expect(await refusal(flow.emailVerify("req", "code"))).toBe(
      "unavailable: this instance does not offer email code sign-in",
    );
  });
});

describe("device codes", () => {
  it("wait for a manager's approval, ask a hurried client to slow down, then sign in once", async () => {
    const { flow, clock } = login(await stateWith({ auth: { device: true } }));
    const device = await flow.deviceStart();
    expect(device).toMatchObject({
      verification_uri: "https://h.example/device",
      verification_uri_complete: `https://h.example/device?code=${encodeURIComponent(device.user_code)}`,
      interval: 5,
    });
    expect(await refusal(flow.deviceToken(device.device_code))).toBe("authorization_pending");
    expect(await refusal(flow.deviceToken(device.device_code))).toBe("slow_down");
    clock.now += 6000;
    expect(await refusal(flow.deviceToken(device.device_code))).toBe("authorization_pending");
    await flow.deviceApprove(MANAGER, device.user_code.toLowerCase());
    expect((await flow.deviceToken(device.device_code)).token_type).toBe("Bearer");
    expect(await refusal(flow.deviceToken(device.device_code))).toBe("expired_token");
  });

  it("are approved only by a tenant's token, and only for a code that exists", async () => {
    const { flow } = login(await stateWith({ auth: { device: true }, server: { port: 3000 } }));
    const device = await flow.deviceStart();
    expect(device.verification_uri).toBe("/device");
    expect(
      await refusal(flow.deviceApprove({ kind: "admin", name: "root" }, device.user_code)),
    ).toBe("forbidden: a device signs in to a tenant: approve it with a tenant's token");
    expect(await refusal(flow.deviceApprove(MANAGER, "NONE-NONE"))).toBe(
      "not_found: no device sign-in with that code (it may have expired)",
    );
  });

  it("are refused when the instance does not offer them", async () => {
    const { flow } = login(await stateWith({}));
    expect(await refusal(flow.deviceStart())).toBe(
      "unavailable: this instance does not offer device code sign-in",
    );
    expect(await refusal(flow.deviceToken("dev"))).toBe(
      "unavailable: this instance does not offer device code sign-in",
    );
    expect(await refusal(flow.deviceApprove(MANAGER, "code"))).toBe(
      "unavailable: this instance does not offer device code sign-in",
    );
  });

  it("read a stored request that no longer parses as none", async () => {
    const { flow, kv } = login(await stateWith({ auth: { device: true } }));
    await kv.put(`device:${await sha256Hex("dev_broken")}`, JSON.stringify({ userCode: 1 }));
    expect(await refusal(flow.deviceToken("dev_broken"))).toBe("expired_token");
  });
});
