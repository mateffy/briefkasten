/**
 * The matchers a scenario compares what it got with: plain JSON, where a value matches itself and
 * a few operator objects match more.
 *
 * - `{ "$any": true }`: anything, present or absent.
 * - `{ "$absent": true }`: the key is not there.
 * - `{ "$range": [a, b] }`: a number from a to b, both included.
 * - `{ "$len": n }`: an array or string of n items; with `"$head": [...]`, an array whose first
 *   items match those.
 * - `{ "$oneOf": [a, b, ...] }`: whatever matches one of these (a behaviour that has two right
 *   forms: a client that stops at a close frame has nothing to report).
 * - `{ "$unordered": [...] }`: an array of as many items, each matching a different one of these
 *   (receipts of handlers that ran at once, whose order is the scheduler's).
 * - A string that ends in `…` matches every string that starts with what is before it (a stack).
 *
 * Objects match their listed keys and fail on unlisted ones; arrays match item by item, in order,
 * and must be as long.
 */

/** One place where what was got differs from what was expected. */
export interface Mismatch {
  /** Where, as a JSON path from the compared value (`$.receipts[0].delivery`). */
  readonly path: string;
  readonly expected: unknown;
  readonly got: unknown;
}

const ELLIPSIS = "…";
const OPERATORS = new Set(["$any", "$absent", "$range", "$len", "$head", "$unordered", "$oneOf"]);

/** A JSON object (not an array, not null). */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value is an operator object: every key a known `$` operator. */
function operatorOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((key) => key.startsWith("$"))) {
    return undefined;
  }
  const unknown = keys.find((key) => !OPERATORS.has(key));
  if (unknown !== undefined) {
    throw new Error(`unknown matcher operator ${unknown}`);
  }
  return value;
}

function lengthOf(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    return value.length;
  }
  return typeof value === "string" ? value.length : undefined;
}

function matchOperator(
  operator: Readonly<Record<string, unknown>>,
  got: unknown,
  path: string,
): Mismatch[] {
  const fail = [{ path, expected: operator, got }];
  if ("$any" in operator) {
    return [];
  }
  if ("$absent" in operator) {
    return got === undefined ? [] : fail;
  }
  if ("$range" in operator) {
    const range = operator["$range"];
    const [low, high]: readonly unknown[] = Array.isArray(range) ? range : [];
    if (typeof low !== "number" || typeof high !== "number") {
      throw new Error(`${path}: $range takes [low, high]`);
    }
    return typeof got === "number" && got >= low && got <= high ? [] : fail;
  }
  if ("$oneOf" in operator) {
    const options = operator["$oneOf"];
    if (!Array.isArray(options)) {
      throw new Error(`${path}: $oneOf takes an array`);
    }
    return options.some((each: unknown) => match(each, got, path).length === 0) ? [] : fail;
  }
  if ("$unordered" in operator) {
    return matchUnordered(operator["$unordered"], got, path);
  }
  const head = operator["$head"];
  if ("$len" in operator && lengthOf(got) !== operator["$len"]) {
    return fail;
  }
  if (head === undefined) {
    return [];
  }
  if (!Array.isArray(head)) {
    throw new Error(`${path}: $head takes an array`);
  }
  if (!Array.isArray(got) || got.length < head.length) {
    return fail;
  }
  return head.flatMap((each: unknown, index) => match(each, got[index], `${path}[${index}]`));
}

/** An array whose items match the expected ones in some order, each used once. */
function matchUnordered(expected: unknown, got: unknown, path: string): Mismatch[] {
  if (!Array.isArray(expected)) {
    throw new Error(`${path}: $unordered takes an array`);
  }
  const fail = [{ path, expected: { $unordered: expected }, got }];
  if (!Array.isArray(got) || got.length !== expected.length) {
    return fail;
  }
  return assigned(expected, got) ? [] : fail;
}

/** Whether each expected item can be given a different item, trying the others on a dead end. */
function assigned(expected: readonly unknown[], got: readonly unknown[]): boolean {
  const [first, ...rest] = expected;
  if (expected.length === 0) {
    return true;
  }
  return got.some(
    (item, index) =>
      match(first, item).length === 0 &&
      assigned(
        rest,
        got.filter((_, at) => at !== index),
      ),
  );
}

/** Where `got` differs from `expected`; none when it matches. */
export function match(expected: unknown, got: unknown, path = "$"): Mismatch[] {
  const operator = operatorOf(expected);
  if (operator !== undefined) {
    return matchOperator(operator, got, path);
  }
  if (typeof expected === "string" && expected.endsWith(ELLIPSIS)) {
    return typeof got === "string" && got.startsWith(expected.slice(0, -ELLIPSIS.length))
      ? []
      : [{ path, expected, got }];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(got) || got.length !== expected.length) {
      return [{ path, expected, got }];
    }
    return expected.flatMap((each: unknown, index) => match(each, got[index], `${path}[${index}]`));
  }
  if (isRecord(expected)) {
    if (!isRecord(got)) {
      return [{ path, expected, got }];
    }
    const listed = Object.entries(expected).flatMap(([key, each]) =>
      match(each, got[key], `${path}.${key}`),
    );
    const unlisted = Object.keys(got)
      .filter((key) => !(key in expected) && got[key] !== undefined)
      .map((key) => ({ path: `${path}.${key}`, expected: undefined, got: got[key] }));
    return [...listed, ...unlisted];
  }
  return Object.is(expected, got) ? [] : [{ path, expected, got }];
}
