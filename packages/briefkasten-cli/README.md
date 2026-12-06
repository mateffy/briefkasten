# @briefkasten/cli

The `briefkasten` command: sign in to briefkasten cloud or your own gateway, set up projects,
sources and tokens, follow events, run a command for each one, send test webhooks, run a gateway
yourself, and serve the MCP tools to an agent. Every command takes `--json`.

```bash
npm install -g @briefkasten/cli
```

It needs Node 22.13 or newer. It brings every adapter.

```bash
briefkasten login you@example.com
briefkasten source add github --project acme-shop      # prints the hook URL and its secret
briefkasten listen --filter 'github:pull_request.*' --exec ./on-event.sh
```

Run your own gateway from one config file:

```bash
briefkasten init --mode personal --public-url https://hooks.example.com
briefkasten server --port 8080
```

From a script or an agent, without a terminal: sign in in two steps, and wait for one event.

```bash
briefkasten login you@example.com --no-wait --json   # mails a code; the sign-in waits for it
briefkasten login --code XSU1-SI2A --json            # finishes it (add --accept-terms for a new account)
briefkasten listen --since 10m --once --timeout 30m \
  --filter 'github:pull_request.closed'               # replays, then waits; exit 124 on timeout
```

`listen` prints the events on standard output and its status lines (`ready`, `gap`, `error`,
`timeout`) on standard error.

The agent skill (`SKILL.md`, shipped in this package) teaches a coding agent all of this:

```bash
briefkasten skill                     # prints it
briefkasten skill --install           # saves it as ~/.claude/skills/briefkasten/SKILL.md
npx @briefkasten/cli skill --install  # the same, without installing the CLI
```

`--install` asks before it replaces a different file (`--force` replaces it without asking),
`--dir <path>` picks another skills folder, and `--path` prints where it goes. Code can read the
file as `@briefkasten/cli/SKILL.md`.

`briefkasten --help` lists every command; `briefkasten commands --json` lists them with their
flags, for machines.

Docs: <https://briefkasten.fabrik.computer/docs/cli>

MIT licensed.
