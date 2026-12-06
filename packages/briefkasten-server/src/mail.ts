import { recordOf, type Mailer } from "briefkasten";

/**
 * The mail adapters that need no socket of their own: Resend (an HTTP API: the hosted service's
 * mailer, it sends to anyone), Cloudflare Email Sending (a Worker's `send_email` binding: on the
 * free Workers plan it reaches only addresses verified in the operator's own account, which is
 * all a private instance needs), and the console (development: the code appears in the log).
 * SMTP is in `node/smtp.ts`. Each sends the sign-in codes and nothing else.
 */

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const RESEND_URL = "https://api.resend.com/emails";

function idOf(body: unknown): string {
  const record = recordOf(body);
  const id = record["id"] ?? record["messageId"];
  return typeof id === "string" ? id : "unknown";
}

function reasonOf(body: unknown): string {
  const message = recordOf(body)["message"];
  return typeof message === "string" ? message : "no reason given";
}

export function resendMailer(options: {
  readonly apiKey: string;
  readonly from: string;
  readonly fetch?: Fetch;
}): Mailer {
  const send =
    options.fetch ?? ((input: string, init: RequestInit): Promise<Response> => fetch(input, init));
  return {
    name: "resend",
    async send(message) {
      const response = await send(RESEND_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: message.from ?? options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
        }),
      });
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        throw new Error(`resend answered ${response.status}: ${reasonOf(body)}`);
      }
      return { id: idOf(body) };
    },
  };
}

/** A Worker's `send_email` binding, as Cloudflare Email Sending gives it. */
export interface CloudflareEmailBinding {
  send(message: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<unknown>;
}

/**
 * Cloudflare Email Sending through a Worker's `send_email` binding. It exists only inside a
 * Worker: on Node there is no binding to pass, so a Node instance mails through Resend or SMTP.
 */
export function cloudflareMailer(options: {
  readonly binding: CloudflareEmailBinding;
  readonly from: string;
}): Mailer {
  return {
    name: "cloudflare",
    async send(message) {
      const result = await options.binding.send({
        from: message.from ?? options.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      });
      return { id: idOf(result) };
    },
  };
}

/** Prints each message to the log: for development, where nothing should leave the machine. */
export function consoleMailer(options: { readonly log: (line: string) => void }): Mailer {
  let count = 0;
  return {
    name: "console",
    send(message) {
      count += 1;
      options.log(`mail to ${message.to}: ${message.subject}\n${message.text}`);
      return Promise.resolve({ id: `console-${count}` });
    },
  };
}
