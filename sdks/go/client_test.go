package briefkasten

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNewClientChecksItsOptions(t *testing.T) {
	for _, options := range []ClientOptions{
		{URL: "https://briefkasten.example", Instance: "not valid!"},
		{URL: "https://briefkasten.example", Transport: "carrier-pigeon"},
		{URL: "ftp://briefkasten.example"},
		{URL: "https://"},
		{URL: "http://exa mple.com/\x7f"},
	} {
		var refusal *Error
		if _, err := NewClient(options); !errors.As(err, &refusal) || refusal.Code != CodeBadRequest {
			t.Errorf("%+v: %v", options, err)
		}
	}
	client, err := NewClient(ClientOptions{URL: "https://briefkasten.example/t/acme///"})
	if err != nil || client.base.String() != "https://briefkasten.example/t/acme/api/v1/stream" ||
		client.options.Transport != TransportSSE || client.options.HTTPClient == nil || client.options.random() >= 1 {
		t.Fatal(err, client.base)
	}
	if _, ok := client.options.clock.(systemClock); !ok {
		t.Fatal("not the system clock")
	}
}

func TestDefaults(t *testing.T) {
	if durationOr(0, time.Second) != time.Second || durationOr(time.Minute, time.Second) != time.Minute {
		t.Fatal("durationOr")
	}
	if drainOf(-1) != 0 || drainOf(0) != defaultDrain || drainOf(time.Second) != time.Second {
		t.Fatal("drainOf")
	}
}

// listening is a Listen loop run in the background.
type listening struct {
	got    chan *Delivered
	ended  chan error
	cancel context.CancelFunc
}

func listen(t *testing.T, client *Client, body func(*Delivered) bool, filters ...string) *listening {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	l := &listening{got: make(chan *Delivered, 64), ended: make(chan error, 1), cancel: cancel}
	go func() {
		var final error
		for d, err := range client.Listen(ctx, filters...) {
			if err != nil {
				final = err
				break
			}
			l.got <- d
			if body != nil && !body(d) {
				break
			}
		}
		l.ended <- final
	}()
	return l
}

func (l *listening) next(t *testing.T) *Delivered {
	t.Helper()
	select {
	case d := <-l.got:
		return d
	case <-time.After(5 * time.Second):
		t.Fatal("nothing handed on")
		return nil
	}
}

func (l *listening) end(t *testing.T) error {
	t.Helper()
	select {
	case err := <-l.ended:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("Listen did not end")
		return nil
	}
}

