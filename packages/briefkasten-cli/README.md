# @briefkasten/cli

[![npm](https://img.shields.io/npm/v/@briefkasten/cli?style=flat-square&labelColor=000000&color=ffcc00)](https://www.npmjs.com/package/@briefkasten/cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The `briefkasten` command: receive webhooks on a machine with no public URL, and manage a
briefkasten gateway.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs/cli) ·
[Agent skill](https://briefkasten.fabrik.computer/agent-skill)

Sign in to briefkasten cloud or your own gateway, set up projects, sources and tokens, follow
events, run a command for each one, send test webhooks, run a gateway yourself, and serve the MCP
tools to an agent. Every command takes `--json`.

```bash
npm install -g @briefkasten/cli
```

It needs Node 22.13 or newer, and brings every adapter.

## Receive webhooks

```bash
briefkasten login you@example.com                     # briefkasten cloud; a code comes by email
briefkasten project add acme-shop
briefkasten source add github --project acme-shop     # prints the hook URL and its secret, once
briefkasten source test github --project acme-shop --event pull_request.opened
briefkasten listen --project acme-shop --filter 'github:pull_request.*'
```

`listen` prints the events on standard output, one JSON object per line, and its status lines
(`ready`, `gap`, `error`, `timeout`) on standard error. `--exec <command>` runs a command for each
event instead, with the event on standard input and in `BRIEFKASTEN_*` variables.

A subscriber with delivery receipts (a policy set with `token create --params` or
`token update`) needs `--ack`: each event is then `done` when `--exec` exits 0, else `failed` with
the exit code and the tail of its stderr, and the gateway retries it by the subscriber's backoff.
`--instance <id>` (default `BRIEFKASTEN_INSTANCE`) names this instance, which keeps its sticky keys
across restarts, and `--prefetch <n>` holds fewer events at once. `briefkasten subscriber status
<name>` shows a subscriber's instances, what each holds and its failure rate;
`briefkasten dead-letters list|replay|drop` deals with the events whose attempts are used up.

### Forward events to a local server

`--forward-to` proxies the events to your own HTTP server instead of printing them:

```bash
briefkasten listen --project acme-shop --forward-to http://localhost:3000/webhooks/briefkasten
```

Each request is the delivery a push endpoint gets, signed per Standard Webhooks with a `whsec_`
secret (`--sign`, `BRIEFKASTEN_FORWARD_SECRET`, or one the listener makes and prints once), so your
server verifies it with the same `verifyWebhook` helper. `--as raw` posts the event itself,
unsigned. `briefkasten.forward.json` beside you (or `--forwards-file <path>`; `--no-forwards`
leaves it out) holds several targets with their own `match` globs, names, secrets, headers and
timeouts, and is read again when it changes; `--forward-to` is one more, named `default`. Targets
are on the loopback unless `--allow-private` (a public one is always allowed).

Receipts are on when forwarding: a 2xx from every target is the event's `done`, anything else is
`failed` and the gateway redelivers it. `--no-ack` retries in the listener instead (after 5 s,
5 min and 30 min) and then drops the event, at most once. `--cursor <file>` keeps the last event's
id, so a restart resumes after it. The skill's "Forward to a local server" has the details.

## From a script or an agent

Sign in in two steps, without a terminal, and wait for one event:

```bash
briefkasten login you@example.com --no-wait --json   # mails a code; the sign-in waits for it
briefkasten login --code XSU1-SI2A --json            # finishes it (add --accept-terms for a new account)
briefkasten listen --since 10m --once --timeout 30m \
  --filter '*:github:*:acme/shop:pull:42:pull_request.closed'   # replays, then waits; exit 124 on timeout
```

In CI, set `BRIEFKASTEN_TOKEN` to a token instead of signing in.

The agent skill (`SKILL.md`, shipped in this package) teaches a coding agent all of this:

```bash
briefkasten skill                     # prints it
briefkasten skill --install           # saves it as ~/.claude/skills/briefkasten/SKILL.md
npx @briefkasten/cli skill --install  # the same, without installing the CLI
```

`--install` asks before it replaces a different file (`--force` replaces it without asking),
`--dir <path>` picks another skills folder, and `--path` prints where it goes. Code can read the
file as `@briefkasten/cli/SKILL.md`.

`briefkasten mcp` serves the management API as MCP tools over stdio:

```json
{ "mcpServers": { "briefkasten": { "command": "briefkasten", "args": ["mcp"] } } }
```

## Run your own gateway

```bash
briefkasten init --mode personal --public-url https://hooks.example.com
briefkasten source add github --project default --target local
briefkasten server --port 8080
```

`init` writes `briefkasten.config.json`, and `--target local` changes it directly. The main README
has the [config, Docker and systemd setups](https://github.com/mateffy/briefkasten#self-hosting).

## All commands

`briefkasten --help` lists every command; `briefkasten commands --json` lists them with their
flags, for machines.

| Command                                | What it does                                             |
| -------------------------------------- | -------------------------------------------------------- |
| `login`, `logout`, `whoami`, `use`     | Sign in, and choose the target (a URL, or `local`)       |
| `project`, `source`, `route`, `token`  | Manage projects, sources, routes and tokens              |
| `adapters`                             | The adapters, or one adapter's setup steps               |
| `events`, `event`                      | Event history (`--follow`), one event, a redelivery      |
| `listen`                               | Stream events, or run a command for each (`--ack`)       |
| `subscriber`, `dead-letters`           | A subscriber's delivery now, and its dead letters        |
| `send`                                 | Post a real, signed delivery to a hook URL               |
| `init`, `server`, `run`                | Write a config, run its gateway, run a TypeScript config |
| `mcp`, `openapi`, `skill`              | The MCP server, the OpenAPI document, the agent skill    |
| `usage`, `billing`, `tenant`, `action` | Usage, the plan, tenants (admin), adapter actions        |

## License

MIT
