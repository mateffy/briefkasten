package briefkasten

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"sync"
	"time"
)

// Options configures an [Inbox].
type Options struct {
	// URL is the gateway, e.g. https://briefkasten.example, or a tenant's base on a multi
	// gateway (https://briefkasten.example/t/acme).
	URL string
	// Token is a subscriber token (bk_sub_…). Empty (an environment variable nobody set) is
	// refused by [Connect].
	Token string
	// Filters, when given, are the only patterns whose events travel over the wire.
	Filters []string
	// Project, when given, takes only this project's events.
	Project string
	// Since starts after this event id (mode all; mode one keeps its group's place). Default:
	// from now on, then where the last connection stopped.
	Since string
	// Transport is TransportAuto (the default: a WebSocket, else SSE), TransportWebSocket or
	// TransportSSE.
	Transport Transport
	// ReconnectDelay is the first pause before a reconnect, doubled after each failure up to 30
	// seconds, each pause a random time from half of it to all of it. Default one second.
	ReconnectDelay time.Duration
	// Receipts takes part in delivery receipts: an event whose handlers return nil is answered
	// done, one whose handler returns an error failed, and the gateway retries by the
	// subscriber's policy. Needed for a subscriber with receipts.
	Receipts bool
	// Instance is this instance's id, stable across restarts for sticky keys. Default:
	// BRIEFKASTEN_INSTANCE, else the gateway names one.
	Instance string
	// Prefetch is a lower prefetch for this instance than the subscriber's.
	Prefetch int
	// Concurrency is, with receipts, how many events run at once. Default: the prefetch, else 10.
	Concurrency int
	// MaxRun fails, with receipts, an event whose handlers run longer, and cancels their
	// context. Default ten times the receipts timeout.
	MaxRun time.Duration
	// RedactError replaces how a failure's error is told in its receipt.
	RedactError func(error) ReceiptError
	// Drain is how long, once Run's context is done, the running handlers may still finish
	// before their context is cancelled and the connection closes. Default 10 seconds; negative
	// does not wait.
	Drain time.Duration
	// Ping is how often a WebSocket says the text ping. Default 30 seconds.
	Ping time.Duration
	// OnEvent is called after each handled event, e.g. to store its id.
	OnEvent func(*Event)
	// OnHello hears what the gateway expects (a subscriber in mode one or with receipts).
	OnHello func(Hello)
	// OnGap hears that events after since were missed: the gateway no longer had them.
	OnGap func(since string)
	// HTTPClient sends the requests and opens the WebSockets. Default: a new http.Client.
	HTTPClient *http.Client
	// Logger hears the errors when no [Inbox.OnError] handler is registered. Default
	// slog.Default(), read by Connect.
	Logger *slog.Logger

	clock  clock
	random func() float64
}

// Handler handles one event. ctx is cancelled when the gateway takes the delivery back, when it
// runs past MaxRun, and when the inbox closes (after Drain). Returning nil answers done, an error
// failed (an [*AlreadyRunning] a retry after the lock's time); after [Context.Ack] or
// [Context.Nack] the return is ignored.
type Handler func(ctx context.Context, event *Event, c *Context) error

// Context is what a handler gets beside the event.
type Context struct {
	// Delivery is, with receipts, the event's delivery (its attempt, its lease); nil without.
	Delivery *DeliveryInfo

	delivered *Delivered
	report    func(error)
}

// Ack answers the event done by hand. Without receipts it does nothing.
func (c *Context) Ack() { c.delivered.Ack() }

// Nack answers the event failed by hand. Without receipts it does nothing.
func (c *Context) Nack(n Nack) { c.delivered.Nack(n) }

// Log tells the error handlers a line, naming the event.
func (c *Context) Log(message string) {
	event := c.delivered.Event
	c.report(fmt.Errorf("%s:%s %s: %s", event.Source, event.Event, event.ID, message))
}

// registered is a handler with its compiled patterns.
type registered struct {
	patterns []*regexp.Regexp
	handle   Handler
}

// Inbox is a client of a gateway that runs handlers: [Connect] it, register its handlers with
// [Inbox.On], then [Inbox.Run] it.
type Inbox struct {
	client      *Client
	filters     []string
	concurrency int
	onEvent     func(*Event)
	logger      *slog.Logger

	mu       sync.Mutex
	handlers []registered
	errors   []func(error)
	ran      bool
}

