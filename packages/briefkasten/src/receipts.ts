import { messageOf } from "./messages";
import {
  MAX_BATCH,
  trimError,
  type ClientMessage,
  type DeliveryInfo,
  type Extension,
  type Hello,
  type Receipt,
  type ReceiptError,
} from "./protocol";

/**
 * The client side of delivery receipts: what an instance owes the gateway (the outbox), and
 * what each delivery it holds can do (ack, nack, keep its lease, be revoked).
 *
 * Receipts travel in batches, so a busy instance sends about one message a second however many
 * events it handles: the outbox flushes every second, or at 50 outcomes, whichever comes first,
 * and at once for a failure only when the gateway retries sooner than the next flush. A long job
 * keeps its lease with a heartbeat, but only once it ran half the timeout, and then at most every
 * half timeout: a job shorter than that costs no message at all.
 */

/** A clock and timers, so a test can drive them. `set` answers what cancels the timer. */
export interface Clock {
  now(): number;
  set(run: () => void, ms: number): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  set: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

/** The outbox flushes at least this often while it holds something. */
export const FLUSH_MS = 1000;
/** ... and at once when it holds this many outcomes. */
export const FLUSH_COUNT = 50;
/** It holds at most this many; past it the oldest goes (and simply times out on the gateway). */
const OUTBOX_LIMIT = 1000;
/** Event ids handled `done` are remembered this long, so a redelivery is answered at once. */
const DONE_MS = 10 * 60 * 1000;
const DONE_LIMIT = 10_000;
/** A handler runs at most this many timeouts before it is failed (unless `maxRunMs` says). */
const MAX_RUN_TIMEOUTS = 10;
const HALF = 2;

/** Sends one message on the current connection; rejects when it cannot. */
export type Sender = (message: ClientMessage) => Promise<void>;

/** The receipts and extends an instance owes, sent in batches on whichever connection is open. */
export class Outbox {
  private receipts: Receipt[] = [];
  private extensions: Extension[] = [];
  private sender: Sender | undefined;
  private timer: (() => void) | undefined;
  private sending: Promise<void> = Promise.resolve();
  /** How many messages it sent: the cost on the gateway's side. */
  sent = 0;

  constructor(
    private readonly clock: Clock = systemClock,
    /** A send failed: told, and what it held is sent on the next connection. */
    private readonly onError: (error: unknown) => void = (): void => undefined,
  ) {}

  /** A connection opened: what is owed goes first. */
  attach(sender: Sender): Promise<void> {
    this.sender = sender;
    return this.flush();
  }

  detach(): void {
    this.sender = undefined;
  }

  /** Queues an outcome; `urgent` sends it now (a failure the gateway retries soon). */
  receipt(receipt: Receipt, urgent = false): Promise<void> {
    this.receipts.push(receipt);
    if (this.receipts.length > OUTBOX_LIMIT) {
      this.receipts.shift();
    }
    if (urgent || this.receipts.length >= FLUSH_COUNT) {
      return this.flush();
    }
    this.later();
    return Promise.resolve();
  }

  /**
   * Keeps a lease: sent at once (a heartbeat goes only past half the timeout, so it is rare and
   * must not wait for the next flush), with whatever receipts are owed.
   */
  extend(extension: Extension): Promise<void> {
    this.extensions = [
      ...this.extensions.filter((each) => each.delivery !== extension.delivery),
      extension,
    ];
    return this.flush();
  }

  /** How many receipts wait to be sent. */
  pending(): number {
    return this.receipts.length;
  }

  private later(): void {
    this.timer ??= this.clock.set(() => {
      this.timer = undefined;
      void this.flush();
    }, FLUSH_MS);
  }

  /** Sends what is owed, a batch of at most 100 of each per message. */
  flush(): Promise<void> {
    this.sending = this.sending.then(() => this.sendOwed());
    return this.sending;
  }

