import {
  FORWARD_FILE,
  MAX_FORWARD_SECONDS,
  messageOf,
  newWebhookSecret,
  parseForwards,
  resolvedTargetRefusal,
  targetHostName,
  type Forward,
  type ForwardShape,
} from "briefkasten";
import type { Deps } from "./deps";
import { exists, modeOf, readJson } from "./files";
import { text } from "./ops";
import type { Notice } from "./output";
import { durationOf } from "./values";

/**
 * Which targets a forwarding listener sends to: the flags (`--forward-to`, `--forwards-file`,
 * `--no-forwards`, `--as`, `--sign`, `--forward-timeout`, `--allow-private`), the forwards file
 * beside the person and its reload, and the name lookups that hold a target to the target rules.
 * Sending an event to them is `./forward.ts`.
 */

/** What a run did, for the line it ends with. */
export interface ForwardTally {
  /** Events the stream handed over. */
  seen: number;
  /** Events every selected forward accepted. */
  forwarded: number;
  /** Events some forward did not accept (with receipts, the gateway tries them again). */
  failed: number;
  /** Events no forward takes. */
  skipped: number;
  /** Forwards given up after their retries (only with `--no-ack`). */
  dead: number;
}

/** What this listener forwards to, and how much it says. */
export interface Forwarding {
  /** The forwards in use; a reload of the file puts its new ones here. */
  forwards: readonly Forward[];
  /** `--no-ack`: retry here, because the gateway will not. */
  readonly noAck: boolean;
  readonly quiet: boolean;
  readonly verbose: boolean;
  /** The forwards that answered `410 Gone` during this run; they are not tried again. */
  readonly disabled: Set<string>;
  readonly tally: ForwardTally;
  /** The forwards file in use, to watch for edits; none with `--forward-to` alone. */
  readonly watched?: {
    readonly path: string;
    /** Reads it again; when it is wrong now, the forwards stay as they were and it says why. */
    readonly reload: (notice: Notice) => Promise<void>;
  };
}

/** The flags that say what to forward to: one inline target, a file, or both. */
export interface ForwardsQuery {
  readonly inline?: string | undefined;
  readonly path?: string | undefined;
  /** `--no-forwards`: leave out the `briefkasten.forward.json` beside the person. */
  readonly noForwards: boolean;
  readonly shape?: ForwardShape | undefined;
  readonly secret?: string | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly allowPrivate: boolean;
}

export interface ForwardsResult {
  /** Every forward: the file's, then the inline one. */
  readonly forwards: readonly Forward[];
  /** The inline `--forward-to` target's forward, kept as it is when the file is read again. */
  readonly inline: readonly Forward[];
  /** The forwards file that was read. */
  readonly file?: string;
  /** A secret this run made for the inline target, printed once. */
  readonly minted?: string;
  /** Said once at the start: a file with secrets that others may read. */
  readonly warning?: string;
}

/**
 * The forwards a run uses: the file's (`--forwards-file`, or `briefkasten.forward.json` beside
 * the person, unless `--no-forwards`) plus the inline `--forward-to` target, named `default`,
 * with the shape, secret and timeout the flags gave. Everything is validated once, as one list,
 * and a target named by a host name is looked up: where it resolves must pass the target rules.
 */
export async function forwardsOf(deps: Deps, query: ForwardsQuery): Promise<ForwardsResult> {
  const fromFile = await fileOf(deps, query);
  const { inline, minted } = inlineOf(query);
  const forwards = combined(fromFile?.forwards ?? [], inline);
  if (forwards.length === 0) {
    return { forwards: [], inline: [] };
  }
  await checkResolved(deps, forwards, query.allowPrivate);
  const warning =
    fromFile?.readable === true && fromFile.forwards.some((forward) => forward.secrets.length > 0)
      ? `${fromFile.path} holds secrets and other users can read it: chmod 600 ${fromFile.path}`
      : undefined;
  return {
    forwards,
    inline,
    ...(fromFile === undefined ? {} : { file: fromFile.path }),
    ...(minted === undefined ? {} : { minted }),
    ...(warning === undefined ? {} : { warning }),
  };
}

