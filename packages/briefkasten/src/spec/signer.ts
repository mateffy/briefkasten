import type { SampleContext, SampleDelivery } from "../adapter";
import { setPath } from "../send";
import { secretBytes, symmetricSignature } from "../standard-webhooks";
import { encode, hmac, keyBytes } from "./codec";
import { GenericSpec, type GenericSpecInput, type ValueSource, type Verify } from "./schema";
import { parseTemplate, render, renderBytes, type Lookup, type Node, type Scope } from "./template";

/**
 * The signer of a spec: the inverse of its verifier, for every scheme whose secret is shared
 * (a token, Basic auth, an HMAC, Standard Webhooks' `v1`). It makes the headers and the body a provider would post for a
 * payload, so a test, `briefkasten send` and `source test` send a delivery that goes through the
 * receiver's verification like the provider's own. A scheme the provider signs with its private
 * key (Ed25519, ECDSA, a JWT from a JWKS) has no signer: only the provider can sign.
 */

/** A delivery's headers and body for a payload, signed with the context's secret. */
export type Signer = (
  payload: Readonly<Record<string, unknown>>,
  context: SampleContext,
  /** Headers the delivery carries besides the signature: its event, its content type, … */
  headers?: Readonly<Record<string, string>>,
) => Promise<SampleDelivery>;

/** A scheme only the provider can sign. */
export class UnsignableError extends Error {}

const MS_PER_SECOND = 1000;

/** The first header a value is read from, when it is read from one. */
function headerOf(source: ValueSource): string | undefined {
  if ("header" in source) {
    return source.header;
  }
  return "template" in source ? firstLookup(parseTemplate(source.template), "header") : undefined;
}

