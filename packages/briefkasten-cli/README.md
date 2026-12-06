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

`briefkasten --help` lists every command.

Docs: <https://briefkasten.fabrik.computer/docs/cli>

MIT licensed.