  /**
   * Sends what was owed when the flush started, and only that: what is queued while a send is
   * on its way (a slow receipts POST) waits for its own flush (its timer, the 50th outcome, an
   * urgent failure), so a slow connection does not turn batching off.
   */
  private async sendOwed(): Promise<void> {
    this.timer?.();
    this.timer = undefined;
    const receipts = new Set(this.receipts);
    const extensions = new Set(this.extensions);
    for (;;) {
      const batch = this.receipts.filter((each) => receipts.has(each)).slice(0, MAX_BATCH);
      if (this.sender === undefined || batch.length === 0) {
        break;
      }
      if (!(await this.send(this.sender, { type: "receipts", receipts: batch }))) {
        return;
      }
      // Sent: they go, whatever came (or was dropped past the cap) meanwhile.
      for (const each of batch) {
        receipts.delete(each);
      }
      this.receipts = this.receipts.filter((each) => !batch.includes(each));
    }
    for (;;) {
      const batch = this.extensions.filter((each) => extensions.has(each)).slice(0, MAX_BATCH);
      if (this.sender === undefined || batch.length === 0) {
        return;
      }
      if (!(await this.send(this.sender, { type: "extend", deliveries: batch }))) {
        return;
      }
      for (const each of batch) {
        extensions.delete(each);
      }
      this.extensions = this.extensions.filter((each) => !batch.includes(each));
    }
  }

  private async send(sender: Sender, message: ClientMessage): Promise<boolean> {
    try {
      await sender(message);
      this.sent += 1;
      return true;
    } catch (error) {
      // The connection went, or refused it: it is sent again on the next one.
      this.sender = undefined;
      this.onError(error);
      return false;
    }
  }
}

/** How a handler's failure is told: its message, type and stack, trimmed to 2 KB. */
export function errorOf(error: unknown): ReceiptError {
  if (error instanceof ReceiptFailure) {
    return trimError(error.receipt);
  }
  return trimError(
    error instanceof Error
      ? {
          message: error.message,
          type: error.name,
          ...(error.stack === undefined ? {} : { stack: error.stack }),
        }
      : { message: messageOf(error) },
  );
}

export interface NackOptions {
  /** Seconds until the retry; capped at the subscriber's backoff maximum. */
  readonly retryIn?: number;
  readonly error?: unknown;
}

/** One event as a client hands it on: with receipts, what settles it. */
export interface Delivered<Event> {
  readonly event: Event;
  /** Its delivery (id, attempt, lease); `null` without receipts, where ack and nack do nothing. */
  readonly delivery: DeliveryInfo | null;
  /**
   * Aborted when the gateway takes the delivery back (its lease ran out, another settled it), when
   * it runs past `maxRunMs`, and when the client closes.
   */
  readonly signal: AbortSignal;
  /** It is handled: a `done` receipt. */
  ack(): void;
  /** It failed: a `failed` receipt, retried by the gateway's policy. */
  nack(options?: NackOptions): void;
  /** Whether it was acked or nacked. */
  settled(): boolean;
}

export interface TrackerOptions {
  readonly clock?: Clock;
  /** Scrubs an error before it is sent. */
  readonly redactError?: (error: unknown) => ReceiptError;
  /** A handler that runs longer is failed with "ran longer than …" (default 10 × the timeout). */
  readonly maxRunMs?: number;
  /** A message could not be sent (a refused receipts POST); it stays owed. */
  readonly onError?: (error: unknown) => void;
}

/**
 * The deliveries an instance holds: each one's heartbeat, its signal, and its receipt into the
 * outbox. The same for the SDK's handlers and the CLI's `listen --ack`.
 */
export class Tracker {
  readonly outbox: Outbox;
  private hello: Hello | undefined;
  private readonly held = new Map<
    string,
    { readonly abort: AbortController; readonly stop: () => void }
  >();
  private readonly done = new Map<string, number>();
  private readonly clock: Clock;
  /** What `drained()` waits on: called once no delivery is held. */
  private idle: (() => void)[] = [];

  constructor(private readonly options: TrackerOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.outbox = new Outbox(this.clock, options.onError);
  }

  /** The gateway's hello: the timeout and the retry wait the receipts keep to. */
  greet(hello: Hello): void {
    this.hello = hello;
  }

