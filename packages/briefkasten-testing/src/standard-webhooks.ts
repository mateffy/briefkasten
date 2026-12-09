import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The Standard Webhooks vectors (`packages/briefkasten-conformance/vectors/standard-webhooks.json`)
 * as deliveries to a runtime: each verify vector is posted to a source of the `standard-webhooks`
 * preset with the vector's secrets and keys at the vector's time, and each endpoint verification
 * challenge too. Every runtime (the Node gateway, the Cloudflare Worker's tenant object, and so the
 * hosted service, which runs the same gateway) passes the same cases.
 */

export const VECTORS_FILE = join(
  import.meta.dirname,
  "../../briefkasten-conformance/vectors/standard-webhooks.json",
);

interface VerifyVector {
  readonly title: string;
  readonly secrets?: readonly string[];
  readonly publicKeys?: readonly string[];
  readonly endpointId?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string;
  readonly now: number;
  readonly valid: boolean;
}

type ChallengeVector =
  | {
      readonly title: string;
      readonly kind: "symmetric";
      readonly secret: string;
      readonly challenge: string;
      readonly response: string;
    }
  | {
      readonly title: string;
      readonly kind: "asymmetric";
      readonly publicKey: string;
      readonly endpointId: string;
      readonly challenge: string;
      readonly response: string;
    };

interface Vectors {
  readonly verify: readonly VerifyVector[];
  readonly challenge: readonly ChallengeVector[];
}

/** A case: the source to configure, when, what to post, and what must come back. */
export interface StandardWebhooksCase {
  readonly title: string;
  /** The `standard-webhooks` source: its secrets (newest first) and options. */
  readonly source: {
    readonly secrets: readonly string[];
    readonly options: Readonly<Record<string, string>>;
  };
  /** The runtime's clock, epoch ms. */
  readonly now: number;
  readonly request: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  };
  /** `accepted`: a 2xx; `refused`: a 4xx; else the challenge response header it must carry. */
  readonly expect: "accepted" | "refused" | { readonly challengeResponse: string };
}

const MS = 1000;
/** A secret no vector signs with, for a source that verifies with public keys only. */
const UNUSED_SECRET = `whsec_${btoa("unused-unused-unused-unused-unused")}`;
const VECTOR_TIME = 1_614_265_330;

function options(
  publicKeys: readonly string[] | undefined,
  endpointId: string | undefined,
): Record<string, string> {
  return {
    ...(publicKeys === undefined ? {} : { publicKey: publicKeys.join(" ") }),
    ...(endpointId === undefined ? {} : { endpointId }),
  };
}

/** Every case of the vectors file. */
export function standardWebhooksCases(file = VECTORS_FILE): readonly StandardWebhooksCase[] {
  const vectors: Vectors = JSON.parse(readFileSync(file, "utf8"));
  const verify = vectors.verify.map(
    (vector): StandardWebhooksCase => ({
      title: vector.title,
      source: {
        secrets: vector.secrets ?? [UNUSED_SECRET],
        options: options(vector.publicKeys, vector.endpointId),
      },
      now: vector.now * MS,
      request: {
        headers: { "content-type": "application/json", ...vector.headers },
        body: vector.payload,
      },
      expect: vector.valid ? "accepted" : "refused",
    }),
  );
  const challenges = vectors.challenge.map(
    (vector): StandardWebhooksCase => ({
      title: `endpoint verification: ${vector.title}`,
      source:
        vector.kind === "symmetric"
          ? { secrets: [vector.secret], options: {} }
          : {
              secrets: [UNUSED_SECRET],
              options: options([vector.publicKey], vector.endpointId),
            },
      now: VECTOR_TIME * MS,
      request: { headers: { "webhook-challenge": vector.challenge }, body: "{}" },
      expect: { challengeResponse: vector.response },
    }),
  );
  return [...verify, ...challenges];
}

/** What is wrong with a runtime's answer to a case; undefined when it is right. */
export function standardWebhooksProblem(
  kase: StandardWebhooksCase,
  response: Response,
): string | undefined {
  const { status } = response;
  if (kase.expect === "accepted") {
    return response.ok ? undefined : `expected a 2xx, got ${status}`;
  }
  if (kase.expect === "refused") {
    return status >= 400 && status < 500 ? undefined : `expected a 4xx, got ${status}`;
  }
  const header = response.headers.get("webhook-challenge-response");
  return status === 204 && header === kase.expect.challengeResponse
    ? undefined
    : `expected 204 with ${kase.expect.challengeResponse}, got ${status} with ${String(header)}`;
}
