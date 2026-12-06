import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Duplex } from "node:stream";
import { Replies, addressOf, connectSmtp, renderMessage, smtpMailer, upgradeSmtp } from "./smtp";

/** A fake SMTP server on a local port that answers from a script and records what it hears. */
interface FakeSmtp {
  readonly port: number;
  readonly heard: string[];
  readonly data: string[];
  close(): Promise<void>;
}

interface Script {
  readonly ehlo?: readonly string[];
  readonly answers?: Readonly<Record<string, string>>;
  /** Close the connection instead of greeting. */
  readonly hangUp?: boolean;
  /** End the connection after answering STARTTLS, so a TLS handshake fails at once. */
  readonly endAfterStarttls?: boolean;
}

const servers: Server[] = [];
const sockets: Socket[] = [];

async function fakeSmtp(script: Script = {}): Promise<FakeSmtp> {
  const heard: string[] = [];
  const data: string[] = [];
  const server = createServer((socket: Socket) => {
    sockets.push(socket);
    if (script.hangUp === true) {
      socket.destroy();
      return;
    }
    let buffer = "";
    let inData = false;
    const answer = (verb: string, fallback: string): void => {
      socket.write(`${script.answers?.[verb] ?? fallback}\r\n`);
    };
    socket.write("220 fake.example ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) {
            return;
          }
          data.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 5);
          inData = false;
          answer("BODY", "250 queued as 1");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end === -1) {
          return;
        }
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        heard.push(line);
        const verb = line.split(" ")[0]?.split(":")[0] ?? "";
        if (verb === "EHLO") {
          socket.write(
            `${(script.ehlo ?? ["250-fake.example", "250 AUTH PLAIN"]).join("\r\n")}\r\n`,
          );
        } else if (verb === "STARTTLS") {
          answer(verb, "220 go ahead");
          if (script.endAfterStarttls === true) {
            socket.end();
          }
        } else if (verb === "AUTH") {
          answer(verb, "235 ok");
        } else if (verb === "DATA") {
          inData = true;
          answer(verb, "354 send it");
        } else if (verb === "QUIT") {
          answer(verb, "221 bye");
          socket.end();
        } else {
          answer(verb, "250 ok");
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    heard,
    data,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
  }
});

const message = { to: "Me <me@example.com>", subject: "Your code", text: "XSU1-SI2A\n.hidden" };

