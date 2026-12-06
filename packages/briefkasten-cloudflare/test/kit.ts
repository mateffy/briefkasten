import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

export {
  GITHUB_SECRET,
  SUBSCRIBER_TOKEN,
  desiredConfig,
  githubDelivery,
  signingKeys,
  type Keys,
} from "../src/test/fakes";

/**
 * The integration tests' kit: the Worker under `wrangler dev` (workerd), a control plane's
 * signing key, signed configs, signed GitHub deliveries, and a WebSocket subscriber.
 */

export const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
export const ADMIN_TOKEN = "bk_admin_integration_0123456789";

export interface RunningWorker {
  readonly url: string;
  dispose(): Promise<void>;
}

export async function startWorker(publicKey: string, persist: string): Promise<RunningWorker> {
  const worker = await unstable_startWorker({
    config: join(PACKAGE, "wrangler.toml"),
    env: "dev",
    envFiles: [],
    bindings: {
      ADMIN_TOKEN: { type: "plain_text", value: ADMIN_TOKEN },
      CONFIG_VERIFY_KEY: { type: "plain_text", value: publicKey },
      MAX_BODY_BYTES: { type: "plain_text", value: "65536" },
    },
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      persist,
      watch: false,
      logLevel: "warn",
    },
  });
  await worker.ready;
  const url = (await worker.url).toString().replace(/\/$/, "");
  return { url, dispose: () => worker.dispose() };
}

/** A WebSocket subscriber that keeps every message it gets. */
export interface Subscriber {
  readonly messages: unknown[];
  /** Resolves with the first `count` messages. */
  received(count: number, timeoutMs?: number): Promise<unknown[]>;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  close(): void;
}

export function subscribe(url: string, token: string): Promise<Subscriber> {
  const socket = new WebSocket(url.replace(/^http/, "ws"), ["briefkasten.v1", `bearer.${token}`]);
  const messages: unknown[] = [];
  const waiters: (() => void)[] = [];
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
    for (const wake of waiters.splice(0)) {
      wake();
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener("close", (event) => {
      resolve({ code: event.code, reason: event.reason });
    });
  });
  return new Promise((resolve, reject) => {
    socket.addEventListener("error", () => {
      reject(new Error("the WebSocket failed"));
    });
    socket.addEventListener("open", () => {
      resolve({
        messages,
        closed,
        close: () => {
          socket.close();
        },
        received: async (count, timeoutMs = 10_000) => {
          const deadline = Date.now() + timeoutMs;
          while (messages.length < count) {
            if (Date.now() > deadline) {
              throw new Error(`got ${messages.length} of ${count} messages`);
            }
            await new Promise<void>((wake) => {
              waiters.push(wake);
              setTimeout(wake, 200);
            });
          }
          return messages.slice(0, count);
        },
      });
    });
  });
}
