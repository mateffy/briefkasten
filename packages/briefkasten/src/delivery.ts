/**
 * A provider's delivery as it arrives: its body, read up to a limit, and the headers worth
 * keeping. The gateway and an embedded instance read deliveries the same way.
 */

/** Headers that carry credentials, never kept. */
const SECRET_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-briefkasten-secret",
]);

/** A delivery's headers without the ones that carry credentials. */
export function keptHeaders(headers: Headers): Record<string, string> {
  const kept: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!SECRET_HEADERS.has(name)) {
      kept[name] = value;
    }
  });
  return kept;
}

/** The body, or nothing when it is larger than `max` bytes (declared or read). */
export async function readBody(request: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) {
    return undefined;
  }
  const body = new Uint8Array(await request.arrayBuffer());
  return body.byteLength > max ? undefined : body;
}
