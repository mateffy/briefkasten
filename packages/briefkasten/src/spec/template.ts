/**
 * Templates: one small grammar for the event name, the target, the dedupe id, a signed payload
 * and a challenge's answer. No regexes and no code.
 *
 * - Text is literal; `\{`, `\}`, `\[`, `\]` and `\\` write those characters.
 * - `{kind:arg}` is a value: `{header:x-github-event}`, `{query:target}`, `{json:a.b[0]["odd-key"]}`,
 *   `{form:command}`, `{pair:t}` (a key of a structured signature header), `{item:path}` (in the
 *   current item of a split), `{firstKey:a,b,c}` (the first of these top-level keys present),
 *   `{input:name}` (a value the user entered), and without an argument `{method}`, `{url}`,
 *   `{body}`, `{rest}` (the path after the hook) and `{timestamp}` (the verified timestamp, ISO).
 * - `{hmac:template}` is the HMAC of the inner template with the source's secret, in the
 *   scheme's encoding (Zoom's `encryptedToken`).
 * - `{a|b}` takes the first alternative that is present: `{json:a|b.c}` reads two paths,
 *   `{header:x|query:target|rest}` three kinds.
 * - `[ … ]` is optional: it is left out when a value in it is missing. Outside one, a missing
 *   value makes the whole template missing.
 *
 * A value is missing when it is absent, null or empty.
 */

const KINDS_WITH_ARG = [
  "header",
  "query",
  "json",
  "form",
  "pair",
  "item",
  "firstKey",
  "input",
] as const;
const KINDS_WITHOUT_ARG = [
  "method",
  "url",
  "body",
  "rest",
  "timestamp",
  "project",
  "adapter",
  "source",
  "target",
  "event",
] as const;

/**
 * What a template reads: a provider's `request` (the engine's templates), or an accepted `event`
 * (a sticky delivery key): `{project}`, `{adapter}`, `{source}`, `{target}`, `{event}`, and
 * `{json:path}` over the event's body. One grammar; each scope refuses the other's lookups.
 */
export type TemplateScope = "request" | "event";

const EVENT_FIELDS = ["project", "adapter", "source", "target", "event"] as const;
const EVENT_KINDS: ReadonlySet<string> = new Set([...EVENT_FIELDS, "json"]);

type KindWithArg = (typeof KINDS_WITH_ARG)[number];
type KindWithoutArg = (typeof KINDS_WITHOUT_ARG)[number];

/** One way to read a value. */
export type Lookup =
  | { readonly kind: KindWithArg; readonly arg: string }
  | { readonly kind: KindWithoutArg };

export type Node =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "optional"; readonly parts: readonly Node[] }
  | { readonly kind: "value"; readonly alternatives: readonly Lookup[] }
  | { readonly kind: "hmac"; readonly parts: readonly Node[] };

/** A template that does not parse. */
export class TemplateError extends Error {
  constructor(template: string, problem: string) {
    super(`template ${JSON.stringify(template)}: ${problem}`);
  }
}

function withArg(name: string): KindWithArg | undefined {
  return KINDS_WITH_ARG.find((kind) => kind === name);
}

function withoutArg(name: string): KindWithoutArg | undefined {
  return KINDS_WITHOUT_ARG.find((kind) => kind === name);
}

/** One alternative of a placeholder, read with the kind before it when it names none. */
function lookupOf(text: string, previous: KindWithArg | undefined, template: string): Lookup {
  const colon = text.indexOf(":");
  const head = colon === -1 ? text : text.slice(0, colon);
  const bare = withoutArg(head);
  if (bare !== undefined && colon === -1) {
    return { kind: bare };
  }
  const named = withArg(head);
  if (named !== undefined && colon !== -1) {
    return { kind: named, arg: text.slice(colon + 1) };
  }
  if (previous !== undefined && text !== "") {
    return { kind: previous, arg: text };
  }
  throw new TemplateError(template, `unknown placeholder {${text}}`);
}

class Parser {
  private index = 0;

  constructor(private readonly template: string) {}

  parse(): Node[] {
    return this.parts("");
  }

  /** Parts up to (not past) `end`: `]` in an optional part, `}` in an hmac, or the end. */
  private parts(end: string): Node[] {
    const parts: Node[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") {
        parts.push({ kind: "text", text });
        text = "";
      }
    };
    while (this.index < this.template.length) {
      const char = this.template.charAt(this.index);
      if (char === end) {
        break;
      }
      if (char === "\\") {
        const next = this.template.charAt(this.index + 1);
        if (!"{}[]\\".includes(next) || next === "") {
          throw new TemplateError(this.template, "a backslash escapes only { } [ ] and \\");
        }
        text += next;
        this.index += 2;
      } else if (char === "[") {
        flush();
        this.index += 1;
        const inner = this.parts("]");
        this.expect("]");
        parts.push({ kind: "optional", parts: inner });
      } else if (char === "{") {
        flush();
        parts.push(this.placeholder());
      } else if (char === "]" || char === "}") {
        throw new TemplateError(this.template, `unexpected ${char}`);
      } else {
        text += char;
        this.index += 1;
      }
    }
    flush();
    return parts;
  }

  private expect(char: string): void {
    if (this.template.charAt(this.index) !== char) {
      throw new TemplateError(this.template, `missing ${char}`);
    }
    this.index += 1;
  }

  private placeholder(): Node {
    this.index += 1;
    if (this.template.startsWith("hmac:", this.index)) {
      this.index += "hmac:".length;
      const inner = this.parts("}");
      this.expect("}");
      return { kind: "hmac", parts: inner };
    }
    const close = this.template.indexOf("}", this.index);
    if (close === -1) {
      throw new TemplateError(this.template, "missing }");
    }
    const inside = this.template.slice(this.index, close);
    this.index = close + 1;
    const alternatives: Lookup[] = [];
    let previous: KindWithArg | undefined;
    for (const each of inside.split("|")) {
      const lookup = lookupOf(each, previous, this.template);
      previous = "arg" in lookup ? lookup.kind : undefined;
      alternatives.push(lookup);
    }
    return { kind: "value", alternatives };
  }
}

