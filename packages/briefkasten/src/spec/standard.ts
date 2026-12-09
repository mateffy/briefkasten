import {
  WEBHOOK_HEADERS,
  challengeResponse,
  publicKeyBytes,
  secretBytes,
  validEndpointId,
  verifyWebhookValues,
  type EndpointKey,
  type WebhookValues,
} from "../standard-webhooks";
import type { Verify } from "./schema";
import { render, type Scope } from "./template";
import type { Verified, VerifyContext } from "./verify";

/**
 * The spec's `standard-webhooks` scheme: its headers, the provider's keys from the source's
 * inputs, the verifier, and the answer to an endpoint verification challenge. The scheme itself is
 * `../standard-webhooks.ts`.
 */

const MS_PER_SECOND = 1000;
const HTTP_NO_CONTENT = 204;

type StandardSpec = Extract<Verify, { readonly scheme: "standard-webhooks" }>;

/** A Standard Webhooks header by its role, under the names the spec reads. */
export function standardHeader(
  headers: Headers,
  names: StandardSpec["headers"],
  role: "id" | "timestamp" | "signature" | "challenge",
): string | undefined {
  const prefixes = names === "either" ? ["webhook", "svix"] : [names];
  for (const prefix of prefixes) {
    const value = headers.get(`${prefix}-${role}`);
    if (value !== null && value !== "") {
      return value;
    }
  }
  return undefined;
}

/** The provider's public keys and endpoint id, as the source's inputs give them. */
export async function standardKeys(
  spec: StandardSpec,
  scope: Scope,
): Promise<{ readonly publicKeys: readonly string[]; readonly endpointId: string | undefined }> {
  const keys = spec.publicKeys === undefined ? undefined : await render(spec.publicKeys, scope);
  return {
    publicKeys: (keys ?? "").split(/[\s,]+/).filter((key) => key !== ""),
    endpointId: spec.endpointId === undefined ? undefined : await render(spec.endpointId, scope),
  };
}

export async function verifyStandard(
  spec: StandardSpec,
  context: VerifyContext,
): Promise<Verified> {
  const { headers, body } = context.scope;
  const values: WebhookValues = {
    id: standardHeader(headers, spec.headers, "id"),
    timestamp: standardHeader(headers, spec.headers, "timestamp"),
    signature: standardHeader(headers, spec.headers, "signature"),
  };
  // The engine judges the timestamp's freshness, after it has read the body.
  const verified = await verifyWebhookValues(values, body, {
    secrets: context.secrets,
    ...(await standardKeys(spec, context.scope)),
    toleranceSeconds: null,
  });
  return verified.ok
    ? { ok: true, secret: verified.secret, timestamp: verified.timestamp * MS_PER_SECOND }
    : { ok: false };
}

/**
 * Standard Webhooks' endpoint verification: a request with a `webhook-challenge` is no delivery.
 * It is answered (204) with `webhook-challenge-response`, made with the newest live secret, or with
 * the provider's public key and the endpoint id when the source has them; unverified, as the
 * extension says, since the answer is good for nothing but this endpoint's check. Undefined for a
 * request that is no challenge, or another scheme; `unanswerable` when there is no key.
 */
export async function endpointChallenge(
  verify: Verify,
  scope: Scope,
  secrets: readonly string[],
): Promise<Response | "unanswerable" | undefined> {
  if (verify.scheme !== "standard-webhooks") {
    return undefined;
  }
  const challenge = standardHeader(scope.headers, verify.headers, "challenge");
  if (challenge === undefined) {
    return undefined;
  }
  const { publicKeys, endpointId } = await standardKeys(verify, scope);
  const [publicKey] = publicKeys;
  const [secret] = secrets;
  const key: EndpointKey | undefined =
    publicKey !== undefined &&
    publicKeyBytes(publicKey) !== undefined &&
    endpointId !== undefined &&
    validEndpointId(endpointId)
      ? { publicKey, endpointId }
      : secret !== undefined && secretBytes(secret) !== undefined
        ? { secret }
        : undefined;
  if (key === undefined) {
    return "unanswerable";
  }
  return new Response(null, {
    status: HTTP_NO_CONTENT,
    headers: { [WEBHOOK_HEADERS.challengeResponse]: await challengeResponse(key, challenge) },
  });
}

/** The delivery id of a Standard Webhooks delivery, so a replay is not published; else none. */
export function standardId(verify: Verify, headers: Headers): string | undefined {
  return verify.scheme === "standard-webhooks"
    ? standardHeader(headers, verify.headers, "id")
    : undefined;
}

/** How far a scheme lets a delivery's timestamp be from now, in seconds; none without one. */
export function toleranceOf(verify: Verify): number | undefined {
  if (verify.scheme === "standard-webhooks") {
    return verify.toleranceSeconds;
  }
  return "timestamp" in verify ? verify.timestamp?.toleranceSeconds : undefined;
}
