import type { z } from "zod";
import type { AdapterBinding, EventsTable } from "./adapter";
import type { BriefkastenEvent } from "./events";

// ──────────────────────────────────────────────────────────────
// Types: the body a pattern's events carry
// ──────────────────────────────────────────────────────────────

/** A source's event table by its name: `{ github: typeof githubEvents }`. */
export type SourceTables = Readonly<Record<string, EventsTable>>;

/** No known sources: every body is `AnyBody` (a client that names no event tables). */
export type NoTables = Readonly<Record<never, EventsTable>>;

/** The event tables of a `sources` map of adapter bindings. */
export type TablesOf<S> = {
  readonly [K in keyof S]: S[K] extends AdapterBinding<string, infer T> ? T : EventsTable;
};

/** What an event's body is when nothing narrower is known. */
export type AnyBody = Readonly<Record<string, unknown>>;

/** The parsed body of one event schema. */
type Parsed<S> = S extends z.ZodType ? z.output<S> : AnyBody;

/** Every body a table's events carry. */
type AnyOf<T extends EventsTable> = { [K in keyof T]: Parsed<T[K]> }[keyof T];

/**
 * The body of the events an event pattern names in one table: an event's name is its table key,
 * or that key and an action (`pull_request.opened`, `pull_request.*`).
 */
type EventBody<T extends EventsTable, Name extends string> = Name extends keyof T
  ? Parsed<T[Name]>
  : Name extends `${infer Base}.${string}`
    ? Base extends keyof T
      ? Parsed<T[Base]>
      : AnyOf<T>
    : AnyOf<T>;

/** The body a pattern's events carry: typed for `source:event` of a known source. */
export type BodyOf<Tables extends SourceTables, P> = P extends readonly (infer Each)[]
  ? BodyOf<Tables, Each>
  : P extends `${infer Source}:${infer Name}`
    ? Name extends `${string}:${string}`
      ? AnyBody
      : Source extends keyof Tables
        ? EventBody<Tables[Source], Name>
        : AnyBody
    : AnyBody;

/** An event whose body is typed. */
export type TypedEvent<Body> = Omit<BriefkastenEvent, "body"> & { readonly body: Body };

/** A pattern `on()` takes: `source:event` of a known source is completed by the editor. */
export type Pattern<Tables extends SourceTables> =
  | `${Extract<keyof Tables, string>}:${string}`
  | (string & Record<never, never>);