const PARSED = new Map<string, readonly Node[]>();

/** Refuses a lookup (or an hmac) the scope has not. */
function checkScope(template: string, nodes: readonly Node[], scope: TemplateScope): void {
  for (const node of nodes) {
    if (node.kind === "optional") {
      checkScope(template, node.parts, scope);
    } else if (node.kind === "hmac") {
      if (scope === "event") {
        throw new TemplateError(template, "an event template has no {hmac:…}");
      }
      checkScope(template, node.parts, scope);
    } else if (node.kind === "value") {
      for (const lookup of node.alternatives) {
        if (EVENT_KINDS.has(lookup.kind) !== (scope === "event") && lookup.kind !== "json") {
          const which = scope === "event" ? "an event" : "a request";
          throw new TemplateError(template, `${which} template has no {${lookup.kind}}`);
        }
      }
    }
  }
}

/**
 * A template's parts in a scope (a request's, by default); a template that does not parse, or
 * reads what the scope has not, throws a {@link TemplateError}.
 */
export function parseTemplate(template: string, scope: TemplateScope = "request"): readonly Node[] {
  const key = `${scope}\u0000${template}`;
  const known = PARSED.get(key);
  if (known !== undefined) {
    return known;
  }
  const parsed = new Parser(template).parse();
  checkScope(template, parsed, scope);
  PARSED.set(key, parsed);
  return parsed;
}

/** A JSON path's steps: `a.b[0]["odd-key"]`, with `$` (or nothing) for the root. */
export function pathSteps(path: string): (string | number)[] {
  const steps: (string | number)[] = [];
  const rest = path.startsWith("$") ? path.slice(1) : path;
  const pattern = /\.?([^.[\]]+)|\[(\d+)\]|\["((?:[^"\\]|\\.)*)"\]/gy;
  let match: RegExpExecArray | null;
  pattern.lastIndex = 0;
  while (pattern.lastIndex < rest.length && (match = pattern.exec(rest)) !== null) {
    const [, name, index, quoted] = match;
    if (name !== undefined) {
      steps.push(name);
    } else if (index !== undefined) {
      steps.push(Number(index));
    } else {
      steps.push(JSON.parse(`"${String(quoted)}"`));
    }
  }
  if (pattern.lastIndex < rest.length) {
    throw new Error(`a JSON path that does not parse: ${path}`);
  }
  return steps;
}

/** The value at a JSON path, or undefined. */
export function atPath(value: unknown, path: string): unknown {
  let current = value;
  for (const step of pathSteps(path)) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = Object.entries(current).find(([key]) => key === String(step))?.[1];
  }
  return current;
}

/** What an event template is evaluated against: an accepted event. */
export interface EventScope {
  readonly event: {
    readonly project: string;
    readonly adapter: string;
    readonly source: string;
    readonly target: string;
    readonly event: string;
    readonly body: unknown;
  };
}

/** What a request template is evaluated against. */
export interface Scope {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly body: Uint8Array;
  /** The parsed body: JSON, or a form's fields (its JSON field, when the spec names one). */
  readonly json: unknown;
  readonly form: URLSearchParams | undefined;
  readonly rest: string;
  readonly pairs: ReadonlyMap<string, string>;
  readonly item: unknown;
  readonly inputs: Readonly<Record<string, string>>;
  /** The verified timestamp, epoch ms. */
  readonly timestamp: number | undefined;
  /** The HMAC of bytes with the source's secret, in the scheme's encoding. */
  readonly hmac: ((message: Uint8Array) => Promise<string>) | undefined;
}

/** A value as text: a string as it is, anything else as its JSON. */
export function jsonText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** A value as text; absent, null and empty are missing. */
export function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  return jsonText(value);
}

function present(value: unknown): boolean {
  return textOf(value) !== undefined;
}

/** The raw value of one lookup over an event: its body, or one of its fields (all parseTemplate lets through). */
function readEvent(lookup: Lookup, { event }: EventScope): unknown {
  if (lookup.kind === "json") {
    return atPath(event.body, lookup.arg);
  }
  return new Map<string, unknown>(EVENT_FIELDS.map((field) => [field, event[field]])).get(
    lookup.kind,
  );
}

