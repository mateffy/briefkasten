import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudflareMailer, consoleMailer, resendMailer } from "./mail";

const message = { to: "me@example.com", subject: "Your code", text: "XSU1-SI2A" };

describe("resendMailer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the message to Resend with the key", async () => {
    const calls: { input: string; init: RequestInit }[] = [];
    const mailer = resendMailer({
      apiKey: "re_key",
      from: "briefkasten <post@example.com>",
      fetch: (input, init) => {
        calls.push({ input, init });
        return Promise.resolve(Response.json({ id: "msg_1" }));
      },
    });
    expect(mailer.name).toBe("resend");
    expect(await mailer.send(message)).toEqual({ id: "msg_1" });
    expect(calls[0]?.input).toBe("https://api.resend.com/emails");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer re_key");
    expect(JSON.parse(typeof calls[0]?.init.body === "string" ? calls[0].init.body : "")).toEqual({
      from: "briefkasten <post@example.com>",
      to: ["me@example.com"],
      subject: "Your code",
      text: "XSU1-SI2A",
    });
  });

  it("sends from the message's sender when it names one, and reads a missing id", async () => {
    let body = "";
    const mailer = resendMailer({
      apiKey: "k",
      from: "a@example.com",
      fetch: (_input, init) => {
        body = typeof init.body === "string" ? init.body : "";
        return Promise.resolve(new Response("not json"));
      },
    });
    expect(await mailer.send({ ...message, from: "b@example.com" })).toEqual({ id: "unknown" });
    expect(JSON.parse(body).from).toBe("b@example.com");
  });

  it("fails with Resend's reason", async () => {
    const refusing = resendMailer({
      apiKey: "k",
      from: "a@example.com",
      fetch: () =>
        Promise.resolve(Response.json({ message: "domain not verified" }, { status: 403 })),
    });
    await expect(refusing.send(message)).rejects.toThrow(
      "resend answered 403: domain not verified",
    );
    const silent = resendMailer({
      apiKey: "k",
      from: "a@example.com",
      fetch: () => Promise.resolve(new Response("", { status: 500 })),
    });
    await expect(silent.send(message)).rejects.toThrow("resend answered 500: no reason given");
  });

  it("uses the global fetch by default", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ id: "g" })));
    expect(await resendMailer({ apiKey: "k", from: "a@example.com" }).send(message)).toEqual({
      id: "g",
    });
  });
});

describe("cloudflareMailer", () => {
  it("sends through the binding", async () => {
    const sent: unknown[] = [];
    const mailer = cloudflareMailer({
      from: "post@example.com",
      binding: {
        send: (each) => {
          sent.push(each);
          return Promise.resolve({ messageId: "cf_1" });
        },
      },
    });
    expect(mailer.name).toBe("cloudflare");
    expect(await mailer.send(message)).toEqual({ id: "cf_1" });
    expect(await mailer.send({ ...message, from: "other@example.com" })).toEqual({ id: "cf_1" });
    expect(sent).toEqual([
      { from: "post@example.com", ...message },
      { from: "other@example.com", ...message },
    ]);
  });
});

describe("consoleMailer", () => {
  it("prints each message", async () => {
    const lines: string[] = [];
    const mailer = consoleMailer({ log: (line) => lines.push(line) });
    expect(mailer.name).toBe("console");
    expect(await mailer.send(message)).toEqual({ id: "console-1" });
    expect(await mailer.send(message)).toEqual({ id: "console-2" });
    expect(lines[0]).toBe("mail to me@example.com: Your code\nXSU1-SI2A");
  });
});