describe("smtpMailer", () => {
  it("sends a message over a plain connection with AUTH PLAIN", async () => {
    const server = await fakeSmtp();
    const mailer = smtpMailer({
      host: "127.0.0.1",
      port: server.port,
      secure: false,
      user: "u",
      password: "p",
      from: "briefkasten <post@example.com>",
    });
    expect(mailer.name).toBe("smtp");
    const { id } = await mailer.send(message);
    expect(id).toMatch(/@example\.com$/);
    expect(server.heard).toEqual([
      "EHLO briefkasten",
      `AUTH PLAIN ${Buffer.from("\0u\0p").toString("base64")}`,
      "MAIL FROM:<post@example.com>",
      "RCPT TO:<me@example.com>",
      "DATA",
      "QUIT",
    ]);
    const sent = server.data[0] ?? "";
    expect(sent).toContain("From: briefkasten <post@example.com>\r\n");
    expect(sent).toContain("Subject: Your code\r\n");
    expect(sent).toContain(`Message-ID: <${id}>`);
    expect(sent).toContain("\r\n\r\nXSU1-SI2A\r\n..hidden");
  });

  it("upgrades with STARTTLS when offered, and authenticates without a password", async () => {
    const server = await fakeSmtp({ ehlo: ["250-fake.example", "250 STARTTLS"] });
    const upgraded: string[] = [];
    const mailer = smtpMailer({
      host: "127.0.0.1",
      port: server.port,
      secure: false,
      user: "u",
      from: "postmaster",
      name: "gateway.example",
      upgrade: (socket, host) => {
        upgraded.push(host);
        return Promise.resolve(socket);
      },
    });
    const { id } = await mailer.send({ ...message, from: "other@example.org" });
    expect(id).toMatch(/@example\.org$/);
    expect(upgraded).toEqual(["127.0.0.1"]);
    expect(server.heard.slice(0, 4)).toEqual([
      "EHLO gateway.example",
      "STARTTLS",
      "EHLO gateway.example",
      `AUTH PLAIN ${Buffer.from("\0u\0").toString("base64")}`,
    ]);
  });

  it("names the message after the client when the sender has no domain", async () => {
    const server = await fakeSmtp();
    const mailer = smtpMailer({
      host: "127.0.0.1",
      port: server.port,
      secure: true,
      from: "postmaster",
      connect: (endpoint) => connectSmtp({ ...endpoint, secure: false }),
    });
    expect((await mailer.send(message)).id).toMatch(/@briefkasten$/);
    expect(server.heard).not.toContain("STARTTLS");
  });

  it("fails with the server's words when it refuses", async () => {
    const server = await fakeSmtp({ answers: { AUTH: "535 5.7.8 bad credentials" } });
    const mailer = smtpMailer({
      host: "127.0.0.1",
      port: server.port,
      secure: false,
      user: "u",
      password: "wrong",
      from: "post@example.com",
    });
    await expect(mailer.send(message)).rejects.toThrow(
      "smtp: AUTH refused: 535 5.7.8 bad credentials",
    );
  });

  it("fails when the server hangs up", async () => {
    const server = await fakeSmtp({ hangUp: true });
    const mailer = smtpMailer({ host: "127.0.0.1", port: server.port, secure: false, from: "a@b" });
    await expect(mailer.send(message)).rejects.toThrow(/closed the connection|ECONNRESET/);
  });

  it("fails when TLS cannot be set up", async () => {
    const server = await fakeSmtp({ hangUp: true });
    const implicit = smtpMailer({
      host: "127.0.0.1",
      port: server.port,
      secure: true,
      from: "a@b",
    });
    await expect(implicit.send(message)).rejects.toThrow();
    const starttls = await fakeSmtp({ ehlo: ["250 STARTTLS"], endAfterStarttls: true });
    const upgrading = smtpMailer({
      host: "127.0.0.1",
      port: starttls.port,
      secure: false,
      from: "a@b",
    });
    await expect(upgrading.send(message)).rejects.toThrow();
  });

  it("fails when nothing listens", async () => {
    const server = await fakeSmtp();
    await server.close();
    servers.length = 0;
    await expect(
      connectSmtp({ host: "127.0.0.1", port: server.port, secure: false }),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(typeof upgradeSmtp).toBe("function");
  });
});

describe("addressOf and renderMessage", () => {
  it("takes the address out of a mailbox", () => {
    expect(addressOf("Name <a@b.c>")).toBe("a@b.c");
    expect(addressOf(" a@b.c ")).toBe("a@b.c");
  });

  it("encodes a header that is not ASCII", () => {
    const text = renderMessage({
      from: "Brief Kästen <a@b.c>",
      to: "x@y.z",
      subject: "Grüße",
      text: "line\r\nnext",
      id: "1@b.c",
      date: new Date(0),
    });
    expect(text).toContain(
      `From: =?UTF-8?B?${Buffer.from("Brief Kästen <a@b.c>").toString("base64")}?=`,
    );
    expect(text).toContain("Date: Thu, 01 Jan 1970 00:00:00 GMT");
    expect(text.endsWith("\r\n\r\nline\r\nnext")).toBe(true);
  });
});

describe("Replies", () => {
  it("keeps a reply that arrives while nobody waits for the next one who asks", async () => {
    const socket = new Duplex({
      read: () => undefined,
      write: (_chunk, _encoding, done) => done(),
    });
    const replies = new Replies(socket);
    socket.emit("data", Buffer.from("250 early\r\n"));
    expect(await replies.next()).toEqual({ code: 250, lines: ["250 early"] });
    replies.detach();
  });
});