/** The raw value of one lookup. */
function read(lookup: Lookup, scope: Scope | EventScope): unknown {
  if ("event" in scope) {
    return readEvent(lookup, scope);
  }
  switch (lookup.kind) {
    case "header":
      return scope.headers.get(lookup.arg) ?? undefined;
    case "query":
      return scope.query.get(lookup.arg) ?? undefined;
    case "json":
      return atPath(scope.json, lookup.arg);
    case "form":
      return scope.form?.get(lookup.arg) ?? undefined;
    case "pair":
      return scope.pairs.get(lookup.arg);
    case "item":
      return atPath(scope.item, lookup.arg);
    case "firstKey":
      return lookup.arg.split(",").find((key) => present(atPath(scope.json, key.trim())));
    case "input":
      return scope.inputs[lookup.arg];
    case "method":
      return scope.method;
    case "url":
      return scope.url;
    case "body":
      return new TextDecoder().decode(scope.body);
    case "rest":
      return scope.rest.replace(/^\/+|\/+$/g, "");
  }
  // `timestamp`, the one left that a request template may read.
  return scope.timestamp === undefined ? undefined : new Date(scope.timestamp).toISOString();
}

/** The first present value of a placeholder's alternatives. */
function valueOf(alternatives: readonly Lookup[], scope: Scope | EventScope): unknown {
  for (const lookup of alternatives) {
    const value = read(lookup, scope);
    if (present(value)) {
      return value;
    }
  }
  return undefined;
}

type Chunk = string | Uint8Array;

async function chunksOf(
  parts: readonly Node[],
  scope: Scope | EventScope,
  /** The source's HMAC: only a request has one (parseTemplate refuses an hmac over an event). */
  hmac: Scope["hmac"],
): Promise<Chunk[] | undefined> {
  const chunks: Chunk[] = [];
  for (const part of parts) {
    if (part.kind === "text") {
      chunks.push(part.text);
    } else if (part.kind === "optional") {
      chunks.push(...((await chunksOf(part.parts, scope, hmac)) ?? []));
    } else if (part.kind === "hmac") {
      const inner = await chunksOf(part.parts, scope, hmac);
      if (inner === undefined || hmac === undefined) {
        return undefined;
      }
      chunks.push(await hmac(joinBytes(inner)));
    } else if (
      !("event" in scope) &&
      part.alternatives.length === 1 &&
      part.alternatives[0]?.kind === "body"
    ) {
      // The body is signed byte for byte, not as decoded text.
      chunks.push(scope.body);
    } else {
      const text = textOf(valueOf(part.alternatives, scope));
      if (text === undefined) {
        return undefined;
      }
      chunks.push(text);
    }
  }
  return chunks;
}

function joinBytes(chunks: readonly Chunk[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts = chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** The template as text, or undefined when a value outside an optional part is missing. */
export async function render(
  template: string,
  scope: Scope | EventScope,
): Promise<string | undefined> {
  const chunks =
    "event" in scope
      ? await chunksOf(parseTemplate(template, "event"), scope, undefined)
      : await chunksOf(parseTemplate(template), scope, scope.hmac);
  return chunks === undefined ? undefined : new TextDecoder().decode(joinBytes(chunks));
}

/** The template as bytes (the body byte for byte), or undefined when a value is missing. */
export async function renderBytes(template: string, scope: Scope): Promise<Uint8Array | undefined> {
  const chunks = await chunksOf(parseTemplate(template), scope, scope.hmac);
  return chunks === undefined ? undefined : joinBytes(chunks);
}

/**
 * The template's value: when it is one placeholder, the value with its JSON type (a number stays
 * a number); else its text. Undefined when missing.
 */
export async function valueOfTemplate(template: string, scope: Scope): Promise<unknown> {
  const [only, ...more] = parseTemplate(template);
  if (only?.kind === "value" && more.length === 0) {
    const value = valueOf(only.alternatives, scope);
    return present(value) ? value : undefined;
  }
  return await render(template, scope);
}

/** A JSON value with every string rendered as a template; a missing one becomes "". */
export async function renderJson(value: unknown, scope: Scope): Promise<unknown> {
  if (typeof value === "string") {
    return (await render(value, scope)) ?? "";
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      items.push(await renderJson(item, scope));
    }
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, each] of Object.entries(value)) {
      out[key] = await renderJson(each, scope);
    }
    return out;
  }
  return value;
}

/** Where one value comes from (`ValueSource`), as text; undefined when it is missing. */
export function sourceText(
  source:
    | { readonly header: string }
    | { readonly query: string }
    | { readonly json: string }
    | { readonly form: string }
    | { readonly template: string },
  scope: Scope,
): Promise<string | undefined> {
  if ("template" in source) {
    return render(source.template, scope);
  }
  const lookup: Lookup =
    "header" in source
      ? { kind: "header", arg: source.header }
      : "query" in source
        ? { kind: "query", arg: source.query }
        : "json" in source
          ? { kind: "json", arg: source.json }
          : { kind: "form", arg: source.form };
  return Promise.resolve(textOf(read(lookup, scope)));
}
