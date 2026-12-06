import type { z } from "zod";

export const API_PREFIX = "/api/v1";

/** The header an admin token names the tenant of a `tenant` operation with. */
export const TENANT_HEADER = "briefkasten-tenant";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who may call: `public` anyone, `any` every valid token, `manage` a tenant's manage token
 * (or an admin naming the tenant), `admin` an admin token of a `multi` instance.
 */
export type Access = "public" | "any" | "manage" | "admin";

export interface Operation<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> {
  readonly id: string;
  readonly method: Method;
  readonly path: string;
  readonly summary: string;
  readonly access: Access;
  /** Whether it acts on one tenant (an admin token names it with `Briefkasten-Tenant`). */
  readonly tenant: boolean;
  readonly input: I;
  readonly output: O;
  /** Parses an input (path, query or body fields together). */
  readInput(data: unknown): z.ZodSafeParseResult<z.output<I>>;
  /** Parses an answer. */
  readOutput(data: unknown): z.ZodSafeParseResult<z.output<O>>;
}

export function op<const I extends z.ZodObject, const O extends z.ZodType>(
  definition: Omit<Operation<I, O>, "readInput" | "readOutput">,
): Operation<I, O> {
  return {
    ...definition,
    readInput: (data) => definition.input.safeParse(data),
    readOutput: (data) => definition.output.safeParse(data),
  };
}