/** The forwards file a run reads: the one named, else the one beside the person if it is there. */
async function fileOf(deps: Deps, query: ForwardsQuery): Promise<ForwardsFile | undefined> {
  if (query.path !== undefined) {
    return readForwardsFile(query.path, query.allowPrivate);
  }
  const beside = `${deps.cwd}/${FORWARD_FILE}`;
  // A discovered file is optional; a named one is not.
  return query.noForwards || !(await exists(beside))
    ? undefined
    : readForwardsFile(beside, query.allowPrivate);
}

/** The `--forward-to` target's forward, and the secret made for it when none was given. */
function inlineOf(query: ForwardsQuery): {
  readonly inline: readonly Forward[];
  readonly minted?: string;
} {
  if (query.inline === undefined) {
    return { inline: [] };
  }
  const shape = query.shape ?? "standard-webhooks";
  const given = shape === "standard-webhooks" ? query.secret : undefined;
  const minted =
    shape === "standard-webhooks" && given === undefined
      ? newWebhookSecret((size) => crypto.getRandomValues(new Uint8Array(size)))
      : undefined;
  const secret = given ?? minted;
  const inline = parseForwards(
    {
      forwards: [
        {
          name: "default",
          to: query.inline,
          as: shape,
          ...(secret === undefined ? {} : { secret }),
          ...(query.timeoutSeconds === undefined ? {} : { timeoutSeconds: query.timeoutSeconds }),
        },
      ],
    },
    { allowPrivate: query.allowPrivate },
  );
  return { inline, ...(minted === undefined ? {} : { minted }) };
}

/** The forwarding of a run, from its forwards and the flags that say how loud it is. */
export function forwardingOf(
  deps: Deps,
  query: ForwardsQuery,
  result: ForwardsResult,
  options: { readonly noAck: boolean; readonly quiet: boolean; readonly verbose: boolean },
): Forwarding {
  const path = result.file;
  const forwarding: Forwarding = {
    forwards: result.forwards,
    ...options,
    disabled: new Set<string>(),
    tally: { seen: 0, forwarded: 0, failed: 0, skipped: 0, dead: 0 },
    ...(path === undefined
      ? {}
      : {
          watched: {
            path,
            reload: (notice: Notice) => reload(deps, forwarding, path, query, result, notice),
          },
        }),
  };
  return forwarding;
}

/** Reads the forwards file again into a running forwarding; a wrong file changes nothing. */
async function reload(
  deps: Deps,
  forwarding: Forwarding,
  path: string,
  query: ForwardsQuery,
  result: ForwardsResult,
  notice: Notice,
): Promise<void> {
  try {
    const fromFile = await readForwardsFile(path, query.allowPrivate);
    const forwards = combined(fromFile.forwards, result.inline);
    await checkResolved(deps, forwards, query.allowPrivate);
    forwarding.forwards = forwards;
    const names = forwards.map((forward) => forward.name);
    notice("reload", `${path}: forwarding to ${names.join(", ")}`, { path, forwards: names });
  } catch (error) {
    notice("error", `${messageOf(error)}; the forwards stay as they were`, {
      message: messageOf(error),
    });
  }
}

/** A forwards file's forwards, and whether users other than its owner can read it. */
interface ForwardsFile {
  readonly path: string;
  readonly forwards: readonly Forward[];
  readonly readable: boolean;
}

async function readForwardsFile(path: string, allowPrivate: boolean): Promise<ForwardsFile> {
  if (!(await exists(path))) {
    throw new Error(`${path}: no such file`);
  }
  const value = await readJson(path).catch((error: unknown) => {
    throw new Error(`${path}: not JSON`, { cause: error });
  });
  let forwards: readonly Forward[];
  try {
    forwards = parseForwards(value, { allowPrivate });
  } catch (error) {
    throw new Error(`${path}: ${messageOf(error)}`, { cause: error });
  }
  // The mode's last six bits are the group's and the others' permissions.
  return { path, forwards, readable: (await modeOf(path)) % 0o100 !== 0 };
}

