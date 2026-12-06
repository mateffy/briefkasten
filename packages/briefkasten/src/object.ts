/**
 * Converts an unknown value to a plain string-keyed record, using
 * `Object.entries` so no type assertion is needed. Non-objects become {}.
 */
export function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

/** Reads a string field from an unknown record, or "" when absent. */
export function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** Reads a finite number field from an unknown record, or 0 when absent. */
export function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