// Connect checks the options and makes an inbox; it connects when [Inbox.Run] runs. An empty
// token is refused with an unauthorized [*Error], an invalid instance (given or from
// BRIEFKASTEN_INSTANCE), transport or URL with a bad_request one.
func Connect(options Options) (*Inbox, error) {
	if options.Token == "" {
		return nil, newError(CodeUnauthorized, "Connect needs a subscriber token (bk_sub_…): is its environment variable set?")
	}
	instance := options.Instance
	if instance == "" {
		instance = os.Getenv(instanceEnv)
	}
	if options.Transport == "" {
		options.Transport = TransportAuto
	}
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	inbox := &Inbox{
		filters:     options.Filters,
		concurrency: concurrencyOf(options.Receipts, options.Concurrency, options.Prefetch),
		onEvent:     options.OnEvent,
		logger:      logger,
	}
	client, err := NewClient(ClientOptions{
		URL:            options.URL,
		Token:          options.Token,
		Project:        options.Project,
		Transport:      options.Transport,
		Since:          options.Since,
		ReconnectDelay: options.ReconnectDelay,
		Receipts:       options.Receipts,
		Instance:       instance,
		Prefetch:       options.Prefetch,
		MaxRun:         options.MaxRun,
		Drain:          options.Drain,
		Ping:           options.Ping,
		RedactError:    options.RedactError,
		OnGap:          options.OnGap,
		OnHello:        options.OnHello,
		OnError:        inbox.report,
		HTTPClient:     options.HTTPClient,
		clock:          options.clock,
		random:         options.random,
	})
	if err != nil {
		return nil, err
	}
	inbox.client = client
	return inbox, nil
}

// On runs handler for every event that matches the pattern (short or full, see
// [AddressPattern]). Every matching handler runs, in the order they were registered.
func (i *Inbox) On(pattern string, handler Handler) {
	i.OnAny([]string{pattern}, handler)
}

// OnAny runs handler for every event that matches any of the patterns.
func (i *Inbox) OnAny(patterns []string, handler Handler) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.handlers = append(i.handlers, registered{patterns: compilePatterns(patterns), handle: handler})
}

// OnError hears every error the inbox goes on after: connections that failed or were refused,
// refused receipts POSTs, handlers that failed, and [Context.Log] lines; and the final error Run
// returns. Without one, they go to the Logger.
func (i *Inbox) OnError(handler func(error)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.errors = append(i.errors, handler)
}

// report tells the error handlers, or the logger when there are none.
func (i *Inbox) report(err error) {
	i.mu.Lock()
	handlers := i.errors
	i.mu.Unlock()
	if len(handlers) == 0 {
		i.logger.Warn("briefkasten: " + err.Error())
	}
	for _, handler := range handlers {
		handler(err)
	}
}

// Run connects and runs the handlers until ctx is done, then closes gracefully: it takes no more
// events, waits for the running handlers (at most Drain, then cancels their context and still
// waits for them to return), sends their receipts, and closes the connection; it answers nil.
// When the gateway refuses the stream for good (unauthorized, forbidden, tenant_suspended,
// not_found, receipts_required), it tells the error handlers and answers that [*Error]. Run
// runs once; a second call answers a bad_request [*Error].
func (i *Inbox) Run(ctx context.Context) error {
	i.mu.Lock()
	ran := i.ran
	i.ran = true
	i.mu.Unlock()
	if ran {
		return newError(CodeBadRequest, "Run runs once")
	}
	var running sync.WaitGroup
	slots := make(chan struct{}, i.concurrency)
	var final error
	for delivered, err := range i.client.Listen(ctx, i.filters...) {
		if err != nil {
			final = err
			break
		}
		slots <- struct{}{}
		running.Add(1)
		go func() {
			defer running.Done()
			defer func() { <-slots }()
			i.handle(delivered)
		}()
		// Without room for another event, the next one is not read.
		slots <- struct{}{}
		<-slots
	}
	running.Wait()
	if final != nil {
		i.report(final)
	}
	return final
}

// handle runs one event through every matching handler; with receipts its outcome is its
// receipt: the first failure, else done.
func (i *Inbox) handle(delivered *Delivered) {
	c := &Context{Delivery: delivered.Delivery, delivered: delivered, report: i.report}
	i.mu.Lock()
	handlers := i.handlers
	i.mu.Unlock()
	var failure error
	for _, each := range handlers {
		if !matchesCompiled(each.patterns, delivered.Event) {
			continue
		}
		if err := call(each.handle, delivered, c); err != nil {
			failure = cmpOr(failure, err)
			i.report(err)
		}
	}
	settleBy(delivered, failure)
	if i.onEvent != nil {
		i.onEvent(delivered.Event)
	}
}

// call runs a handler; a panic is its failure.
func call(handle Handler, delivered *Delivered, c *Context) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("panic: %v", recovered)
		}
	}()
	return handle(delivered.Context(), delivered.Event, c)
}

// cmpOr is the first of two errors that is not nil.
func cmpOr(first, second error) error {
	if first != nil {
		return first
	}
	return second
}