/** The file's forwards and the inline one, as one list with unique names. */
function combined(fromFile: readonly Forward[], inline: readonly Forward[]): readonly Forward[] {
  if (inline.length > 0 && fromFile.some((forward) => forward.name === "default")) {
    throw new Error(
      'the forwards file already has one named "default": --forward-to is the default target, so rename it in the file',
    );
  }
  return [...fromFile, ...inline];
}

/**
 * Looks up every target named by a host name: each address it resolves to must pass the rule a
 * literal address passes. A name is looked up when the forwards are read, not before each request.
 */
async function checkResolved(
  deps: Deps,
  forwards: readonly Forward[],
  allowPrivate: boolean,
): Promise<void> {
  for (const forward of forwards) {
    const host = targetHostName(forward.to);
    if (host === undefined) {
      continue;
    }
    const refusal = resolvedTargetRefusal(host, await deps.resolve(host), allowPrivate);
    if (refusal !== undefined) {
      throw new Error(`the forward "${forward.name}": ${refusal}`);
    }
  }
}

/** The flags that only mean something when the listener forwards. */
const FORWARD_FLAGS = ["as", "sign", "forward-timeout", "allow-private", "verbose", "quiet"];

/**
 * The forwards this run sends to, from the flags and the file: `--forward-to` is one target named
 * `default`; `--forwards-file` names a file (or the one beside the person is read);
 * `--no-forwards` leaves that one out. A standard-webhooks target with no secret gets a new one,
 * printed once.
 */
export async function forwardingFromFlags(
  deps: Deps,
  record: Record<string, unknown>,
): Promise<Forwarding | undefined> {
  const inline = text(record, "forward-to");
  if (inline !== undefined && text(record, "exec") !== undefined) {
    throw new Error("--forward-to and --exec are two ways to handle an event: give one");
  }
  const shape = text(record, "as");
  if (shape !== undefined && shape !== "raw" && shape !== "standard-webhooks") {
    throw new Error("--as takes standard-webhooks or raw");
  }
  const sign = text(record, "sign");
  if (shape === "raw" && sign !== undefined) {
    throw new Error("--as raw is not signed: use --as standard-webhooks");
  }
  const forwardTimeout = text(record, "forward-timeout");
  const timeoutMs =
    forwardTimeout === undefined ? undefined : durationOf(forwardTimeout, "forward-timeout");
  if (timeoutMs !== undefined && timeoutMs > MAX_FORWARD_SECONDS * 1000) {
    throw new Error("--forward-timeout is at most 1h");
  }
  const query: ForwardsQuery = {
    inline,
    path: text(record, "forwards-file"),
    noForwards: record["forwards"] === false,
    ...(shape === undefined ? {} : { shape }),
    secret: sign ?? deps.env["BRIEFKASTEN_FORWARD_SECRET"],
    ...(timeoutMs === undefined ? {} : { timeoutSeconds: Math.ceil(timeoutMs / 1000) }),
    allowPrivate: record["allow-private"] === true,
  };
  const result = await forwardsOf(deps, query);
  if (result.forwards.length === 0) {
    const given = FORWARD_FLAGS.find(
      (flag) => record[flag] !== undefined && record[flag] !== false,
    );
    if (given !== undefined) {
      throw new Error(
        `--${given} is for forwarding: give --forward-to <url> or a forwards file (${FORWARD_FILE})`,
      );
    }
    return undefined;
  }
  if (result.minted !== undefined) {
    deps.io.err(
      `briefkasten: no --sign: signing forwards with a new secret (give it to the receiver): ${result.minted}`,
    );
  }
  if (result.warning !== undefined) {
    deps.io.err(`briefkasten: ${result.warning}`);
  }
  return forwardingOf(deps, query, result, {
    noAck: record["ack"] === false,
    quiet: record["quiet"] === true,
    verbose: record["verbose"] === true,
  });
}
