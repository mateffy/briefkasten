package briefkasten

import (
	"context"
	"iter"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// defaultDrain is how long a closing client lets its running handlers finish.
const defaultDrain = 10 * time.Second

// ClientOptions configures a [Client], the low-level stream.
type ClientOptions struct {
	// URL is the gateway, e.g. https://briefkasten.example, or a tenant's base on a multi
	// gateway (https://briefkasten.example/t/acme). The stream is <URL>/api/v1/stream.
	URL string
	// Token is a subscriber (or manage) token, sent as Authorization: Bearer; empty for a
	// gateway that streams without one.
	Token string
	// Project, when given, takes only this project's events.
	Project string
	// Transport is TransportSSE (the default), TransportWebSocket or TransportAuto.
	Transport Transport
	// Since resumes after this event id on the first connection; later ones resume after the
	// last event handed on. A subscriber in mode one ignores it: the gateway keeps its place.
	Since string
	// ReconnectDelay is the first pause before a reconnect, doubled after each failure up to 30
	// seconds, each pause a random time from half of it to all of it. Default one second.
	ReconnectDelay time.Duration
	// Receipts takes part in delivery receipts: every delivery is answered done (Ack) or failed
	// (Nack).
	Receipts bool
	// Instance is this instance's id (1 to 64 of A-Z a-z 0-9 . _ -), stable across restarts for
	// sticky keys. Default: the gateway names one, kept across reconnects.
	Instance string
	// Prefetch is a lower prefetch for this instance than the subscriber's.
	Prefetch int
	// MaxRun fails a delivery that runs longer ("ran longer than N ms") and cancels its
	// context. Default ten times the receipts timeout.
	MaxRun time.Duration
	// Drain is how long, on close, the deliveries handed on may still be settled before their
	// contexts are cancelled and the connection closes. Default 10 seconds; negative does not
	// wait.
	Drain time.Duration
	// Ping is how often a WebSocket says the text ping. Default 30 seconds.
	Ping time.Duration
	// RedactError replaces how a failure's error is told in its receipt.
	RedactError func(error) ReceiptError
	// OnGap hears that events after since were missed: the gateway no longer had them.
	OnGap func(since string)
	// OnHello hears what the gateway expects (a subscriber in mode one or with receipts).
	OnHello func(Hello)
	// OnError hears every failure the client goes on after: a connection that failed or was
	// refused (it tries again), a receipts POST that was refused (the receipts stay owed).
	OnError func(error)
	// OnOpen hears that a connection opened: the gateway has the session. On every (re)connect.
	OnOpen func()
	// HTTPClient sends the requests and opens the WebSockets; one without a timeout, as the
	// stream is long-lived. Default: a new http.Client.
	HTTPClient *http.Client

	clock  clock
	random func() float64
}

// Client is the low-level stream of a gateway: [Client.Listen] yields each event with what
// settles it. Most apps use [Connect] instead.
type Client struct {
	options ClientOptions
	base    *url.URL
}

// NewClient checks the options and makes a client; it does not connect. An invalid instance,
// transport or URL is a bad_request [*Error].
func NewClient(options ClientOptions) (*Client, error) {
	if options.Instance != "" && !instanceID.MatchString(options.Instance) {
		return nil, newError(CodeBadRequest, strconv.Quote(options.Instance)+" is not an instance: 1–64 of A-Z a-z 0-9 . _ -")
	}
	switch options.Transport {
	case "":
		options.Transport = TransportSSE
	case TransportAuto, TransportWebSocket, TransportSSE:
	default:
		return nil, newError(CodeBadRequest, "transport "+strconv.Quote(string(options.Transport))+": auto, websocket or sse")
	}
	base, err := url.Parse(strings.TrimRight(options.URL, "/") + streamPath)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" {
		return nil, newError(CodeBadRequest, "url "+strconv.Quote(options.URL)+": an http or https URL")
	}
	if options.HTTPClient == nil {
		options.HTTPClient = &http.Client{}
	}
	if options.clock == nil {
		options.clock = systemClock{}
	}
	if options.random == nil {
		options.random = rand.Float64
	}
	return &Client{options: options, base: base}, nil
}