/** The argument of the first lookup of a kind in a template's parts. */
function firstLookup(parts: readonly Node[], kind: Lookup["kind"]): string | undefined {
  for (const part of parts) {
    const inner =
      part.kind === "value" ? part.alternatives.find((each) => each.kind === kind) : undefined;
    if (inner !== undefined && "arg" in inner) {
      return inner.arg;
    }
    if (part.kind === "optional" || part.kind === "hmac") {
      const nested = firstLookup(part.parts, kind);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

/** Every header a template reads. */
function headersRead(parts: readonly Node[]): string[] {
  return parts.flatMap((part) => {
    if (part.kind === "text") {
      return [];
    }
    if (part.kind === "value") {
      return part.alternatives
        .slice(0, 1)
        .flatMap((each) => (each.kind === "header" ? [each.arg] : []));
    }
    return headersRead(part.parts);
  });
}

/** The body a spec reads, from a payload: JSON, a form, or a form with one JSON field. */
function bodyOf(
  spec: GenericSpec,
  payload: Readonly<Record<string, unknown>>,
): {
  readonly body: string;
  readonly contentType: string;
} {
  const { contentTypes, formJsonField } = spec.accepts;
  if (
    contentTypes.includes("form") &&
    (!contentTypes.includes("json") || formJsonField !== undefined)
  ) {
    const form =
      formJsonField === undefined
        ? new URLSearchParams(
            Object.entries(payload).map(([key, value]): [string, string] => [key, String(value)]),
          )
        : new URLSearchParams({ [formJsonField]: JSON.stringify(payload) });
    return { body: form.toString(), contentType: "application/x-www-form-urlencoded" };
  }
  return { body: JSON.stringify(payload), contentType: "application/json" };
}

type TimestampSpec = NonNullable<Extract<Verify, { readonly scheme: "hmac" }>["timestamp"]>;

function stamp(spec: TimestampSpec, now: number): string {
  if (spec.unit === "iso") {
    return new Date(now).toISOString();
  }
  return String(spec.unit === "s" ? Math.floor(now / MS_PER_SECOND) : now);
}

/** Where the timestamp goes: a header, a key of the signature header, or a JSON path. */
function timestampPlace(spec: TimestampSpec): {
  readonly kind: "header" | "pair" | "json";
  readonly name: string;
} {
  const { from } = spec;
  if ("header" in from) {
    return { kind: "header", name: from.header };
  }
  if ("json" in from) {
    return { kind: "json", name: from.json };
  }
  const parts = "template" in from ? parseTemplate(from.template) : [];
  for (const kind of ["pair", "json", "header"] as const) {
    const name = firstLookup(parts, kind);
    if (name !== undefined) {
      return { kind, name };
    }
  }
  throw new UnsignableError("the timestamp is not read from a header, a pair or a JSON path");
}

function scopeOf(
  headers: Headers,
  body: string,
  json: unknown,
  pairs: ReadonlyMap<string, string>,
  inputs: Readonly<Record<string, string>>,
): Scope {
  return {
    method: "POST",
    url: "",
    headers,
    query: new URLSearchParams(),
    body: new TextEncoder().encode(body),
    json,
    form: undefined,
    rest: "",
    pairs,
    item: undefined,
    inputs,
    timestamp: undefined,
    hmac: undefined,
  };
}

/** The signer of a spec, for a source with these inputs. */
export function signerOf(
  given: GenericSpecInput,
  inputs: Readonly<Record<string, string>> = {},
): Signer {
  const spec = GenericSpec.parse(given);
  const { verify } = spec;
  if (
    verify.scheme !== "token" &&
    verify.scheme !== "basic" &&
    verify.scheme !== "hmac" &&
    verify.scheme !== "standard-webhooks"
  ) {
    throw new UnsignableError(
      `${verify.scheme} deliveries are signed with the provider's private key: only the provider can sign one`,
    );
  }
  const idHeader = spec.dedupe === undefined ? undefined : headerOf({ template: spec.dedupe.id });
  return async (payload, context, extra = {}) => {
    const headers = new Headers(extra);
    if (idHeader !== undefined && !headers.has(idHeader)) {
      headers.set(idHeader, context.id);
    }
    if (verify.scheme === "token") {
      const [place] = verify.in.flatMap((each) => {
        const header = headerOf(each.from);
        return header === undefined ? [] : [{ header, prefix: each.prefix }];
      });
      if (place === undefined) {
        throw new UnsignableError("the token is not read from a header");
      }
      headers.set(place.header, `${place.prefix}${context.secret}`);
    } else if (verify.scheme === "basic") {
      const username = await render(verify.username, scopeOf(headers, "", {}, new Map(), inputs));
      const pair = `${username ?? ""}:${context.secret}`;
      headers.set("authorization", `Basic ${encode(new TextEncoder().encode(pair), "base64")}`);
    }
    let signed = payload;
    const pairs = new Map<string, string>();
    const timestamp = verify.scheme === "hmac" ? verify.timestamp : undefined;
    if (timestamp !== undefined) {
      const place = timestampPlace(timestamp);
      const value = stamp(timestamp, context.now);
      if (place.kind === "header") {
        headers.set(place.name, value);
      } else if (place.kind === "pair") {
        pairs.set(place.name, value);
      } else {
        signed = setPath(payload, place.name.replace(/^\$\.?/, ""), value);
      }
    }
    const { body, contentType } = bodyOf(spec, signed);
    if (!headers.has("content-type")) {
      headers.set("content-type", contentType);
    }
    if (verify.scheme === "standard-webhooks") {
      const prefix = verify.headers === "svix" ? "svix" : "webhook";
      const id = headers.get(`${prefix}-id`) ?? context.id;
      const seconds = Math.floor(context.now / MS_PER_SECOND);
      // A secret that is no `whsec_` key signs nothing: the receiver refuses it, as it would.
      const signature =
        secretBytes(context.secret) === undefined
          ? ""
          : await symmetricSignature(context.secret, id, seconds, body);
      headers.set(`${prefix}-id`, id);
      headers.set(`${prefix}-timestamp`, String(seconds));
      headers.set(`${prefix}-signature`, signature);
    }
    if (verify.scheme === "hmac") {
      const signature = verify.signature;
      const header = headerOf(signature.from);
      if (header === undefined) {
        throw new UnsignableError("the signature is not read from a header");
      }
      // A header the signed payload reads that nothing set yet is the delivery's id.
      for (const name of headersRead(parseTemplate(verify.signed))) {
        if (!headers.has(name)) {
          headers.set(name, context.id);
        }
      }
      const message = await renderBytes(
        verify.signed,
        scopeOf(headers, body, signed, pairs, inputs),
      );
      // A secret that is no key in the scheme's format signs nothing: the signature is empty, and
      // the receiver refuses the delivery as it would the provider's.
      const key = keyBytes(context.secret, verify.key);
      const value =
        key === undefined
          ? ""
          : encode(await hmac(verify.algorithm, key, message ?? new Uint8Array()), verify.encoding);
      const { format } = signature;
      headers.set(
        header,
        format.kind === "plain"
          ? `${format.prefix}${value}`
          : [...pairs, [format.signatureKey, value]]
              .map(([name, each]) => `${name}${format.assign}${each}`)
              .join(format.separator),
      );
    }
    return { headers: Object.fromEntries(headers), body };
  };
}
