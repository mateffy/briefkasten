---
name: briefkasten
description: Receive, wait for and react to webhooks on this machine with briefkasten, with no public URL. Use when you need an event from outside - a GitHub pull request, review, comment, push or CI check, a Linear issue change, a Sentry or PostHog error, a Nightwatch issue, a deploy or cron job, or any service that sends webhooks - when you have to set up those webhooks, or when the user mentions briefkasten.
---

# briefkasten

briefkasten is a webhook inbox. Providers post webhooks to a public hook URL at briefkasten, which checks each signature and keeps the event for three days.
You receive the events on this machine over a connection you open (`briefkasten listen`), so you need no public URL, open port or tunnel.
You set it up with the `briefkasten` CLI; every command takes `--json`.

The hosted service is `https://briefkasten.fabrik.computer`, the CLI's default. Docs: `https://briefkasten.fabrik.computer/docs`.
Source: `https://github.com/mateffy/briefkasten` (open source: the gateway, the SDK, the adapters and the CLI).
This skill is also printed by `briefkasten skill`, the version that matches the installed CLI; `briefkasten skill --install` saves it as `~/.claude/skills/briefkasten/SKILL.md`.

Read **Safety** at the end before you create anything.

## 1. Set up with the user

### Check the CLI

```bash
briefkasten --version
```

If the command is missing, install it (Node 22.13 or newer):

```bash
npm install -g @briefkasten/cli
```

Or, without installing, run each command as `npx -y @briefkasten/cli <command>` instead of `briefkasten <command>`.

The recipes below use `jq` to read JSON. If it is missing, install it or read the JSON another way.

### Check the sign-in

```bash
briefkasten whoami --json
```

Signed in: the answer has `account.email` and `tenant.id`, and you can go on to section 2.
Not signed in: it prints an `error`. Sign in with the user.

### Sign in or sign up

There is no password. The first sign-in with an address creates the account. Ask the user which email address to use, and tell them what they will have to do.

**Email code, in two steps.** This works from any shell, with no terminal and nothing in the background:

```bash
briefkasten login you@example.com --no-wait --json
```

It mails a code to the address and prints `{"status":"code_sent", "expires_at": …, "next": "briefkasten login --code <code>"}`. The sign-in waits on this machine for the code (in `~/.config/briefkasten/login.json`, mode 600). Ask the user for the code from the mail, then finish:

```bash
briefkasten login --code XSU1-SI2A --json
```

The answer has `"status":"signed_in"`. The code expires after 10 minutes and allows five wrong tries; a wrong one says how many are left, and the sign-in keeps waiting, so ask the user again. Running `login you@example.com --no-wait` again mails a new code and voids the earlier one.

- **The terms.** A new account must accept the terms of use and the privacy policy. Without `--accept-terms`, finishing fails with the error code `terms_not_accepted`, and `error.details` has `terms_url` and `privacy_url`. The code still waits.
  Show the user the two links and ask. Only after the user has said, in this conversation, that they accept these terms, finish with `briefkasten login --code XSU1-SI2A --accept-terms --json`. Never accept them for the user on your own.
- **2FA.** If the account has a second factor, finishing answers `"status":"mfa_required"`. Ask the user for the code from their authenticator, and finish with `briefkasten login --mfa 123456 --json`. Ask them each time and never store it.

**Device sign-in.** The other way: the user approves this machine in their browser. Run it in the background and read what it prints:

```bash
briefkasten login --device > "${TMPDIR:-/tmp}/briefkasten-login.txt" 2>&1 &
```

As soon as the file has `Open <url> and enter the code <code>`, give the user both. They open the link, sign in or sign up there (the browser shows the terms and asks for the second factor), and approve the code. The command then stores the session and exits. The code expires after 10 minutes.

At a terminal, a person can also run `briefkasten login you@example.com`, which waits at a `Code:` prompt in the same run.

**What only the user does:** read the code from their mail, decide on the terms, give the second factor, approve the device in the browser, and paste secrets into a provider's settings when you can't do that for them.

**Other targets.** For a self-hosted gateway: `briefkasten login you@example.com https://hooks.example.com`, then `briefkasten use https://hooks.example.com`. In CI, set `BRIEFKASTEN_TOKEN` to a token instead of signing in.

The session lives in `~/.config/briefkasten/credentials.json` (mode 600). The CLI renews it by itself. Never read it, copy it or print it.

## 2. Configure the webhooks you need

A **project** groups the sources of one app; every account has the project `default`.
A **source** is one webhook sender. It has an adapter (the provider), a **hook URL** to give the provider, and a **secret** to sign with.
Each verified delivery becomes an **event** with an address, `<project>:<adapter>:<source>:<target>:<event>`, for example `acme-shop:github:shop:acme/shop:pull:42:pull_request.closed`. Filters and routes match that address.

### Create a project and a source

