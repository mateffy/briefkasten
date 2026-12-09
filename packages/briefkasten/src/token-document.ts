import { z } from "zod";
import { sha256Hex } from "./crypto";
import { DeliveryDocument } from "./delivery-document";
import { PUSH_DELIVERY } from "./endpoint";
import { ConfigError } from "./errors";
import {
  DEFAULT_DELIVERY,
  DeliveryPolicy,
  Endpoint,
  EndpointId,
  Name,
  Scope,
  Sha256,
  endpointPolicyRefusal,
  type Token,
} from "./model";
import {
  SecretEntry,
  SecretValue,
  resolvedSecrets,
  storedSecretOf,
  type SecretResolver,
} from "./secret-document";
import { publicKeyOf, secretKeyBytes } from "./standard-webhooks";

/** Tokens as a config document holds them, and what reading them makes of them. */

/**
 * A push subscriber's endpoint in a file: its URL and its secrets (newest first, like a
 * source's). Its id is what `v2a` signatures are made for; `ep_<subscriber>` when the file names
 * none.
 */
export const EndpointDocument = z.object({
  id: EndpointId.optional(),
  url: Endpoint.shape.url,
  secrets: z.array(SecretEntry).min(1),
});
export type EndpointDocument = z.infer<typeof EndpointDocument>;

/** A token in a file: its hash, or the token itself (from the environment) to hash on load. */
const TokenFields = z.object({
  scope: Scope,
  project: Name.nullable().default(null),
  filters: z.array(z.string().min(1)).default([]),
  createdAt: z.string().optional(),
  /**
   * A subscriber's delivery policy (default: every connection gets every event; with an
   * endpoint, the push default: mode one, receipts on the Standard Webhooks schedule).
   */
  delivery: DeliveryDocument.optional(),
  /** Where the gateway POSTs the subscriber's events, instead of it connecting out. */
  endpoint: EndpointDocument.optional(),
});
export const TokenDocument = z.union([
  TokenFields.extend({ tokenSha256: Sha256 }).strict(),
  TokenFields.extend({ token: SecretValue }).strict(),
]);
export type TokenDocument = z.infer<typeof TokenDocument>;

/**
 * A token's delivery policy: a subscriber's, its default when it names none (the push default
 * when it has an endpoint); nobody else's.
 */
function deliveryOf(token: TokenDocument, where: string): DeliveryPolicy | null {
  if (token.scope !== "subscribe") {
    if (token.delivery !== undefined || token.endpoint !== undefined) {
      throw new ConfigError(
        `${where}: only a subscribe token has a delivery policy or an endpoint`,
      );
    }
    return null;
  }
  return token.delivery ?? (token.endpoint === undefined ? DEFAULT_DELIVERY : PUSH_DELIVERY);
}

/** The id an endpoint has when its file names none. */
export function endpointIdOf(subscriber: string, endpoint: EndpointDocument): string {
  return endpoint.id ?? `ep_${subscriber}`;
}

/** A subscriber's endpoint, its secrets read. */
async function endpointOf(
  name: string,
  token: TokenDocument,
  delivery: DeliveryPolicy | null,
  resolve: SecretResolver,
): Promise<Endpoint | null> {
  const { endpoint } = token;
  if (endpoint === undefined) {
    return null;
  }
  const refusal = endpointPolicyRefusal(endpoint, delivery);
  if (refusal !== undefined) {
    throw new ConfigError(`tokens.${name}.endpoint: ${refusal}`);
  }
  const secrets = await resolvedSecrets(
    endpoint.secrets.map(storedSecretOf),
    `tokens.${name}.endpoint`,
    resolve,
  );
  return { id: endpointIdOf(name, endpoint), url: endpoint.url, secrets };
}

/** A token of a file: its hash (the one given, or the token's own), and its endpoint's secrets read. */
async function tokenOf(
  name: string,
  token: TokenDocument,
  resolve: SecretResolver,
): Promise<Token> {
  const where = `tokens.${name}.token`;
  const tokenSha256 =
    "token" in token ? await sha256Hex(await resolve(token.token, where)) : token.tokenSha256;
  const delivery = deliveryOf(token, where);
  return {
    scope: token.scope,
    project: token.project,
    filters: token.filters,
    tokenSha256,
    createdAt: token.createdAt ?? "",
    delivery,
    endpoint: await endpointOf(name, token, delivery, resolve),
  };
}

/** A file's tokens, their hashes and their endpoints' secrets read. */
export async function tokensOf(
  tokens: Readonly<Record<string, TokenDocument>>,
  resolve: SecretResolver,
): Promise<Record<string, Token>> {
  const result: Record<string, Token> = {};
  for (const [name, token] of Object.entries(tokens)) {
    result[name] = await tokenOf(name, token, resolve);
  }
  return result;
}

/** The gateway's `whsk_` secret key and its `whpk_` public key, when it signs pushes with one. */
export interface EndpointSettings {
  readonly signingKey: string | null;
  readonly publicKey: string | null;
}

/** What pushes are signed with besides their secrets: the gateway's key, when it has one. */
export async function endpointSettingsOf(
  signingKey: SecretValue | undefined,
  resolve: SecretResolver,
): Promise<EndpointSettings> {
  if (signingKey === undefined) {
    return { signingKey: null, publicKey: null };
  }
  const key = await resolve(signingKey, "endpoints.signingKey");
  if (secretKeyBytes(key) === undefined) {
    throw new ConfigError(
      "endpoints.signingKey: not a Standard Webhooks secret key (whsk_ and 32 bytes, base64)",
    );
  }
  return { signingKey: key, publicKey: await publicKeyOf(key) };
}
