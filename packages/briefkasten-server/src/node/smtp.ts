import { randomUUID } from "node:crypto";
import { connect as plainConnect } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import type { Mailer } from "briefkasten";

/**
 * A minimal SMTP client (RFC 5321) for the sign-in codes: implicit TLS on 465, or plain then
 * STARTTLS on 587, AUTH PLAIN, one recipient, a text body. Enough for a self-hosted instance that
 * mails through its own provider; nothing here sends unless an instance is configured to.
 */

export interface SmtpOptions {
  readonly host: string;
  readonly port: number;
  /** `true`: TLS from the first byte. `false`: plain, upgraded with STARTTLS when offered. */
  readonly secure: boolean;
  readonly user?: string | undefined;
  readonly password?: string | undefined;
  readonly from: string;
  /** The name this client greets with (EHLO). */
  readonly name?: string;
  /** Opens the connection; TLS or plain per `secure`. */
  readonly connect?: (options: SmtpEndpoint) => Promise<Duplex>;
  /** Wraps a plain connection in TLS after STARTTLS. */
  readonly upgrade?: (socket: Duplex, host: string) => Promise<Duplex>;
}

export interface SmtpEndpoint {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
}

interface Reply {
  readonly code: number;
  readonly lines: readonly string[];
}

function opened(socket: Duplex, event: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/** The default connection: TLS or a plain socket. */
export function connectSmtp(endpoint: SmtpEndpoint): Promise<Duplex> {
  return endpoint.secure
    ? opened(
        tlsConnect({ host: endpoint.host, port: endpoint.port, servername: endpoint.host }),
        "secureConnect",
      )
    : opened(plainConnect({ host: endpoint.host, port: endpoint.port }), "connect");
}

/** The default STARTTLS upgrade. */
export function upgradeSmtp(socket: Duplex, host: string): Promise<Duplex> {
  return opened(tlsConnect({ socket, servername: host }), "secureConnect");
}

const REPLY_END = /^(\d{3}) /;

/** Reads SMTP replies (one or several lines each) from a socket. */
export class Replies {
  private buffer = "";
  private lines: string[] = [];
  private pending:
    | { readonly resolve: (reply: Reply) => void; readonly reject: (error: Error) => void }
    | undefined;
  private failure: Error | undefined;
  private readonly ready: Reply[] = [];

  constructor(private readonly socket: Duplex) {
    socket.on("data", this.data);
    socket.on("error", this.fail);
    socket.on("close", this.closed);
  }

  private readonly data = (chunk: Buffer): void => {
    this.buffer += chunk.toString("utf8");
    let end = this.buffer.indexOf("\r\n");
    while (end !== -1) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      this.lines.push(line);
      const match = REPLY_END.exec(line);
      if (match !== null) {
        this.ready.push({ code: Number(match[1]), lines: this.lines });
        this.lines = [];
      }
      end = this.buffer.indexOf("\r\n");
    }
    this.deliver();
  };

  private readonly fail = (error: Error): void => {
    this.failure ??= error;
    this.deliver();
  };

  private readonly closed = (): void => {
    this.fail(new Error("smtp: the server closed the connection"));
  };

  private deliver(): void {
    const pending = this.pending;
    if (pending === undefined) {
      return;
    }
    const next = this.ready.shift();
    if (next !== undefined) {
      pending.resolve(next);
    } else if (this.failure !== undefined) {
      pending.reject(this.failure);
    } else {
      return;
    }
    this.pending = undefined;
  }

  next(): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.deliver();
    });
  }

  detach(): void {
    this.socket.off("data", this.data);
    this.socket.off("error", this.fail);
    this.socket.off("close", this.closed);
  }
}

/** The bare address of `Name <address>`. */
export function addressOf(mailbox: string): string {
  return /<([^>]+)>/.exec(mailbox)?.[1] ?? mailbox.trim();
}

function header(value: string): string {
  // A header holds ASCII only; anything else is an encoded word (RFC 2047).
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** The message as DATA carries it: headers, a blank line, the dot-stuffed body. */
export function renderMessage(input: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly id: string;
  readonly date: Date;
}): string {
  const body = input.text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
  return [
    `From: ${header(input.from)}`,
    `To: ${input.to}`,
    `Subject: ${header(input.subject)}`,
    `Date: ${input.date.toUTCString()}`,
    `Message-ID: <${input.id}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    body,
  ].join("\r\n");
}

export function smtpMailer(options: SmtpOptions): Mailer {
  const connect = options.connect ?? connectSmtp;
  const upgrade = options.upgrade ?? upgradeSmtp;
  const name = options.name ?? "briefkasten";

  return {
    name: "smtp",
    async send(message) {
      let socket = await connect(options);
      let replies = new Replies(socket);
      const expect = async (codes: readonly number[], what: string): Promise<Reply> => {
        const reply = await replies.next();
        if (!codes.includes(reply.code)) {
          throw new Error(`smtp: ${what} refused: ${reply.lines.join(" ")}`);
        }
        return reply;
      };
      const command = (line: string, codes: readonly number[], what: string): Promise<Reply> => {
        socket.write(`${line}\r\n`);
        return expect(codes, what);
      };
      try {
        await expect([220], "greeting");
        const hello = await command(`EHLO ${name}`, [250], "EHLO");
        if (!options.secure && hello.lines.some((line) => /^250[ -]STARTTLS/i.test(line))) {
          await command("STARTTLS", [220], "STARTTLS");
          replies.detach();
          socket = await upgrade(socket, options.host);
          replies = new Replies(socket);
          await command(`EHLO ${name}`, [250], "EHLO");
        }
        if (options.user !== undefined) {
          const plain = Buffer.from(`\0${options.user}\0${options.password ?? ""}`, "utf8");
          await command(`AUTH PLAIN ${plain.toString("base64")}`, [235], "AUTH");
        }
        const from = message.from ?? options.from;
        const id = `${randomUUID()}@${addressOf(from).split("@")[1] ?? name}`;
        await command(`MAIL FROM:<${addressOf(from)}>`, [250], "MAIL FROM");
        await command(`RCPT TO:<${addressOf(message.to)}>`, [250, 251], "RCPT TO");
        await command("DATA", [354], "DATA");
        const text = renderMessage({ ...message, from, id, date: new Date() });
        await command(`${text}\r\n.`, [250], "the message");
        await command("QUIT", [221], "QUIT");
        return { id };
      } finally {
        replies.detach();
        socket.destroy();
      }
    },
  };
}