```bash
briefkasten project ls
briefkasten project add acme-shop
briefkasten source add github --project acme-shop --name shop --json
```

`source add --json` answers the `hookUrl` and the `secret`. The secret appears in this answer only: read it into a variable in the same command that uses it, and never print it.
`briefkasten source ls --project acme-shop --json` shows the hook URLs again, but never the secrets. `briefkasten source rotate shop --project acme-shop` makes a new secret, which the provider then needs too; the old one keeps verifying for a day (`--grace 1h`, or `--grace 0` to drop it now), so deliveries signed with it are not lost while you switch. `briefkasten adapters` lists every adapter (Stripe, Slack, GitLab, Shopify, … and `generic`); `briefkasten adapters stripe` shows one's setup steps and which secret to paste where.
`--name` names the source (by default, the adapter's name), so one project can have several sources of one adapter. Names are lower-case letters, digits and dashes.

| Provider      | Adapter      | Who makes the secret       | Where the webhook is set up                                                                             |
| ------------- | ------------ | -------------------------- | ------------------------------------------------------------------------------------------------------- |
| GitHub        | `github`     | briefkasten                | you, with `gh api` (below); or repository **Settings → Webhooks → Add webhook**                         |
| Linear        | `linear`     | Linear                     | **Settings → API → Webhooks → New webhook**                                                             |
| Sentry        | `sentry`     | Sentry (the Client Secret) | **Settings → Developer Settings → Custom Integrations → Create New Integration → Internal Integration** |
| PostHog       | `posthog`    | briefkasten (`whsec_…`)    | **Error tracking → Configuration → Alerting**, add a notification, pick **HTTP Webhook**                |
| Nightwatch    | `nightwatch` | Nightwatch                 | the application's **Issues settings → Webhooks**                                                        |
| Anything else | `generic`    | briefkasten                | the sender posts with `Authorization: Bearer <secret>`                                                  |

### GitHub: create the repository webhook yourself

Do this only for a repository the user named. You need the `gh` CLI, signed in as someone who administers the repository.
The command makes the source, then the webhook, with the secret passed from one to the other and never printed:

```bash
REPO=acme/shop; PROJECT=acme-shop; SOURCE=shop
created=$(briefkasten source add github --project "$PROJECT" --name "$SOURCE" --json) || { echo "$created"; exit 1; }
HOOK_URL=$(printf '%s' "$created" | jq -r .hookUrl)
SECRET=$(printf '%s' "$created" | jq -r .secret)
gh api --method POST "repos/$REPO/hooks" \
  -f name=web -F active=true \
  -f "config[url]=$HOOK_URL" -f "config[content_type]=json" \
  -f "config[secret]=$SECRET" -f "config[insecure_ssl]=0" \
  -f 'events[]=pull_request' -f 'events[]=pull_request_review' \
  -f 'events[]=pull_request_review_comment' -f 'events[]=issue_comment' \
  -f 'events[]=check_suite' -f 'events[]=check_run' \
  --jq '{id: .id, url: .config.url, events: .events}'
unset SECRET created
```

Write down the webhook `id` that it prints, and the repository: you need them to test and to clean up.
If `gh api` answers 404 or 403, the user lacks admin rights on the repository, or the token lacks the hook scope. The user can grant it with `gh auth refresh -h github.com -s admin:repo_hook`, which asks them to approve in the browser.
For an organisation-wide webhook, post the same fields to `orgs/<org>/hooks`. This needs an organisation owner and the `admin:org_hook` scope.

GitHub sends a `ping` at once; it shows up as an event with the target `acme/shop:ping`.

**Choose GitHub events.** Subscribe to only what you need. Each event is GitHub's `X-GitHub-Event` plus the payload's `action`:

| You want                             | Subscribe to                                                                       | Events you get                                                                       | Target                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| pull requests opened, closed, merged | `pull_request`                                                                     | `pull_request.opened`, `pull_request.closed` (merged: `body.pull_request.merged`), … | `owner/repo:pull:<n>`                                                                                                           |
| reviews and review comments          | `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread` | `pull_request_review.submitted`, `pull_request_review_comment.created`, …            | `owner/repo:pull:<n>`                                                                                                           |
| comments on pull requests and issues | `issue_comment`                                                                    | `issue_comment.created`, …                                                           | `owner/repo:pull:<n>` or `owner/repo:issue:<n>`                                                                                 |
| CI results                           | `check_suite`, `check_run`, `workflow_run`, `status`                               | `check_suite.completed`, `check_run.completed`, `workflow_run.completed`, `status`   | `owner/repo:pull:<n>` for a check on one pull request, else `owner/repo:commit:<sha>`; `owner/repo:run:<id>` for a workflow run |
| pushes                               | `push`                                                                             | `push`                                                                               | `owner/repo:<ref>`                                                                                                              |
| issues                               | `issues`                                                                           | `issues.opened`, `issues.closed`, …                                                  | `owner/repo:issue:<n>`                                                                                                          |
| sub-issues                           | `sub_issues`                                                                       | `sub_issues.sub_issue_added`, …                                                      | `owner/repo:issue:<parent>`                                                                                                     |
| releases                             | `release`                                                                          | `release.published`, …                                                               | `owner/repo:release:<tag>`                                                                                                      |
| labels                               | `label`                                                                            | `label.created`, `label.edited`, `label.deleted`                                     | `owner/repo:label:<name>`                                                                                                       |
| branches and tags made or removed    | `create`, `delete`                                                                 | `create`, `delete`                                                                   | `owner/repo:refs/heads/<branch>` or `owner/repo:refs/tags/<tag>`                                                                |

GitHub events not in this table are acknowledged but make no event.

### Linear, Sentry, Nightwatch: the provider makes the secret

1. Create the source with a placeholder secret, to get its hook URL:

   ```bash
   briefkasten source add linear --project acme-shop --secret "$(openssl rand -hex 24)" --json | jq -r .hookUrl
   ```

2. Tell the user where to add the webhook, and give them the hook URL:
   - **Linear**: Settings → API → Webhooks → New webhook. URL: the hook URL. Data types: Issues, Comments and Issue attachments, and, for an agent, Agent session events.
   - **Sentry**: Settings → Developer Settings → Custom Integrations → Create New Integration → Internal Integration. Webhook URL: the hook URL. Turn on **Alert Rule Action**, and under **Webhooks** tick `issue` and `error`.
   - **Nightwatch**: the application's Issues settings → Webhooks → add. URL: the hook URL. Nightwatch allows one webhook per application.
3. The provider then shows its signing secret: Linear's signing secret, Sentry's **Client Secret**, or Nightwatch's under Issues settings → Webhooks → Edit. The user sets it on the source in their own terminal, so it never passes through this conversation:

   ```bash
   briefkasten source set linear --project acme-shop --secret '<the signing secret>'
   ```

   If the user pastes it to you instead, run that command and never repeat the secret.

The events you get:

- **Linear**: `issue` (`body.action` is `create`, `update` or `remove`, plus `identifier`, `title`, `team`), `comment`, `attachment` and `issue_relation` (a change on an issue, with `body.action` and the issue's `identifier`), and `agent_session`. The target is the issue's identifier, e.g. `DEV-42`.
- **Sentry**: `issue.created`, `issue.resolved`, `issue.assigned`, `issue.archived`, `issue.unresolved` and `error.created` (target `issue:<id>`), `event_alert.triggered`, and `metric_alert.critical`, `.warning` and `.resolved` (target `alert_rule:<id>`).
- **Nightwatch**: `error`, with `body.action` `opened`, `reopened`, `ignored` or `resolved`. The target is `<application id>.<ref>`.

### PostHog: briefkasten makes the secret

The user has to paste the `whsec_…` secret into PostHog. Let them create the source in their own terminal, where it prints the secret:

```bash
briefkasten source add posthog --project acme-shop
```

Then, in PostHog: **Error tracking → Configuration → Alerting**, add a notification ("Issue created", "Issue reopened", …), pick **HTTP Webhook**. Webhook URL: the hook URL. Method: `POST`. Signing secret: the `whsec_…` value. Use this JSON body:

```json
{
  "event": "{event.event}",
  "issue": "{event.distinct_id}",
  "project": "{project.id}",
  "title": "{event.properties.name}",
  "status": "{event.properties.status}",
  "fingerprint": "{event.properties.fingerprint}"
}
```

Each alert becomes an `error` event, with `body.action` `created`, `reopened`, `resolved`, …, and the target `<project id>.<issue id>`.

### Generic: CI, cron jobs, deploys, your own services

```bash
briefkasten source add generic --project acme-shop --name deploys --json
```

The sender posts JSON with the secret. `x-briefkasten-event` names the event (default `hook`), and `x-briefkasten-target` names the target:

```bash
curl -X POST "$HOOK_URL" \
  -H "Authorization: Bearer $SECRET" \
  -H "x-briefkasten-event: deploy.finished" \
  -H "x-briefkasten-target: acme-shop" \
  -H "content-type: application/json" \
  -d '{"version":"v1.4.0","status":"succeeded"}'
```

The user stores the secret where the sender reads it, for example as a CI secret.

### Test the setup

```bash
briefkasten source samples github                                          # the samples an adapter has
briefkasten source test shop --project acme-shop --event pull_request.closed   # a sample through the source
briefkasten events --project acme-shop --limit 10                          # what arrived
briefkasten event show <event id> --json                                   # headers, body, verification, deliveries
```

`source test` runs a sample delivery through the source on briefkasten's side, needs no secret, and marks the event `test: true`. Samples use the repository `acme/shop` and pull request 42.

`briefkasten send` posts a real, signed delivery from here to the hook URL, the way the provider would, built from the adapter's typed samples. It needs the secret, so use it only in the command where you created the source:

```bash
briefkasten send shop --project acme-shop --secret "$SECRET" --event pull_request.closed --set pull_request.merged=true
```

GitHub's own tests use the webhook id that `gh api` printed:

```bash
gh api --method POST "repos/$REPO/hooks/$HOOK_ID/pings"                                     # send a ping again
gh api "repos/$REPO/hooks/$HOOK_ID/deliveries" --jq '.[0:5][] | {id, event, status_code}'  # recent deliveries
gh api --method POST "repos/$REPO/hooks/$HOOK_ID/deliveries/<delivery id>/attempts"         # redeliver one
```

For Linear, Sentry, PostHog and Nightwatch, ask the user to cause a real change, such as updating a test issue, or use `source test`.

## 3. Listen

`briefkasten listen` streams the events of every project you can see, one JSON object per line on standard output, until it is stopped:

```json
{"id":"evt_…","tenant":"t_…","project":"acme-shop","adapter":"github","source":"shop","target":"acme/shop:pull:42","event":"pull_request.closed","at":"2026-12-04T12:00:00.000Z","body":{…}}
```

`body` is the provider's payload. `test` is `true` on samples. With your sign-in or a default subscriber, an event can arrive twice (after a reconnect): the `id` never changes, so skip one you have already seen. How a subscriber with a delivery policy gets events is in [Delivery modes and receipts](#delivery-modes-and-receipts).

Standard error has one JSON status line for each thing that happens: `{"type":"ready"}` once it is connected (from then on, nothing that arrives for it is missed), `{"type":"gap"}` when events were lost, `{"type":"error"}` when a connection failed (it tries again by itself), `{"type":"timeout"}` when `--timeout` ran out, and `{"type":"exec"}` after each `--exec` command. Standard output only has events.

### Filters

`--filter` takes patterns, separated by commas; an event that matches any of them passes. A pattern is `source:event`, or the whole address, `<project>:<adapter>:<source>:<target>:<event>`:

- `*` matches within one `:`-separated part, never across a `:`.
- `**` matches anything, including `:`.
- Everything else is literal.
- A pattern with exactly two parts is `source:event` (`shop:pull_request.*`), with any project, adapter and target.

Targets can contain `:` (`acme/shop:pull:42`), so a pattern that names the event after an unknown target needs `**`.

| Filter                                           | Matches                                         |
| ------------------------------------------------ | ----------------------------------------------- |
| `shop:pull_request.closed`                       | closed pull requests from the source `shop`     |
| `*:github:**`                                    | every GitHub event                              |
| `*:github:**:pull_request.closed`                | every closed pull request                       |
| `*:github:*:acme/shop:pull:42:**`                | everything about pull request 42 of `acme/shop` |
| `*:github:*:acme/shop:pull:42:check_*.completed` | its finished checks                             |
| `acme-shop:linear:*:DEV-42:issue`                | changes to Linear issue DEV-42                  |
| `*:sentry:**:issue.created`                      | new Sentry issues                               |
| `deploys:**`                                     | everything from the source `deploys`            |

The gateway filters, so only matching events travel.

The other flags:

- `--project acme-shop`: only that project's events.
- `--since <time>`: start in the past, then go on live with no gap and no duplicate. It takes a duration back from now (`10m`, `2h`, `1d`), a time (`2026-12-04T12:00:00Z`), or an event id. The history keeps three days. A subscriber in mode `one` ignores it: the gateway keeps its group's place.
- `--once`: exit 0 after the first matching event. `--count 3`: after three.
- `--timeout 30m`: exit 124 when it is still waiting after that long.
- `--format text`: one line per event, for people. The default is JSON, which is what you want.
- `--exec '<shell command>'`: run a command for each event instead of printing it, one event at a time (with `--ack`, the exit code answers the event's receipt). The command gets the event as JSON on standard input and in `BRIEFKASTEN_EVENT`, and in parts in `BRIEFKASTEN_EVENT_ID`, `BRIEFKASTEN_TYPE` (the event name), `BRIEFKASTEN_PROJECT`, `BRIEFKASTEN_ADAPTER`, `BRIEFKASTEN_SOURCE`, `BRIEFKASTEN_TARGET`, `BRIEFKASTEN_TENANT` and `BRIEFKASTEN_AT`.

- `--forward-to <url>`: POST each event to this URL instead of printing or running it (see [Forward to a local server](#forward-to-a-local-server)). `--forwards-file`, `--no-forwards`, `--as`, `--sign`, `--forward-timeout`, `--allow-private`, `--no-ack`, `--verbose` and `--quiet` are forward mode's own flags, below.
- `--cursor <file>`: keep the last handled event's id in this file, and resume after it when you start again (instead of `--since`).

`briefkasten commands --json` lists every command and flag of the CLI you have.

### Forward to a local server

`--forward-to` turns the listener into a proxy: each event is POSTed to your own server instead of printed. This is the way to receive webhooks in a dev server, or in a service on another machine of your network, without writing a consumer and without a public URL:

```bash
briefkasten listen --filter '*:github:**' --forward-to http://localhost:3000/webhooks/briefkasten
```

The request is the delivery a push endpoint gets, per [Standard Webhooks](https://www.standardwebhooks.com): `content-type: application/json`, a `webhook-id` (the event's id, the same on every retry), a `webhook-timestamp`, a `webhook-signature` (`v1`), the `x-briefkasten-source`, `-event`, `-project`, `-target` and `-forward` headers, and the body `{"type","timestamp","data"}` with the event as `data`. Nothing is printed on standard output; standard error has one `{"type":"forward"}` line per target and event, and a `{"type":"summary"}` line when the listener stops.

The signature is made with a `whsec_` secret: `--sign whsec_…`, or `BRIEFKASTEN_FORWARD_SECRET`, or one the listener makes and prints once (give that one to your server). Verify it with the same helper as a push endpoint, or any Standard Webhooks library:

```ts
import { verifyWebhook } from "briefkasten";

const body = await request.text();
const verified = await verifyWebhook(request.headers, body, {
  secrets: [process.env.BRIEFKASTEN_FORWARD_SECRET ?? ""],
});
if (!verified.ok) return new Response("bad signature", { status: 401 });
const event = JSON.parse(body).data; // the same event `briefkasten listen` prints
```

A server that does not verify can take the event itself, exactly the line `listen` prints, unsigned, with `--as raw`. Neither is the provider's original request: the gateway verified that one, and the stream does not carry it, so a server that must check GitHub's own signature needs `briefkasten send` (see the dev loop below) or a push endpoint.

Several targets come from `briefkasten.forward.json` in the directory you start it in (or `--forwards-file <path>`; `--no-forwards` leaves it out). `--forward-to` is one more target, named `default`. Each forward takes the events its `match` globs (the gateway's route globs over `source`, `event` and `target`) select; without `match`, all of them:

```json
{
  "forwards": [
    {
      "name": "shop",
      "to": "http://localhost:3000/hooks",
      "secret": "whsec_…",
      "match": { "source": "shop" }
    },
    {
      "name": "tenant-b",
      "to": "http://127.0.0.1:9000/hooks",
      "as": "raw",
      "match": { "event": "issue.*" },
      "timeoutSeconds": 5,
      "headers": { "x-tenant": "b" }
    }
  ]
}
```

- `secret` is one `whsec_` secret or a list, newest first (a rotation without a gap). A raw forward has none. Keep the file `chmod 600`; the listener warns when others can read secrets in it.
- The listener reads the file again when it changes. A broken edit prints an `error` line and keeps the forwards it had.
- A target is on the loopback by default (`localhost`, `127.0.0.1`, `[::1]`). `--allow-private` also allows a private, tailnet or link-local one; a public one is always allowed. A name is looked up when the file is read, and refused when it resolves into a private network without `--allow-private`.
- `--forward-timeout 10s` (or `timeoutSeconds` per forward) bounds one request; the default is 30 s, at most 1 h. A redirect is never followed: it is a failure.
- `--verbose` adds a line per attempt, with the URL (without its query) and the request's header names; `--quiet` leaves only `ready`, `gap`, `error`, `dead` and the summary.

Retries belong to the gateway: forwarding turns delivery receipts on (`--ack` is implied), so a 2xx from every target that takes an event is its `done`, and anything else is `failed` and redelivered on the subscriber's backoff, then a dead letter (`briefkasten dead-letters list`). A target that got the event while another failed gets it again: dedupe on `webhook-id`. A target that answers `410 Gone` is off until the listener restarts. Events go out one at a time, in order. `--no-ack` sends no receipts: the listener then retries a failed forward after 5 s, 5 min and 30 min itself, and after that drops the event with a `dead` line (at most once). Add `--cursor ~/.cache/briefkasten/forward.cursor` so a restart resumes where it stopped.

### Wait for one event, then exit

Note the time before you cause the event, act, then wait for it from that time on. `--since` replays what already came, so nothing slips between the action and the listener:

```bash
T=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh pr merge 42 --repo acme/shop --squash
briefkasten listen --since "$T" --once --timeout 30m \
  --filter '*:github:*:acme/shop:pull:42:pull_request.closed' > "${TMPDIR:-/tmp}/pr-42-closed.json"
jq '.body.pull_request.merged' "${TMPDIR:-/tmp}/pr-42-closed.json"
```

Exit 0: the event is in the file. Exit 124: nothing came within 30 minutes.

To find out whether something already happened, without waiting, use the history:

```bash
briefkasten events --project acme-shop --source shop --event pull_request.closed --limit 20 --json \
  | jq '.events[] | select(.target == "acme/shop:pull:42")'
```

### Listen in the background, and stop

If your environment has a way to run long commands in the background, use it. Otherwise:

```bash
mkdir -p ~/.cache/briefkasten
nohup briefkasten listen --filter '*:github:**' >> ~/.cache/briefkasten/events.jsonl 2>> ~/.cache/briefkasten/listen.log &
echo $! > ~/.cache/briefkasten/listen.pid
```

It is connected once `listen.log` has `{"type":"ready"}`. Read the new events with `tail -n 20 ~/.cache/briefkasten/events.jsonl`. Stop the listener:

```bash
kill "$(cat ~/.cache/briefkasten/listen.pid)"
```

It stops cleanly on SIGTERM or SIGINT. A listener reconnects by itself after a dropped connection and resumes after the last event it saw (a subscriber in mode `one`: where its group left off).

## 4. Routes and subscribers

| Who receives                                           | Use                                                   |
| ------------------------------------------------------ | ----------------------------------------------------- |
| you, on this machine, while you work                   | your sign-in: `briefkasten listen` needs nothing else |
| a server, a CI job or another agent that only receives | a **subscriber token**                                |
| a script or CI job that changes projects and sources   | a **management token**, with only the scopes it needs |

A subscriber token can be limited to one project and to filters. A management token has scopes: `read` (the config and the events), `write` (change them) and `billing`; the default is `read`. Each token is shown once:

```bash
briefkasten token create --name deploy-bot --project acme-shop --filter 'shop:pull_request.closed' --json
briefkasten token create --kind management --name ci --scope read --scope write --json
briefkasten token ls
briefkasten token rm <token id>          # the id from token ls, e.g. sub_… or tok_…
```

Create a management token only when the user asks for one, with the fewest scopes that do the job.

A subscriber connects to the gateway, whose URL is `instance.hooksUrl` in `briefkasten whoami --json`. On the server, with the token in `BRIEFKASTEN_TOKEN`:

```bash
briefkasten listen --server "$GATEWAY" --project acme-shop
```

**Routes** decide which subscribers of a project get which events. Without routes, every subscriber gets every event its token allows. Once a project has routes, an event goes only to the subscribers a matching route names, and an event no route matches goes to none.
Use routes when several subscribers share a project and each should get only part of it; for one subscriber, the token's filters are enough.
`route set` replaces all of a project's routes, so read them first and write back the whole list:

```bash
briefkasten route ls --project acme-shop --json
briefkasten route set --project acme-shop \
  --params '{"routes":[{"match":{"source":"shop","event":"pull_request.*"},"to":["deploy-bot"]}]}'
```

A route's `match` takes globs for `source`, `event` and `target`; `to` names subscribers, by their token names.

### Delivery modes and receipts

A subscriber token has a delivery policy. The default, mode `all`, sends every event to every connection of the subscriber: at least once per connection, resumed with `--since`. Mode `one` makes the subscriber's instances competing consumers: each event goes to one of them (`round-robin`, `least-busy`, `random`, or `sticky` by a key such as `{target}`, which keeps one key on one instance and in order). Without receipts, mode `one` is at most once. With receipts, each event is a delivery with a lease: the client answers `done` or `failed`, a failure, a timeout or an instance gone for more than 10 seconds costs an attempt, and the event is retried with the backoff until it is a dead letter. That is at least once.

```bash
briefkasten token create --name workers --params '{"delivery":{"mode":"one","strategy":{"kind":"sticky","key":"{target}"},"prefetch":10,"receipts":{"timeoutSeconds":60,"attempts":5,"backoff":{"kind":"exponential","initialSeconds":10,"maxSeconds":900},"errors":true}}}' --json
briefkasten token update <token id> --params '{"delivery":{"mode":"all","receipts":null}}'
briefkasten listen --ack --instance web-1 --exec ./handle.sh   # exit 0: done; else failed, with the exit code and stderr's tail
briefkasten run --ack --instance web-1                          # a briefkasten.config.ts's handlers, with receipts
briefkasten subscriber status workers --json                    # instances, in flight, backlog, retries, failure rate
briefkasten dead-letters list --subscriber workers
briefkasten dead-letters replay evt_1,evt_2 --subscriber workers   # or --all; drop works the same
```

A subscriber with receipts refuses a client without `--ack` (`receipts_required`). `--instance` (default `BRIEFKASTEN_INSTANCE`) keeps an instance's sticky keys and its leases across a restart; `--prefetch` holds fewer events at once. Change a policy only when the user asks for it.

### Push endpoints

A subscriber can have an **endpoint** instead of connecting out: the gateway POSTs each event to that URL, signed per Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`), as `{"type":"<source>.<event>","timestamp":"…","data":{…the event…}}`. The app verifies it with its signing secret (`verifyWebhook` from `briefkasten`, or any Standard Webhooks library). Use one when the receiver is a web app that takes webhooks, not a process that can stay connected.

```bash
briefkasten token create --name app --endpoint https://app.example.com/webhooks/briefkasten --json   # prints the token and the signing secret, once
briefkasten token update <token id> --rotate-secret --grace 1d     # a new signing secret, once; the old one keeps signing for the grace
briefkasten token update <token id> --endpoint https://app.example.com/v2/webhooks
briefkasten token update <token id> --remove-endpoint              # it connects out again
briefkasten subscriber verify app                                  # does the endpoint answer a Standard Webhooks challenge?
briefkasten subscriber status app --json                           # the endpoint, retries, dead letters
briefkasten subscriber enable app                                  # after it answered 410 Gone, which disables it
```

A 2xx answer is done. Other answers are retried on the Standard Webhooks schedule, from 5 seconds up to a day apart, ten attempts in all, and then the event is a dead letter. A `410 Gone` answer disables the endpoint: its events wait until `subscriber enable`. On the hosted service an endpoint must be `https` on the public internet.

## 5. From code

**Client**: an app connects out and receives events (`npm install briefkasten`):

```ts
import { connect } from "briefkasten";
import type { GithubEvents } from "@briefkasten/adapter-github";

const inbox = connect<{ shop: GithubEvents }>({
  url: process.env.BRIEFKASTEN_GATEWAY ?? "", // instance.hooksUrl from `briefkasten whoami --json`
  token: process.env.BRIEFKASTEN_TOKEN ?? "", // a subscriber token, bk_sub_…
  filters: ["shop:pull_request.*"],
});

inbox.on("shop:pull_request.closed", async (event) => {
  if (event.body.pull_request.merged) console.log(`merged: #${event.body.pull_request.number}`);
});
inbox.on("error", (error) => console.warn(error));
```

In `connect` and `on`, a pattern is `source:event`, or the full address. The client reconnects by itself and resumes after the last event. To resume after a restart too (mode `all`), keep the last id: pass `since` with it, and `onEvent: (event) => save(event.id)`; a subscriber in mode `one` needs neither, the gateway keeps its place. With receipts, pass `receipts: true` (and `instance: process.env.BRIEFKASTEN_INSTANCE`): a handler that returns answers `done`, one that throws `failed`, and `context.ack()` / `context.nack({ retryIn })` answer by hand. Delivery is then at least once, so wrap work that must not run twice in `idempotent(event.id, store, run)` (`memoryIdempotency()`, `redisIdempotency(redis)`, `sqlIdempotency(query)`). Stop with `await inbox.close()`.

**Embedded**: the app receives the webhooks itself at its own public URL, with no gateway:

```ts
import { briefkasten } from "briefkasten";
import { github } from "@briefkasten/adapter-github";

export const hooks = briefkasten({
  sources: { github: github({ secrets: [process.env.GITHUB_WEBHOOK_SECRET ?? ""] }) },
});
hooks.on("github:pull_request.opened", async (event) => console.log(event.body.pull_request.title));
// Hono: app.post("/webhooks/*", (c) => hooks.fetch(c.req.raw));   Express, before express.json(): app.use("/webhooks", hooks.node);
```

**Management from an agent**: `briefkasten mcp` serves the API as MCP tools over standard input and output, for managing only. Listening stays with `listen` or `connect`.

## 6. Recipes

### Wait for CI on my pull request

Note the time, look at the checks, and if they are still pending (`gh pr checks` exits 8), wait for the check suite to finish from that time on:

```bash
REPO=acme/shop; PR=42
SHA=$(gh pr view "$PR" --repo "$REPO" --json headRefOid --jq .headRefOid)
T=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh pr checks "$PR" --repo "$REPO" > /dev/null 2>&1
if [ $? = 8 ]; then
  briefkasten listen --since "$T" --once --timeout 1h \
    --filter "*:github:*:$REPO:pull:$PR:check_suite.completed,*:github:*:$REPO:commit:$SHA:check_suite.completed" > /dev/null
fi
gh pr checks "$PR" --repo "$REPO"        # exit 0: all passed, 1: something failed, 8: still pending
```

The repository webhook needs the `check_suite` event. Each CI app (GitHub Actions, and any other) finishes its own suite: if the last command still exits 8, run the `if` block again. A check on a commit that is in several pull requests, or comes from a fork, has the commit as its target; that is why the filter names `$SHA` too.

### React to review comments

```bash
ME=$(gh api user --jq .login)
F='*:github:*:acme/shop:pull:42:pull_request_review.submitted,*:github:*:acme/shop:pull:42:pull_request_review_comment.created,*:github:*:acme/shop:pull:42:issue_comment.created'
briefkasten listen --filter "$F" | while IFS= read -r line; do
  printf '%s\n' "$line" | jq -c --arg me "$ME" \
    'select(.body.sender.login != $me) | {event, by: .body.sender.login, text: (.body.review.body // .body.comment.body)}'
done
```

Skip your own comments, as the `select` does, or you will answer yourself. Read the whole thread with `gh pr view 42 --repo acme/shop --comments` before you act.

### Follow a Linear issue's status

```bash
briefkasten listen --filter '*:linear:*:DEV-42:issue' --exec 'echo "$BRIEFKASTEN_EVENT" >> ~/.cache/briefkasten/dev-42.jsonl'
```

Each `issue` event says that DEV-42 changed (`body.action`: `create`, `update`, `remove`), with its `title` and `team`. The event does not carry the status: when one arrives, read the issue's current state from Linear.

### Catch Sentry errors from a preview deploy

```bash
briefkasten listen --filter '*:sentry:**:error.created,*:sentry:**:event_alert.triggered' \
  | jq -c --unbuffered 'select(((.body.data.error // .body.data.event).environment) == "preview-42")
      | {title: ((.body.data.error // .body.data.event).title), url: ((.body.data.error // .body.data.event).web_url)}'
```

Set the preview's Sentry `environment` (or `release`) to something you can match, and filter on it like this. The Sentry integration needs the `error` webhook, or an alert rule that sends to it.

### A local dev loop for webhooks

```bash
# 1. receive the real provider's events and hand them to the app on this machine
briefkasten listen --filter '*:github:**' --forward-to http://localhost:3000/briefkasten &
# 2. cause events whenever you like, without touching the provider
briefkasten source test shop --project acme-shop --event pull_request.opened
# 3. an app that verifies GitHub's signature itself: post a signed delivery straight to it
briefkasten send shop --project acme-shop --url http://localhost:3000/webhooks/github \
  --secret "$GITHUB_WEBHOOK_SECRET" --event pull_request.opened --set pull_request.title="Fix login"
```

`send` also takes `--json <payload>`, `--every 5s`, `--count N` and `--random`, to simulate traffic.

## 7. Troubleshooting

- **Signed out, or `unauthorized`.** Run `briefkasten whoami`. The CLI renews the session by itself; if renewal fails, sign in again (section 1). A stale `BRIEFKASTEN_TOKEN` in the environment wins over the sign-in: unset it.
- **Signature failures.** Refused deliveries are kept and marked `(unverified)` in `briefkasten events`. `briefkasten event show <id> --json` gives the reason in `verification`. Usually the provider has a different secret: run `briefkasten source rotate <source> --project <project>` and give the provider the new one, or for Linear, Sentry and Nightwatch, `source set --secret` with theirs.
  Linear, Nightwatch and PostHog sign a timestamp, so a delivery more than five minutes old is refused. GitHub needs the content type `application/json`.
- **Nothing arrives.**
  1. Does briefkasten have it? `briefkasten events --project <project> --limit 10`.
  2. If not, look at the provider: the hook URL, whether the webhook is active, which events it sends, and its delivery log (`gh api repos/<repo>/hooks/<id>/deliveries`).
  3. If briefkasten has it but your listener printed nothing, the filter does not match. Use `**` where a target has `:`, and check `--project`. Or the event came before the listener connected: start it with `--since`, or read it from `briefkasten events`.
  4. GitHub events not in the table in section 2 make no event.
- **Rate limits and plan limits.** The API takes 600 requests a minute per sign-in or token (`429 rate_limited`, wait for `retry-after`), and 5 sign-in codes per address in 15 minutes.
  The free plan has 100,000 events a month, 600 deliveries a minute per source, 20 sources and 10 subscribers. Over a limit, providers get `429`, and the API answers `plan_limit`. See `briefkasten usage`.

## Safety

- **Secrets.** Never print, log, echo or repeat a source secret, a token, a sign-in code or the credentials file. Pass a secret from the command that makes it straight to the command that needs it, in shell variables, and `unset` them afterwards.
  Store secrets only where the CLI stores them (its credentials file), or where the user tells you (a CI secret, an `.env` file that is not committed).
- **Only what the user asked for.** Create webhooks only on repositories, organisations and workspaces the user named. Never accept terms, approve a device or enter a second factor for the user.
- **Keep a list of what you created**: the project, sources, tokens, and each provider webhook with its repository and id. When the user asks you to clean up, delete exactly those, and nothing that was there before:

  ```bash
  gh api --method DELETE "repos/acme/shop/hooks/<hook id>"
  briefkasten source rm shop --project acme-shop
  briefkasten token rm <token id>
  briefkasten project rm acme-shop      # only a project you created; it deletes its sources too
  ```

  Ask the user to remove webhooks in Linear, Sentry, PostHog or Nightwatch themselves, where you made none.

- **Stop listeners you started** when the task is done.
