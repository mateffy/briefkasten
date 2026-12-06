import {
  BriefkastenError,
  DeviceFlowError,
  constantTimeEqual,
  fromBase64Url,
  randomToken,
  sha256Hex,
  userCode,
  verifyEd25519,
  type AuthMethod,
  type DeviceAuthorization,
  type KeyValueStore,
  type Mailer,
  type Principal,
  type Runtime,
  type SignedIn,
  type Tokens,
  type TokenVerifier,
} from "briefkasten";
import { z } from "zod";
import type { GatewayState } from "./state";

/**
 * Who presents a token, and how a person gets one. Three kinds of token reach the gateway:
 *
 * - static tokens from the config, kept as SHA-256 hashes (subscribers, managers, admins);
 * - sessions, made by signing in (an access token for an hour, a refresh token for 30 days),
 *   kept hashed in the key-value store;
 * - signed tokens from a control plane (`bks1.<payload>.<signature>`, Ed25519 with the
 *   control plane's keys), which the gateway checks without storing anything.
 */

const ACCESS_PREFIX = "bka";
const REFRESH_PREFIX = "bkr";
const SIGNED_PREFIX = "bks1.";
const SECOND = 1000;
const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 30;
const DAY_SECONDS = 86_400;
const CODE_MINUTES = 10;
const MINUTE = 60 * SECOND;
const CODE_ATTEMPTS = 5;
const DEVICE_INTERVAL = 5;

/** Static tokens: the config's tokens by hash. */
export function staticVerifier(state: () => GatewayState): TokenVerifier {
  return {
    async verify(token) {
      return state().tokens.get(await sha256Hex(token));
    },
  };
}

const SessionRecord = z.object({ tenant: z.string(), name: z.string() });

function parsedRecord<S extends z.ZodType>(
  text: string | undefined,
  schema: S,
): z.output<S> | undefined {
  if (text === undefined) {
    return undefined;
  }
  const result = schema.safeParse(JSON.parse(text));
  return result.success ? result.data : undefined;
}

/** Sessions from signing in. */
export function sessionVerifier(kv: KeyValueStore): TokenVerifier {
  return {
    async verify(token) {
      if (!token.startsWith(`${ACCESS_PREFIX}_`)) {
        return undefined;
      }
      const record = parsedRecord(
        await kv.get(`session:access:${await sha256Hex(token)}`),
        SessionRecord,
      );
      return record === undefined
        ? undefined
        : {
            kind: "tenant",
            tenant: record.tenant,
            scope: "manage",
            name: record.name,
            project: null,
            filters: [],
          };
    },
  };
}

const SignedPayload = z.object({
  tenant: z.string(),
  scope: z.enum(["manage", "subscribe"]),
  name: z.string(),
  project: z.string().nullable().default(null),
  filters: z.array(z.string()).default([]),
  /** Expiry, epoch seconds. */
  exp: z.number(),
  kid: z.string(),
});

/** Signed tokens from a control plane: `bks1.<base64url payload>.<base64url signature>`. */
export function signedVerifier(state: () => GatewayState, now: () => number): TokenVerifier {
  return {
    async verify(token) {
      const keys = state().settings.controlPlane?.keys ?? {};
      if (!token.startsWith(SIGNED_PREFIX)) {
        return undefined;
      }
      const [payload = "", signature = ""] = token.slice(SIGNED_PREFIX.length).split(".");
      let claims: z.output<typeof SignedPayload> | undefined;
      try {
        claims = parsedRecord(new TextDecoder().decode(fromBase64Url(payload)), SignedPayload);
      } catch {
        return undefined;
      }
      const key = claims === undefined ? undefined : keys[claims.kid];
      if (claims === undefined || key === undefined || claims.exp * SECOND <= now()) {
        return undefined;
      }
      if (!(await verifyEd25519(key, payload, signature))) {
        return undefined;
      }
      return {
        kind: "tenant",
        tenant: claims.tenant,
        scope: claims.scope,
        name: claims.name,
        project: claims.project,
        filters: claims.filters,
      };
    },
  };
}

/** The first verifier that knows the token. */
export async function verifyToken(
  verifiers: readonly TokenVerifier[],
  token: string,
): Promise<Principal | undefined> {
  for (const verifier of verifiers) {
    const principal = await verifier.verify(token);
    if (principal !== undefined) {
      return principal;
    }
  }
  return undefined;
}

