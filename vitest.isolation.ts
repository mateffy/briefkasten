import { afterAll, vi } from "vitest";

/**
 * What a fresh worker gave every test file, now that files share one (`isolate: false` in
 * `vitest.shared.ts`): at the end of a file, its spies are restored, its fake timers are real
 * again, and its stubbed globals and environment variables are put back. The next file starts
 * from what the environment made, not from what this one left.
 */
afterAll(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
