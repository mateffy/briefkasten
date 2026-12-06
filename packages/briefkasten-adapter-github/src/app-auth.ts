import { numberField, recordOf, stringField } from "briefkasten";
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * GitHub App authentication: sign a short-lived RS256 JWT with the app's
 * private key, exchange it for a per-installation access token, and cache that
 * token until shortly before it expires (installation tokens live one hour).
 *
 * Hand-rolled on `node:crypto` + `fetch` on purpose: the adapter stays free of
 * a large Octokit dependency tree, and the two steps are small enough to test.
 */

const DEFAULT_API_URL = "https://api.github.com";
/** Under GitHub's 10-minute cap, with room for clock skew. */
const JWT_LIFETIME_SECONDS = 540;
/** Backdate `iat` so a slightly slow client clock is not rejected as "not yet valid". */
const JWT_CLOCK_SKEW_SECONDS = 60;
/** Re-mint when less than this remains; installation tokens expire after one hour. */
const INSTALLATION_TOKEN_MARGIN_MS = 5 * 60_000;
const API_VERSION = "2022-11-28";

export const githubAppAuthSchema = z
  .object({
    /** The numeric app id, as a string. */
    appId: z.string().min(1),
    /** PEM-encoded RSA private key. */
    privateKey: z.string().min(1).optional(),
    /** Absolute path to the PEM private key; the source reads it once. */
    privateKeyPath: z.string().min(1).optional(),
    /** Pin the installation; omit to resolve it per repository. */
    installationId: z.number().int().positive().optional(),
    /** API base URL override (GitHub Enterprise Server). */
    apiUrl: z.string().optional(),
  })
  .refine((value) => (value.privateKey === undefined) !== (value.privateKeyPath === undefined), {
    message: "provide exactly one of `privateKey` or `privateKeyPath`",
  });

export type GithubAppAuthInput = z.infer<typeof githubAppAuthSchema>;

/** Returns a token valid for the given repository (`owner/name`). */
export type TokenFor = (repo: string) => Promise<string>;

export interface InstallationToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

export interface GithubAppTokenSource {
  readonly tokenFor: TokenFor;
  readonly signJwt: (now: number) => string;
  readonly mint: (installationId: number) => Promise<InstallationToken>;
}

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

/** A signed app JWT. `now` is epoch seconds and defaults to the current time. */
export function signJwt(input: {
  readonly appId: string;
  readonly privateKey: string;
  readonly now?: number;
}): string {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: now - JWT_CLOCK_SKEW_SECONDS,
      exp: now + JWT_LIFETIME_SECONDS,
      iss: input.appId,
    }),
  );
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(input.privateKey, "base64url");
  return `${header}.${payload}.${signature}`;
}

function apiMessage(parsed: unknown, status: number): string {
  const message = stringField(recordOf(parsed), "message");
  return message === "" ? `HTTP ${status}` : `${message} (${status})`;
}

function resolvePrivateKey(input: GithubAppAuthInput): string {
  if (input.privateKey !== undefined) {
    return input.privateKey;
  }
  if (input.privateKeyPath !== undefined) {
    return readFileSync(input.privateKeyPath, "utf8");
  }
  throw new Error("github app: one of `privateKey` or `privateKeyPath` is required");
}

export function githubAppTokenSource(input: GithubAppAuthInput): GithubAppTokenSource {
  const apiBase = (input.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  // Resolved lazily: building a source must not touch the filesystem, so a
  // config can be composed without the key present yet.
  let cachedPrivateKey: string | undefined;
  const privateKeyOf = (): string => {
    cachedPrivateKey ??= resolvePrivateKey(input);
    return cachedPrivateKey;
  };
  const tokens = new Map<number, InstallationToken>();
  const installations = new Map<string, number>();

  async function request(path: string, method: string): Promise<unknown> {
    const response = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${signJwt({ appId: input.appId, privateKey: privateKeyOf() })}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": API_VERSION,
        "user-agent": "@briefkasten/adapter-github",
      },
    });
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      throw new Error(
        `github app: ${method} ${path} failed: ${apiMessage(parsed, response.status)}`,
      );
    }
    return parsed;
  }

  async function mint(installationId: number): Promise<InstallationToken> {
    const parsed = recordOf(
      await request(`/app/installations/${installationId}/access_tokens`, "POST"),
    );
    const token = stringField(parsed, "token");
    const expiresAtMs = Date.parse(stringField(parsed, "expires_at"));
    if (token === "" || Number.isNaN(expiresAtMs)) {
      throw new Error("github app: installation token response is missing token/expires_at");
    }
    return { token, expiresAtMs };
  }

  async function installationFor(repo: string): Promise<number> {
    const cached = installations.get(repo);
    if (cached !== undefined) {
      return cached;
    }
    const parsed = recordOf(await request(`/repos/${repo}/installation`, "GET"));
    const id = numberField(parsed, "id");
    if (id === 0) {
      throw new Error(`github app: no installation found for ${repo}`);
    }
    installations.set(repo, id);
    return id;
  }

  const tokenFor: TokenFor = async (repo) => {
    const installationId = input.installationId ?? (await installationFor(repo));
    const cached = tokens.get(installationId);
    if (cached !== undefined && cached.expiresAtMs - Date.now() > INSTALLATION_TOKEN_MARGIN_MS) {
      return cached.token;
    }
    const minted = await mint(installationId);
    tokens.set(installationId, minted);
    return minted.token;
  };

  return {
    tokenFor,
    signJwt: (now) => signJwt({ appId: input.appId, privateKey: privateKeyOf(), now }),
    mint,
  };
}