const EmailRequest = z.object({
  email: z.string(),
  tenant: z.string().nullable(),
  code: z.string(),
  attempts: z.number(),
});

const DeviceRequest = z.object({
  userCode: z.string(),
  status: z.enum(["pending", "approved"]),
  lastPoll: z.number(),
  tenant: z.string().nullable(),
  name: z.string().nullable(),
});

function normalizedCode(code: string): string {
  return code.toUpperCase().replaceAll(/[^A-Z0-9]/g, "");
}

export interface LoginDeps {
  readonly kv: KeyValueStore;
  readonly mailer?: Mailer;
  readonly runtime: Runtime;
  readonly state: () => GatewayState;
}

/** Signing in: email codes, RFC 8628 device codes, refresh and sign-out. */
export class Login {
  constructor(private readonly deps: LoginDeps) {}

  methods(): readonly AuthMethod[] {
    const { auth } = this.deps.state().settings;
    const methods: AuthMethod[] = [];
    if (auth.email && this.deps.mailer !== undefined) {
      methods.push("email_code");
    }
    if (auth.device) {
      methods.push("device_code");
    }
    methods.push("token");
    return methods;
  }

  private require(method: AuthMethod): void {
    if (!this.methods().includes(method)) {
      throw new BriefkastenError(
        "unavailable",
        `this instance does not offer ${method.replace("_", " ")} sign-in`,
      );
    }
  }

  private expiry(minutes: number): number {
    return this.deps.runtime.now() + minutes * MINUTE;
  }

  /** The tenant an email owns, if any. */
  private ownerOf(email: string): string | null {
    const wanted = email.toLowerCase();
    for (const tenant of this.deps.state().tenants.values()) {
      if (tenant.owners.some((owner) => owner.toLowerCase() === wanted)) {
        return tenant.name;
      }
    }
    return null;
  }

  /**
   * Mails a code when the address owns a tenant. The answer is the same either way, so the
   * endpoint does not tell who owns a tenant.
   */
  async emailStart(
    email: string,
  ): Promise<{ login_id: string; email: string; expires_in: number; message: string }> {
    this.require("email_code");
    const request = randomToken("req", this.deps.runtime.random);
    const code = userCode(this.deps.runtime.random);
    const tenant = this.ownerOf(email);
    const expiresAt = this.expiry(CODE_MINUTES);
    await this.deps.kv.put(
      `login:${await sha256Hex(request)}`,
      JSON.stringify({ email, tenant, code: await sha256Hex(normalizedCode(code)), attempts: 0 }),
      expiresAt,
    );
    if (tenant !== null) {
      await this.deps.mailer?.send({
        to: email,
        subject: `Your briefkasten sign-in code: ${code}`,
        text: `Your sign-in code is ${code}. It expires in ${CODE_MINUTES} minutes.\n\nIf you did not ask for it, ignore this message.`,
      });
    }
    return {
      login_id: request,
      email,
      expires_in: CODE_MINUTES * 60,
      message: `we've sent you an email with an auth code [expires in ${CODE_MINUTES}m]`,
    };
  }

  async emailVerify(request: string, code: string): Promise<SignedIn> {
    this.require("email_code");
    const key = `login:${await sha256Hex(request)}`;
    const record = parsedRecord(await this.deps.kv.get(key), EmailRequest);
    if (record === undefined) {
      throw new BriefkastenError("unauthorized", "the sign-in request expired: start again");
    }
    const matches = constantTimeEqual(record.code, await sha256Hex(normalizedCode(code)));
    if (!matches || record.tenant === null) {
      const attempts = record.attempts + 1;
      if (attempts >= CODE_ATTEMPTS) {
        await this.deps.kv.delete(key);
      } else {
        await this.deps.kv.put(
          key,
          JSON.stringify({ ...record, attempts }),
          this.expiry(CODE_MINUTES),
        );
      }
      throw new BriefkastenError("unauthorized", "the code is wrong");
    }
    await this.deps.kv.delete(key);
    return {
      status: "signed_in",
      ...(await this.session(record.tenant, record.email)),
      tenant: record.tenant,
      welcome: `welcome to briefkasten [${record.tenant}, self-hosted]`,
    };
  }