  /** The gateway took a delivery back: its handler's signal aborts. */
  revoke(delivery: string): void {
    this.held.get(delivery)?.abort.abort(new Error(`the gateway took delivery ${delivery} back`));
  }

  /** How many deliveries it holds now. */
  holding(): number {
    return this.held.size;
  }

  /** Resolves once it holds no delivery (each settled), or after `ms`, whichever comes first. */
  drained(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.held.size === 0) {
        resolve();
        return;
      }
      const timer = this.clock.set(resolve, ms);
      this.idle.push(() => {
        timer();
        resolve();
      });
    });
  }

  /**
   * One event to hand on. Without a delivery it is as it always was. An event already handled
   * `done` here comes back acked at once (`undefined`): a redelivery the instance finished.
   */
  track<Event extends { readonly id: string }>(
    event: Event,
    delivery: DeliveryInfo | undefined,
    closing: AbortSignal,
  ): Delivered<Event> | undefined {
    if (delivery === undefined) {
      // Nothing to revoke or time out: the client's closing is its signal (no listener each).
      return {
        event,
        delivery: null,
        signal: closing,
        ack: () => undefined,
        nack: () => undefined,
        settled: () => false,
      };
    }
    this.forgetOld();
    if (this.done.has(event.id)) {
      void this.outbox.receipt({ delivery: delivery.id, outcome: "done", durationMs: 0 });
      return undefined;
    }
    const abort = new AbortController();
    const onClose = (): void => {
      abort.abort(closing.reason);
    };
    closing.addEventListener("abort", onClose);
    const started = this.clock.now();
    const timeout = this.hello?.receipts?.timeoutMs ?? delivery.leaseMs;
    const maxRunMs = this.options.maxRunMs ?? MAX_RUN_TIMEOUTS * timeout;
    let settled = false;
    /** Extends the lease every half timeout; answers how to cancel the next extension. */
    const heartbeat = (): (() => void) =>
      this.clock.set(() => {
        void this.outbox.extend({ delivery: delivery.id });
        beat = heartbeat();
      }, timeout / HALF);
    let beat = heartbeat();
    const limit = this.clock.set(() => {
      settle("failed", { error: new Error(`ran longer than ${maxRunMs} ms`) });
      abort.abort(new Error(`ran longer than ${maxRunMs} ms`));
    }, maxRunMs);
    const stop = (): void => {
      beat();
      limit();
      closing.removeEventListener("abort", onClose);
      this.held.delete(delivery.id);
      if (this.held.size === 0) {
        const idle = this.idle;
        this.idle = [];
        for (const each of idle) {
          each();
        }
      }
    };
    this.held.set(delivery.id, { abort, stop });
    const settle = (outcome: "done" | "failed", options: NackOptions = {}): void => {
      if (settled) {
        return;
      }
      settled = true;
      stop();
      const durationMs = Math.max(0, this.clock.now() - started);
      if (outcome === "done") {
        this.done.set(event.id, this.clock.now());
        for (const id of this.done.keys()) {
          if (this.done.size <= DONE_LIMIT) {
            break;
          }
          this.done.delete(id);
        }
        void this.outbox.receipt({ delivery: delivery.id, outcome, durationMs });
        return;
      }
      const error = options.error === undefined ? undefined : this.redact(options.error);
      const retryMs =
        options.retryIn === undefined
          ? (this.hello?.receipts?.retryMs ?? 0)
          : options.retryIn * 1000;
      void this.outbox.receipt(
        {
          delivery: delivery.id,
          outcome,
          durationMs,
          ...(options.retryIn === undefined ? {} : { retryIn: options.retryIn }),
          ...(error === undefined || this.hello?.receipts?.errors === false ? {} : { error }),
        },
        retryMs < FLUSH_MS,
      );
    };
    return {
      event,
      delivery,
      signal: abort.signal,
      ack: () => {
        settle("done");
      },
      nack: (options) => {
        settle("failed", options);
      },
      settled: () => settled,
    };
  }

  /** Stops every heartbeat: the client closes. */
  close(): void {
    for (const each of this.held.values()) {
      each.stop();
    }
  }

  private redact(error: unknown): ReceiptError {
    return trimError(this.options.redactError?.(error) ?? errorOf(error));
  }

  private forgetOld(): void {
    const before = this.clock.now() - DONE_MS;
    for (const [id, at] of this.done) {
      if (at >= before) {
        return;
      }
      this.done.delete(id);
    }
  }
}

