import { Directory } from "./directory";
import type { Env, HibernatingSocket, ObjectState } from "./runtime";
import { TenantHost } from "./tenant";
import { workersSockets } from "./workers";

/**
 * The Durable Object classes the Worker exports (`wrangler.toml` binds them): one per tenant, and
 * the directory. Each is a thin shell over a class that runs without the Workers runtime.
 */

const CLOSE_NORMAL = 1000;

export class TenantObject {
  private readonly host: TenantHost;

  constructor(state: ObjectState, env: Env) {
    this.host = new TenantHost({ state, env, factory: workersSockets });
    // Nothing is handled before the sessions of the sockets kept while the object slept are open.
    void state.blockConcurrencyWhile(() => this.host.wake());
  }

  fetch(request: Request): Promise<Response> {
    return this.host.fetch(request);
  }

  /**
   * The runtime answers `ping` itself without waking the object; a subscriber's receipts and
   * extends wake it and go to the dispatcher. Anything else is ignored.
   */
  webSocketMessage(socket: HibernatingSocket, message: string | ArrayBuffer): Promise<void> {
    return this.host.message(socket, message);
  }

  webSocketClose(socket: HibernatingSocket): void {
    this.host.closed(socket);
    try {
      socket.close(CLOSE_NORMAL, "closed");
    } catch {
      // Already closed on both sides.
    }
  }

  webSocketError(socket: HibernatingSocket): void {
    this.host.closed(socket);
  }

  alarm(): Promise<void> {
    return this.host.alarm();
  }
}

export { Directory };