  /** A new session: an access token and a refresh token, both kept hashed. */
  async session(tenant: string, name: string): Promise<Tokens> {
    const access = randomToken(ACCESS_PREFIX, this.deps.runtime.random);
    const refresh = randomToken(REFRESH_PREFIX, this.deps.runtime.random);
    const record = JSON.stringify({ tenant, name });
    const now = this.deps.runtime.now();
    await this.deps.kv.put(
      `session:access:${await sha256Hex(access)}`,
      record,
      now + ACCESS_SECONDS * SECOND,
    );
    await this.deps.kv.put(
      `session:refresh:${await sha256Hex(refresh)}`,
      record,
      now + REFRESH_DAYS * DAY_SECONDS * SECOND,
    );
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: refresh,
    };
  }

  /** Trades a refresh token for a new session; the old refresh token stops working. */
  async refresh(token: string): Promise<Tokens> {
    const key = `session:refresh:${await sha256Hex(token)}`;
    const record = parsedRecord(await this.deps.kv.get(key), SessionRecord);
    if (record === undefined) {
      throw new BriefkastenError("unauthorized", "the session ended: sign in again");
    }
    await this.deps.kv.delete(key);
    return this.session(record.tenant, record.name);
  }

  async logout(token: string): Promise<void> {
    await this.deps.kv.delete(`session:refresh:${await sha256Hex(token)}`);
  }

  async deviceStart(): Promise<DeviceAuthorization> {
    this.require("device_code");
    const deviceCode = randomToken("dev", this.deps.runtime.random);
    const code = userCode(this.deps.runtime.random);
    const expiresAt = this.expiry(CODE_MINUTES);
    const key = await sha256Hex(deviceCode);
    await this.deps.kv.put(
      `device:${key}`,
      JSON.stringify({ userCode: code, status: "pending", lastPoll: 0, tenant: null, name: null }),
      expiresAt,
    );
    await this.deps.kv.put(`device-user:${normalizedCode(code)}`, key, expiresAt);
    const base = (this.deps.state().settings.server.publicUrl ?? "").replace(/\/+$/, "");
    return {
      device_code: deviceCode,
      user_code: code,
      verification_uri: `${base}/device`,
      verification_uri_complete: `${base}/device?code=${encodeURIComponent(code)}`,
      expires_in: CODE_MINUTES * 60,
      interval: DEVICE_INTERVAL,
    };
  }

  /** RFC 8628 §3.4–3.5: the session once approved, else why not yet. */
  async deviceToken(deviceCode: string): Promise<Tokens> {
    this.require("device_code");
    const key = `device:${await sha256Hex(deviceCode)}`;
    const record = parsedRecord(await this.deps.kv.get(key), DeviceRequest);
    if (record === undefined) {
      throw new DeviceFlowError("expired_token");
    }
    const now = this.deps.runtime.now();
    if (record.status === "approved" && record.tenant !== null && record.name !== null) {
      await this.deps.kv.delete(key);
      return this.session(record.tenant, record.name);
    }
    const early = now - record.lastPoll < DEVICE_INTERVAL * SECOND;
    await this.deps.kv.put(
      key,
      JSON.stringify({ ...record, lastPoll: now }),
      this.expiry(CODE_MINUTES),
    );
    throw new DeviceFlowError(early ? "slow_down" : "authorization_pending");
  }

  /** A signed-in manager approves a device sign-in by the code the device shows. */
  async deviceApprove(principal: Principal, code: string): Promise<void> {
    this.require("device_code");
    if (principal.kind !== "tenant") {
      throw new BriefkastenError(
        "forbidden",
        "a device signs in to a tenant: approve it with a tenant's token",
      );
    }
    const pointer = await this.deps.kv.get(`device-user:${normalizedCode(code)}`);
    const key = `device:${pointer ?? ""}`;
    const record = parsedRecord(await this.deps.kv.get(key), DeviceRequest);
    if (pointer === undefined || record === undefined) {
      throw new BriefkastenError(
        "not_found",
        "no device sign-in with that code (it may have expired)",
      );
    }
    await this.deps.kv.put(
      key,
      JSON.stringify({
        ...record,
        status: "approved",
        tenant: principal.tenant,
        name: principal.name,
      }),
      this.expiry(CODE_MINUTES),
    );
  }
}
