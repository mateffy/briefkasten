import { afterAll, vi } from "vitest";

/**
 * What a fresh worker gave every test file, now that files share one (`isolate: false` in
 * `vitest.shared.ts`): at the end of a file, its spies are restored, its fake timers are real
 * again, and its stubbed globals and environment variables are put back. The next file starts
 * from what the environment made, not from what this one left.
 *
 * The document is the one thing that stays behind: a file's renders live in it (and a chart
 * library keeps its own measuring span in it for good), so the next file's queries can match
 * another file's leftovers. Empty it, as a fresh worker would. A package without a DOM has none:
 * the document is reached through the global object, which the node project has no types for.
 */
function emptyDocument(): void {
  const root: unknown = Reflect.get(globalThis, "document");
  if (typeof root !== "object" || root === null) {
    return;
  }
  const body: unknown = Reflect.get(root, "body");
  if (typeof body !== "object" || body === null) {
    return;
  }
  Reflect.set(body, "innerHTML", "");
}

afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  emptyDocument();
});
