# briefkasten for Go

[![Go Reference](https://img.shields.io/badge/go-reference-ffcc00?style=flat-square&labelColor=000000)](https://pkg.go.dev/github.com/mateffy/briefkasten/sdks/go)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten client for Go: receive verified webhook events from a briefkasten gateway.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

A briefkasten gateway (briefkasten cloud, or one you host) receives your providers' webhooks,
checks their signatures and turns each into an event. This module connects your Go app out to
the gateway and runs your handlers for the events it subscribed to. Your server needs no public
URL. It does what the TypeScript client (`connect()` in `briefkasten`) does on that path:
WebSocket first with SSE as the fallback, reconnects with backoff, resume, delivery receipts and
`Idempotent`. The verification, the adapters and the routing stay in the gateway.

```bash
go get github.com/mateffy/briefkasten/sdks/go
```

Go 1.23 or newer. The import path ends in `/go` and the package is `briefkasten`, so import it
with that name:

```go
import briefkasten "github.com/mateffy/briefkasten/sdks/go"
```

## Inbox

```go
inbox, err := briefkasten.Connect(briefkasten.Options{
	URL:     os.Getenv("BRIEFKASTEN_GATEWAY"), // the gateway's URL
	Token:   os.Getenv("BRIEFKASTEN_TOKEN"),   // a subscriber token, bk_sub_…
	Filters: []string{"github:pull_request.*"}, // only these events travel
})
if err != nil {
	log.Fatal(err) // an *briefkasten.Error: "unauthorized" for an empty token
}

inbox.On("github:pull_request.opened", func(ctx context.Context, event *briefkasten.Event, c *briefkasten.Context) error {
	var body struct {
		PullRequest struct {
			Number int    `json:"number"`
			Title  string `json:"title"`
		} `json:"pull_request"`
	}
	if err := event.DecodeBody(&body); err != nil {
		return err
	}
	log.Printf("#%d %s", body.PullRequest.Number, body.PullRequest.Title)
	return nil
})
inbox.OnError(func(err error) { log.Printf("briefkasten: %v", err) })

ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
defer stop()
if err := inbox.Run(ctx); err != nil {
	log.Fatal(err) // the gateway refused the stream for good
}
```

`Connect` checks the options and returns at once; `Run` connects, and runs until its context is
done. Every handler whose pattern matches runs, in registration order, with the event's context
(`OnAny` takes several patterns). After a drop it reconnects with backoff (a random wait from half
of the delay to all of it, doubled after each failure up to 30 s) and resumes after the last
event it handled (for a subscriber in mode `one`, the gateway keeps the group's place instead).

| Option           | What it does                                                                |
| ---------------- | --------------------------------------------------------------------------- |
| `URL`            | The gateway; on a multi-tenant one the tenant's base, `…/t/acme`            |
| `Token`          | A subscriber token (`briefkasten token create`)                             |
| `Filters`        | Patterns; the gateway sends only the events that match one                  |
| `Project`        | Only this project's events                                                  |
| `Since`          | Start after this event id, for example the last one you stored in `OnEvent` |
| `OnEvent`        | Runs after each handled event                                               |
| `Transport`      | `TransportAuto` (the default: a WebSocket, else SSE), `…WebSocket`, `…SSE`  |
| `ReconnectDelay` | The first wait before a reconnect (1 s by default)                          |
| `OnGap`          | Events after this id were missed: the gateway no longer had them            |
| `OnHello`        | The gateway's hello (a subscriber in mode `one` or with receipts)           |
| `Ping`           | How often a WebSocket says the text `ping` (30 s by default)                |
| `HTTPClient`     | The `*http.Client` for the stream, the probe and the receipts               |
| `Logger`         | Where errors go when no `OnError` handler is registered (`slog.Default()`)  |

Every stream is `<URL>/api/v1/stream`. The token goes in the `Authorization` header, and every
request says `User-Agent: briefkasten-go/<version> (protocol 1.1)`. A WebSocket keeps itself
alive with the text `ping`, never a ping frame. With `TransportAuto`, a WebSocket that does not
open is followed by a plain HTTP request to the same URL: a gateway that answers it is read over
SSE from then on (a proxy that does not pass upgrades).

A refused token, receipts required, or a tenant that was suspended or deleted ends `Run` with an
`*briefkasten.Error` (`unauthorized`, `forbidden`, `receipts_required`, `tenant_suspended`,
`not_found`), which the `OnError` handlers hear first. Every other failure goes to them and is
retried. When `Run`'s context is done it closes gracefully: it takes no more events, waits for
the running handlers (at most `Drain`, 10 s by default, then cancels their context), sends their
receipts, and closes the connection.

## Delivery modes and receipts

By default every connection of a subscriber gets every event (mode `all`). A subscriber's
**delivery policy** can change that: in mode `one` each event goes to one of the subscriber's
connected instances; with **receipts** each event comes as a delivery with a lease, answered
`done` or `failed`, and retried by the policy's backoff until it is a dead letter.

```go
inbox, err := briefkasten.Connect(briefkasten.Options{
	URL:         os.Getenv("BRIEFKASTEN_GATEWAY"),
	Token:       os.Getenv("BRIEFKASTEN_TOKEN"),
	Receipts:    true, // needed for a subscriber with receipts
	Concurrency: 8,
	// Instance defaults to BRIEFKASTEN_INSTANCE, else the gateway names one.
})

inbox.On("orders:order.created", func(ctx context.Context, event *briefkasten.Event, c *briefkasten.Context) error {
	if !ready() {
		c.Nack(briefkasten.Nack{RetryIn: 30 * time.Second}) // settled by hand: the return is ignored
		return nil
	}
	return fulfil(ctx, event.Body) // nil answers done, an error failed (with it in the receipt)
})
```

`ctx` is cancelled when the gateway takes the delivery back, when it runs past `MaxRun`, and
when the inbox closes; cancelling is a request, the handler decides when to stop. A handler that
panics fails its event.

| Option        | What it does                                                                        |
| ------------- | ----------------------------------------------------------------------------------- |
| `Receipts`    | Answer each delivery; a subscriber with receipts refuses a client without           |
| `Instance`    | This instance's id, 1–64 of `A-Z a-z 0-9 . _ -` (default `BRIEFKASTEN_INSTANCE`)    |
| `Prefetch`    | A lower number of events in flight for this instance                                |
| `Concurrency` | How many events run at once (default: the prefetch, else 10; 1 without receipts)    |
| `MaxRun`      | A handler that runs longer is failed (default 10 × the timeout)                     |
| `RedactError` | Replaces how an error is told in its receipt                                        |
| `Drain`       | On close, how long running handlers may still finish (10 s; negative does not wait) |

Receipts travel in batches (one message a second, or per 50 outcomes; a failure the gateway
retries within a second goes at once) and a lease is extended only for a job that runs longer
than half its timeout. A failed receipt carries the error's message and its type: `ErrorType()`
of an error in the chain that has that method, else its Go type (`%T`); a
`*briefkasten.ReceiptFailure` says the receipt's error exactly. `Nack.RetryIn` is sent in whole
seconds, rounded up; `Nack{RetryNow: true}` asks for the retry at once.

Delivery with receipts is at least once, so make a handler that must not run twice idempotent:

```go
store := briefkasten.SQLIdempotency(db, briefkasten.SQLOptions{}) // PostgreSQL or SQLite

inbox.On("orders:order.created", func(ctx context.Context, event *briefkasten.Event, c *briefkasten.Context) error {
	_, _, err := briefkasten.Idempotent(ctx, event.ID, store, func(ctx context.Context) (struct{}, error) {
		return struct{}{}, chargeCustomer(ctx, event.Body)
	}, briefkasten.IdempotentOptions{Lock: 2 * time.Minute})
	return err // *briefkasten.AlreadyRunning: retried after the lock's time
})
```

`Idempotent` answers the run's result and whether it ran: a key done before answers the zero
value and `false`. A second run while the first holds the key answers `*briefkasten.AlreadyRunning`,
which the inbox turns into a retry after the lock's remaining time. `MemoryIdempotency()` keeps the
keys in one process. `SQLIdempotency` takes a `*sql.DB`, `*sql.Conn` or `*sql.Tx` whose driver
reads `$1` placeholders and `INSERT … ON CONFLICT … RETURNING`; `CreateTable` makes its table.

## The low-level stream

```go
client, err := briefkasten.NewClient(briefkasten.ClientOptions{
	URL: os.Getenv("BRIEFKASTEN_GATEWAY"), Token: os.Getenv("BRIEFKASTEN_TOKEN"),
	Transport: briefkasten.TransportAuto, Receipts: true,
	OnGap: func(since string) { log.Printf("missed events after %s", since) },
})
for delivered, err := range client.Listen(ctx, "ci:deploy.*") {
	if err != nil {
		log.Fatal(err) // final; the others go to OnError
	}
	if err := deploy(delivered.Context(), delivered.Event.Body); err != nil {
		delivered.Nack(briefkasten.Nack{RetryIn: 30 * time.Second, Err: err})
		continue
	}
	delivered.Ack()
}
```

`Listen` yields one delivery at a time and settles nothing by itself. Its default transport is
SSE.

## Patterns

`On`, `Filters` and `Listen` take a glob over `source:event`, or over the full address
`project:adapter:source:target:event`. `*` matches within one part, `**` across parts:
`github:push`, `github:pull_request.*`, `*:issue.created`, `acme-shop:github:*:acme/shop:**`. A
pattern of exactly two parts is `source:event` (`AddressPattern` says what one means,
`MatchesPattern` matches, `Event.Address` is what they match against).

## Verifying a push delivery

A gateway that pushes deliveries to your app's URL signs each one per
[Standard Webhooks](https://www.standardwebhooks.com). Verify it on the raw body, exactly as it
came:

```go
func receive(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	verified, err := briefkasten.VerifyWebhook(r.Header, body, briefkasten.WebhookVerifying{
		Secrets: []string{os.Getenv("BRIEFKASTEN_ENDPOINT_SECRET")},
	})
	if err != nil {
		http.Error(w, err.Error(), http.StatusUnauthorized)
		return
	}
	_ = verified.ID // the idempotency key: the same on every attempt
}
```

`Secrets` takes several `whsec_` secrets, so a rotation has no gap. For asymmetric signing give
`PublicKeys` (`whpk_…`) and the `EndpointID` the gateway shared. The timestamp must be within
`WebhookTolerance` (five minutes) of now, either way. A refusal is a `WebhookError`:
`ErrWebhookMissingHeaders`, `ErrWebhookInvalidHeaders`, `ErrWebhookNoMatch`, `ErrWebhookTooOld` or
`ErrWebhookTooNew` (match it with `errors.Is`). An endpoint verification challenge
(`webhook-challenge`) is answered with `ChallengeResponse`.

## Errors

Refusals are an `*briefkasten.Error` with a `Code` (`unauthorized`, `not_found`,
`rate_limited`, …), its `Message`, the body's `Details` and the HTTP `Status`; match it with
`errors.As`. The catalog is at <https://briefkasten.fabrik.computer/docs/errors>.

## Conformance

This module speaks protocol `1.1` (`briefkasten.ProtocolVersion`). Its test suite runs every
scenario of the [conformance suite](https://github.com/mateffy/briefkasten/tree/main/packages/briefkasten-conformance)
over both transports against the conformance gateway, as the TypeScript client does
(`go test -run TestConformance`; it needs Node and the built gateway).

## License

MIT