/**
 * Thrown by `idempotent()` when another instance runs the same key: the event is failed with a
 * `retryIn` of the lock's remaining time, so the duplicate waits instead of running twice.
 */
export class AlreadyRunning extends Error {
  constructor(
    readonly key: string,
    /** How long the other run's lock still holds, in milliseconds. */
    readonly remainingMs: number,
  ) {
    super(`${key} is running elsewhere`);
    this.name = "AlreadyRunning";
  }
}

/** A failure that says what its receipt reports (a command's exit code and stderr tail). */
export class ReceiptFailure extends Error {
  constructor(
    message: string,
    readonly receipt: ReceiptError,
  ) {
    super(message);
    this.name = "ReceiptFailure";
  }
}

/** The last 1.5 KB of a command's stderr goes with its failure. */
const STDERR_TAIL_BYTES = 1536;

/** A command that exited non-zero, as a receipt reports it: `exit <n>`, its stderr's tail. */
export function exitFailure(label: string, exitCode: number, stderr: string): ReceiptFailure {
  const bytes = new TextEncoder().encode(stderr);
  const tail = new TextDecoder().decode(
    bytes.subarray(Math.max(0, bytes.length - STDERR_TAIL_BYTES)),
  );
  return new ReceiptFailure(
    `${label} failed (exit ${exitCode})${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}`,
    {
      message: `exit ${exitCode}`,
      type: "exit",
      ...(tail === "" ? {} : { stack: tail.replace(/^�/, "") }),
    },
  );
}

/** With receipts and no prefetch given, this many events run at once. */
export const CONCURRENCY = 10;

/** How many events run at once: one after another without receipts; with them, the concurrency. */
export function concurrencyOf(options: {
  readonly receipts: boolean;
  readonly concurrency?: number | undefined;
  readonly prefetch?: number | undefined;
}): number {
  return options.receipts ? (options.concurrency ?? options.prefetch ?? CONCURRENCY) : 1;
}

/**
 * Runs `handle` for each item, up to `limit` at once, and waits for all that run before it ends.
 * A `handle` that rejects ends it with that error. `stop`, asked after each item is started, ends
 * it early: what runs, and then `drain`, finish before the items are closed. The answer says
 * whether it stopped early.
 */
export async function eachAtOnce<T>(
  items: AsyncIterable<T>,
  limit: number,
  handle: (item: T) => Promise<void>,
  options: { readonly stop?: () => boolean; readonly drain?: () => Promise<void> } = {},
): Promise<boolean> {
  const active = new Set<Promise<void>>();
  try {
    for await (const item of items) {
      const work = handle(item);
      active.add(work);
      void work.finally(() => active.delete(work)).catch(() => undefined);
      while (active.size >= limit) {
        await Promise.race(active);
      }
      if (options.stop?.() === true) {
        await Promise.all(active);
        await options.drain?.();
        return true;
      }
    }
    return false;
  } finally {
    await Promise.allSettled(active);
  }
}

/**
 * Settles a delivery by how its work ended, unless it was settled by hand: nothing thrown is
 * `done`; `AlreadyRunning` waits for the lock; anything else is `failed` with the error.
 */
export function settleBy(delivered: Delivered<unknown>, failure: unknown): void {
  if (delivered.settled()) {
    return;
  }
  if (failure === undefined) {
    delivered.ack();
  } else if (failure instanceof AlreadyRunning) {
    delivered.nack({ retryIn: Math.max(1, Math.ceil(failure.remainingMs / 1000)) });
  } else {
    delivered.nack({ error: failure });
  }
}
