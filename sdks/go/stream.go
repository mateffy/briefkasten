package briefkasten

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// The client side of the event stream, over either transport. It reconnects with a jittered,
// doubling backoff when the connection drops or is refused, and resumes after the last event it
// handed on (Last-Event-ID on SSE, ?since= on a WebSocket). A refused token (401, 403) or
// receipts required ends it with an [*Error]; so does a WebSocket the gateway closes because its
// tenant was suspended or deleted. Every other failure goes to onError and is retried.

const (
	defaultReconnectDelay = time.Second
	maxReconnectDelay     = 30 * time.Second
	defaultPing           = 30 * time.Second
	// maxRefusalBytes is how much of a refusal's body is read for its error.
	maxRefusalBytes = 64 << 10
)

// streamConfig is what a stream needs: the URL and what goes on it, and its callbacks.
type streamConfig struct {
	// url is the stream URL with its filters and project, without the delivery parameters.
	url       *url.URL
	token     string
	transport Transport
	since     string
	delay     time.Duration
	maxDelay  time.Duration
	random    func() float64
	clock     clock
	ping      time.Duration
	http      *http.Client
	instance  string
	receipts  bool
	prefetch  int
	onError   func(error)
	onOpen    func()
	// onSender is how to send upstream on the connection now open; nil when it closed.
	onSender func(sender)
}

// stream is one stream's state across its connections.
type stream struct {
	streamConfig
	last  string
	wait  time.Duration
	using Transport
}

func newStream(config streamConfig) *stream {
	return &stream{streamConfig: config, last: config.since, wait: config.delay, using: config.transport}
}

// jittered is a reconnect's pause: a random part of the backoff, from half of it to all of it,
// so instances that lost the gateway at once do not come back at once.
func jittered(delay time.Duration, random func() float64) time.Duration {
	return delay/2 + time.Duration(float64(delay/2)*random())
}

// run reads the stream's items, connection after connection, until ctx is done, yield answers
// false, or a final refusal (its answer).
func (s *stream) run(ctx context.Context, yield func(item) bool) error {
	each := func(it item) bool {
		switch it.kind {
		case itemEvent:
			s.last = it.event.ID
		case itemHello:
			// The gateway named the instance: the next connections keep it, and their leases.
			if s.instance == "" {
				s.instance = it.hello.Instance
			}
		}
		return yield(it)
	}
	for ctx.Err() == nil {
		connect := s.websocket
		if s.using == TransportSSE {
			connect = s.sse
		}
		stopped, err := connect(ctx, each)
		if err != nil {
			return err
		}
		if stopped || ctx.Err() != nil {
			return nil
		}
		sleep(ctx, s.clock, jittered(s.wait, s.random))
		s.wait = min(s.wait*2, s.maxDelay)
	}
	return nil
}

// streamURL is the stream URL with its delivery parameters: the instance, receipts declared, a
// prefetch.
func (s *stream) streamURL() *url.URL {
	target := *s.url
	query := target.Query()
	if s.instance != "" {
		query.Set("instance", s.instance)
	}
	if s.receipts {
		query.Set("receipts", "1")
	}
	if s.prefetch > 0 {
		query.Set("prefetch", strconv.Itoa(s.prefetch))
	}
	target.RawQuery = query.Encode()
	return &target
}

// header is what every request carries: who sends it, and the token.
func (s *stream) header() http.Header {
	header := http.Header{}
	header.Set("User-Agent", userAgent)
	if s.token != "" {
		header.Set("Authorization", "Bearer "+s.token)
	}
	return header
}

// request is the stream's SSE request, resuming after the last event.
func (s *stream) request(ctx context.Context) *http.Request {
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, s.streamURL().String(), nil)
	request.Header = s.header()
	request.Header.Set("Accept", "text/event-stream")
	if s.last != "" {
		request.Header.Set("Last-Event-ID", s.last)
	}
	return request
}

// refusalOf is the error a refused answer names: its body's code, else its status's.
func refusalOf(response *http.Response) *Error {
	body, _ := io.ReadAll(io.LimitReader(response.Body, maxRefusalBytes))
	return apiErrorOf(response.StatusCode, body)
}

// final is whether a refusal ends the stream for good: a refused token, or receipts not declared.
func final(status int, refusal *Error) bool {
	return status == http.StatusUnauthorized || status == http.StatusForbidden ||
		refusal.Code == CodeReceiptsRequired
}

// ok is whether an answer is a success.
func ok(response *http.Response) bool {
	return response.StatusCode >= 200 && response.StatusCode < 300
}

// post sends receipts over SSE: a POST to the stream's /receipts, with the instance, one
// message each.
func (s *stream) post(ctx context.Context, instance string) sender {
	target := *s.url
	target.Path = strings.TrimRight(target.Path, "/") + receiptsSuffix
	target.RawPath = ""
	target.RawQuery = ""
	address := target.String()
	return func(message clientMessage) error {
		body, _ := json.Marshal(receiptsPost{Instance: instance, Messages: []clientMessage{message}})
		request, _ := http.NewRequestWithContext(ctx, http.MethodPost, address, strings.NewReader(string(body)))
		request.Header = s.header()
		request.Header.Set("Content-Type", "application/json")
		response, err := s.http.Do(request)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if !ok(response) {
			return refusalOf(response)
		}
		_, _ = io.Copy(io.Discard, response.Body)
		return nil
	}
}