func testClient(t *testing.T, g *fakeGateway, clock clock, options ClientOptions) *Client {
	t.Helper()
	options.URL = g.server.URL
	options.HTTPClient = g.server.Client()
	options.clock = clock
	options.random = func() float64 { return 1 }
	client, err := NewClient(options)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

const helloFrame = "event: hello\ndata: {" + hello + "}\n\n"

func deliveryFrame(id, delivery string) string {
	return "id: " + id + "\nevent: delivery\ndata: {\"event\":" + strings.Replace(envelope, `"evt_1"`, `"`+id+`"`, 1) +
		",\"delivery\":{\"id\":\"" + delivery + "\",\"attempt\":1,\"leaseMs\":60000}}\n\n"
}

func TestListenHandsOnWhatMatchesItsFilters(t *testing.T) {
	g := newFakeGateway(t)
	var mu sync.Mutex
	var gaps []string
	var hellos []Hello
	opened := 0
	client := testClient(t, g, newFakeClock(), ClientOptions{
		Project: "acme-shop", Receipts: true, Instance: "i_1",
		OnGap:   func(since string) { mu.Lock(); gaps = append(gaps, since); mu.Unlock() },
		OnHello: func(h Hello) { mu.Lock(); hellos = append(hellos, h); mu.Unlock() },
		OnOpen:  func() { mu.Lock(); opened++; mu.Unlock() },
	})
	l := listen(t, client, nil, "gh:pull_request.*", "*:*:ci:**:*")
	a := g.next()
	query := a.request.URL.Query()
	if strings.Join(query["filter"], " ") != "*:*:gh:**:pull_request.* *:*:ci:**:*" || query.Get("project") != "acme-shop" ||
		query.Get("instance") != "i_1" || a.request.URL.Path != streamPath {
		t.Fatal(a.request.URL)
	}
	body := a.sse()
	body.send(helloFrame)
	body.send("event: gap\ndata: {\"since\":\"evt_0\"}\n\n")
	body.send(deliveryFrame("evt_1", "dl_1"))
	d := l.next(t)
	if d.Event.ID != "evt_1" || d.Delivery.ID != "dl_1" {
		t.Fatalf("%+v", d)
	}
	// An event its filters do not take is acked and not handed on.
	other := strings.Replace(deliveryFrame("evt_2", "dl_2"), `"source":"gh"`, `"source":"other"`, 1)
	body.send(other)
	body.send(`event: revoke` + "\n" + `data: {"delivery":"dl_1","reason":"expired"}` + "\n\n")
	eventually(t, "the revoke", func() bool { return d.Context().Err() != nil })
	d.Ack()
	l.cancel()
	if err := l.end(t); err != nil {
		t.Fatal(err)
	}
	// The close sent what was owed before the connection closed.
	posts := g.received()
	if len(posts) != 1 || len(posts[0].Messages[0].Receipts) != 2 || posts[0].Messages[0].Receipts[0].Delivery != "dl_2" {
		t.Fatalf("%+v", posts)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(gaps) != 1 || gaps[0] != "evt_0" || len(hellos) != 1 || hellos[0].Instance != "i_1" || opened != 1 {
		t.Fatal(gaps, hellos, opened)
	}
}

func TestListenYieldsTheFinalErrorOnce(t *testing.T) {
	g := newFakeGateway(t)
	client := testClient(t, g, newFakeClock(), ClientOptions{})
	l := listen(t, client, nil)
	g.next().refuse(http.StatusForbidden, "forbidden")
	var refusal *Error
	if err := l.end(t); !errors.As(err, &refusal) || refusal.Code != CodeForbidden {
		t.Fatal(err)
	}
}

func TestListenWithADoneContextDoesNothing(t *testing.T) {
	client, _ := NewClient(ClientOptions{URL: "http://127.0.0.1:1"})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for range client.Listen(ctx) {
		t.Fatal("handed on")
	}
}

func TestBreakingTheLoopClosesAfterTheDrain(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	client := testClient(t, g, clock, ClientOptions{Receipts: true, Instance: "i_1", Drain: 2 * time.Second})
	l := listen(t, client, func(*Delivered) bool { return false })
	body := g.next().sse()
	body.send(deliveryFrame("evt_1", "dl_1"))
	d := l.next(t)
	// The delivery handed on and not settled is cancelled once the drain ran out.
	eventually(t, "the drain", func() bool { return clock.waiting() >= 3 })
	clock.advance(2 * time.Second)
	if err := l.end(t); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the cancel", func() bool { return d.Context().Err() != nil })
}

func TestAnEventReadWhileClosingIsNotHandedOn(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	client := testClient(t, g, clock, ClientOptions{Receipts: true, Instance: "i_1"})
	release := make(chan struct{})
	l := listen(t, client, func(d *Delivered) bool {
		<-release
		d.Ack()
		return true
	})
	body := g.next().sse()
	body.send(deliveryFrame("evt_1", "dl_1"))
	l.next(t)
	l.cancel()
	close(release)
	body.send(deliveryFrame("evt_2", "dl_2"))
	if err := l.end(t); err != nil {
		t.Fatal(err)
	}
	if len(l.got) != 0 {
		t.Fatal("handed on while closing")
	}
	posts := g.received()
	if len(posts) != 1 || posts[0].Messages[0].Receipts[0].Delivery != "dl_1" {
		t.Fatalf("%+v", posts)
	}
}

func TestARefusedReceiptsPostIsReported(t *testing.T) {
	g := newFakeGateway(t)
	g.postStatus = http.StatusUnauthorized
	var mu sync.Mutex
	var errs []error
	client := testClient(t, g, newFakeClock(), ClientOptions{
		Receipts: true, Instance: "i_1",
		OnError: func(err error) { mu.Lock(); errs = append(errs, err); mu.Unlock() },
	})
	l := listen(t, client, func(d *Delivered) bool {
		d.Nack(Nack{RetryNow: true})
		return true
	})
	g.next().sse().send(deliveryFrame("evt_1", "dl_1"))
	l.next(t)
	eventually(t, "the report", func() bool { mu.Lock(); defer mu.Unlock(); return len(errs) == 1 })
	l.cancel()
	l.end(t)
}

func TestAClientWithoutCallbacks(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	client := testClient(t, g, clock, ClientOptions{})
	l := listen(t, client, nil)
	body := g.next().sse()
	body.send(helloFrame)
	body.send("event: gap\ndata: {\"since\":\"evt_0\"}\n\n")
	body.send(eventFrame("evt_1"))
	l.next(t)
	body.close()
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(time.Second)
	g.next().refuse(http.StatusServiceUnavailable, "unavailable")
	l.cancel()
	l.end(t)
}
