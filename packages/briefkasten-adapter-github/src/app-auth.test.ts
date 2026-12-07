import { recordOf } from "briefkasten";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubAppAuthSchema, githubAppTokenSource, signJwt } from "./app-auth";

const APP_ID = "123456";

function pemKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function parts(jwt: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signature: string;
} {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  return {
    header: recordOf(JSON.parse(Buffer.from(header, "base64url").toString("utf8"))),
    payload: recordOf(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))),
    signature,
  };
}

// ──────────────────────────────────────────────────────────────
// Stub GitHub App API
// ──────────────────────────────────────────────────────────────

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
}

interface AppStub {
  readonly base: string;
  readonly requests: StubRequest[];
  close(): Promise<void>;
}

function readBody(message: IncomingMessage): Promise<string> {
  const chunks: string[] = [];
  return new Promise((resolve) => {
    message.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    message.on("end", () => resolve(chunks.join("")));
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** Serves a fixed installation id and an installation token with `expiresInMs` of life. */
async function appStub(options: {
  readonly installationId?: number;
  readonly tokenExpiresInMs?: number;
  readonly failMint?: boolean;
  /** Answers every request with this status and raw body instead. */
  readonly reply?: { readonly status: number; readonly body: string };
}): Promise<AppStub> {
  const requests: StubRequest[] = [];
  const server = createServer(async (message, response) => {
    const body = await readBody(message);
    requests.push({
      method: message.method ?? "",
      path: message.url ?? "",
      authorization: message.headers.authorization ?? "",
    });
    if (options.reply !== undefined) {
      response.writeHead(options.reply.status);
      response.end(options.reply.body);
      return;
    }
    if (message.method === "POST") {
      if (options.failMint === true) {
        json(response, 403, { message: "forbidden" });
        return;
      }
      const expiresAt = new Date(
        Date.now() + (options.tokenExpiresInMs ?? 3_600_000),
      ).toISOString();
      json(response, 201, { token: "ghs_installation", expires_at: expiresAt });
      return;
    }
    if (message.method === "GET") {
      json(response, 200, { id: options.installationId ?? 99 });
      return;
    }
    json(response, 404, {
      message: `unexpected ${message.method ?? "?"} ${message.url ?? "?"}: ${body.length}`,
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ──────────────────────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────────────────────

describe("githubAppAuthSchema", () => {
  it("requires exactly one of privateKey or privateKeyPath", () => {
    expect(githubAppAuthSchema.safeParse({ appId: "1" }).success).toBe(false);
    expect(githubAppAuthSchema.safeParse({ appId: "1", privateKey: "pk" }).success).toBe(true);
    expect(
      githubAppAuthSchema.safeParse({ appId: "1", privateKeyPath: "/etc/app.pem" }).success,
    ).toBe(true);
    expect(
      githubAppAuthSchema.safeParse({ appId: "1", privateKey: "pk", privateKeyPath: "/x.pem" })
        .success,
    ).toBe(false);
  });
});

describe("signJwt", () => {
  it("signs an RS256 JWT with the app id and a short lifetime", () => {
    const { privateKey, publicKey } = pemKeyPair();
    const now = 1_700_000_000;
    const jwt = signJwt({ appId: APP_ID, privateKey, now });
    const { header, payload, signature } = parts(jwt);
    expect(header["alg"]).toBe("RS256");
    expect(header["typ"]).toBe("JWT");
    expect(payload["iss"]).toBe(APP_ID);
    expect(payload["iat"]).toBe(now - 60);
    expect(Number(payload["exp"]) - Number(payload["iat"])).toBe(600);
    const [headerPart = "", payloadPart = ""] = jwt.split(".");
    const valid = verify(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${payloadPart}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
    expect(valid).toBe(true);
  });
});

describe("githubAppTokenSource", () => {
  it("resolves the installation and mints an installation token", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ installationId: 77 });
    try {
      const source = githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: stub.base });
      await expect(source.tokenFor("octo/app")).resolves.toBe("ghs_installation");
      const get = stub.requests.find((entry) => entry.method === "GET");
      const post = stub.requests.find((entry) => entry.method === "POST");
      expect(get?.path).toBe("/repos/octo/app/installation");
      expect(post?.path).toBe("/app/installations/77/access_tokens");
      expect(get?.authorization.startsWith("Bearer ")).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it("caches the installation token until just before expiry", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ installationId: 77 });
    try {
      const source = githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: stub.base });
      await source.tokenFor("octo/app");
      await source.tokenFor("octo/app");
      const posts = stub.requests.filter((entry) => entry.method === "POST");
      expect(posts).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("re-mints when the cached token is inside the expiry margin", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ installationId: 77, tokenExpiresInMs: 60_000 });
    try {
      const source = githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: stub.base });
      await source.tokenFor("octo/app");
      await source.tokenFor("octo/app");
      const posts = stub.requests.filter((entry) => entry.method === "POST");
      expect(posts).toHaveLength(2);
    } finally {
      await stub.close();
    }
  });

  it("uses a configured installation id without a repo lookup", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ installationId: 5 });
    try {
      const source = githubAppTokenSource({
        appId: APP_ID,
        privateKey,
        installationId: 5,
        apiUrl: stub.base,
      });
      await source.tokenFor("octo/app");
      expect(stub.requests.filter((entry) => entry.method === "GET")).toHaveLength(0);
      expect(stub.requests.find((entry) => entry.method === "POST")?.path).toBe(
        "/app/installations/5/access_tokens",
      );
    } finally {
      await stub.close();
    }
  });

  it("reads the private key from a path", async () => {
    const { privateKey } = pemKeyPair();
    const dir = await mkdtemp(join(tmpdir(), "gh-app-"));
    const keyPath = join(dir, "key.pem");
    await writeFile(keyPath, privateKey);
    const stub = await appStub({ installationId: 5 });
    try {
      const source = githubAppTokenSource({
        appId: APP_ID,
        privateKeyPath: keyPath,
        installationId: 5,
        apiUrl: stub.base,
      });
      await expect(source.tokenFor("octo/app")).resolves.toBe("ghs_installation");
    } finally {
      await stub.close();
    }
  });

  it("throws a useful error when the mint fails", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ installationId: 77, failMint: true });
    try {
      const source = githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: stub.base });
      await expect(source.tokenFor("octo/app")).rejects.toThrow(/403/);
    } finally {
      await stub.close();
    }
  });

  it("names the status when the API answers an error that is not JSON", async () => {
    const { privateKey } = pemKeyPair();
    const stub = await appStub({ reply: { status: 502, body: "bad gateway" } });
    try {
      const source = githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: `${stub.base}/` });
      await expect(source.tokenFor("octo/app")).rejects.toThrow(
        "github app: GET /repos/octo/app/installation failed: HTTP 502",
      );
    } finally {
      await stub.close();
    }
  });

  it("refuses a token answer without a token, and a repository without an installation", async () => {
    const { privateKey } = pemKeyPair();
    const empty = await appStub({ reply: { status: 201, body: "" } });
    const none = await appStub({ reply: { status: 200, body: "{}" } });
    try {
      await expect(
        githubAppTokenSource({
          appId: APP_ID,
          privateKey,
          installationId: 5,
          apiUrl: empty.base,
        }).mint(5),
      ).rejects.toThrow("installation token response is missing token/expires_at");
      await expect(
        githubAppTokenSource({ appId: APP_ID, privateKey, apiUrl: none.base }).tokenFor("octo/app"),
      ).rejects.toThrow("github app: no installation found for octo/app");
    } finally {
      await empty.close();
      await none.close();
    }
  });

  it("refuses to sign without a private key, when it first needs one", () => {
    const source = githubAppTokenSource({ appId: APP_ID, installationId: 5 });
    expect(() => source.signJwt(1_700_000_000)).toThrow(
      "github app: one of `privateKey` or `privateKeyPath` is required",
    );
  });

  it("signs app JWTs with its key, at the time it is given", () => {
    const { privateKey } = pemKeyPair();
    const source = githubAppTokenSource({ appId: APP_ID, privateKey });
    const { payload } = parts(source.signJwt(1_700_000_000));
    expect(payload["iss"]).toBe(APP_ID);
    expect(payload["iat"]).toBe(1_700_000_000 - 60);
  });
});
