/** The environment variable that names this process's instance of a subscriber. */
export const INSTANCE_ENV = "BRIEFKASTEN_INSTANCE";

/** The process's environment variables; none where there is no `process` (a browser). */
export function processEnv(): Readonly<Record<string, string | undefined>> {
  return typeof process === "undefined" ? {} : process.env;
}

/**
 * An instance's id: the one given, else `BRIEFKASTEN_INSTANCE`; an empty one is none, so the
 * gateway names one. `connect()`, `app.run()` and the CLI all read it here.
 */
export function instanceId(
  given: string | undefined,
  env: Readonly<Record<string, string | undefined>> = processEnv(),
): string | undefined {
  const id = given ?? env[INSTANCE_ENV];
  return id === "" ? undefined : id;
}