// Listen yields the events that match any filter (all when none), connection after connection,
// until ctx is done, the loop breaks, or the gateway refuses the stream for good: then that
// [*Error] is yielded once and the sequence ends. Every other failure goes to OnError. A filter
// is a short source:event pattern or a full address glob ([AddressPattern]).
//
// With receipts, each delivery is settled with [Delivered.Ack] or [Delivered.Nack]. On close (ctx
// done or the loop broken) no more events are handed on; the deliveries handed on have Drain to
// be settled, then their contexts are cancelled, what is owed is sent, and only then does the
// connection close.
func (c *Client) Listen(ctx context.Context, filters ...string) iter.Seq2[*Delivered, error] {
	return func(yield func(*Delivered, error) bool) {
		if err := c.listen(ctx, filters, func(d *Delivered) bool { return yield(d, nil) }); err != nil {
			yield(nil, err)
		}
	}
}

func (c *Client) listen(ctx context.Context, filters []string, yield func(*Delivered) bool) error {
	if ctx.Err() != nil {
		return nil
	}
	options := c.options
	or := func(f func(error)) func(error) {
		if f == nil {
			return func(error) {}
		}
		return f
	}
	onError := or(options.OnError)
	tracker := newTracker(options.clock, options.RedactError, options.MaxRun, onError)
	target := *c.base
	query := url.Values{}
	full := make([]string, len(filters))
	for index, filter := range filters {
		// Sent as full addresses, so every gateway reads them alike.
		full[index] = AddressPattern(filter)
		query.Add("filter", full[index])
	}
	if options.Project != "" {
		query.Set("project", options.Project)
	}
	target.RawQuery = query.Encode()
	compiled := compilePatterns(full)

	// Closing takes no more events (stopping), lets the deliveries handed on be settled, at most
	// Drain, then cancels the rest (closing), sends what is owed, and only then closes the
	// connection (streamCtx): a receipt is not lost to the close.
	base := context.WithoutCancel(ctx)
	streamCtx, cancelStream := context.WithCancel(base)
	defer cancelStream()
	closingCtx, cancelClosing := context.WithCancel(base)
	defer cancelClosing()
	var stopping atomic.Bool
	var once sync.Once
	closeNow := func() {
		once.Do(func() {
			stopping.Store(true)
			tracker.drained(drainOf(options.Drain))
			cancelClosing()
			tracker.outbox.flush()
			cancelStream()
		})
	}
	defer context.AfterFunc(ctx, closeNow)()

	s := newStream(streamConfig{
		url:       &target,
		token:     options.Token,
		transport: options.Transport,
		since:     options.Since,
		delay:     durationOr(options.ReconnectDelay, defaultReconnectDelay),
		maxDelay:  maxReconnectDelay,
		random:    options.random,
		clock:     options.clock,
		ping:      durationOr(options.Ping, defaultPing),
		http:      options.HTTPClient,
		instance:  options.Instance,
		receipts:  options.Receipts,
		prefetch:  options.Prefetch,
		onError:   onError,
		onOpen: func() {
			if options.OnOpen != nil {
				options.OnOpen()
			}
		},
		onSender: func(send sender) {
			if send == nil {
				tracker.outbox.detach()
			} else {
				tracker.outbox.attach(send)
			}
		},
	})
	err := s.run(streamCtx, func(it item) bool {
		// Closing: what is owed is still sent on this connection, but nothing more is handed on.
		// ctx is checked too: the close it started may not have begun yet.
		if stopping.Load() || ctx.Err() != nil {
			closeNow()
			return false
		}
		switch it.kind {
		case itemGap:
			if options.OnGap != nil {
				options.OnGap(it.since)
			}
		case itemHello:
			tracker.greet(it.hello)
			if options.OnHello != nil {
				options.OnHello(*it.hello)
			}
		case itemRevoke:
			tracker.revoke(it.revoked)
		case itemEvent:
			delivered := tracker.track(it.event, it.delivery, closingCtx)
			// The gateway filters too; one that does not is filtered here, so a filter means the
			// same everywhere. What is not for this client is done with.
			switch {
			case delivered == nil:
			case len(compiled) > 0 && !matchesCompiled(compiled, it.event):
				delivered.Ack()
			case !yield(delivered):
				closeNow()
				return false
			}
		}
		return true
	})
	closeNow()
	tracker.close()
	return err
}

// durationOr is d, or the default when d is not given.
func durationOr(d, fallback time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return fallback
}

// drainOf is how long a close waits for the deliveries handed on.
func drainOf(d time.Duration) time.Duration {
	if d < 0 {
		return 0
	}
	return durationOr(d, defaultDrain)
}
