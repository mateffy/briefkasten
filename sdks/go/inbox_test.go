package briefkasten

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestConnectRefusesAnEmptyToken(t *testing.T) {
	var refusal *Error
	if _, err := Connect(Options{URL: "https://briefkasten.example"}); !errors.As(err, &refusal) ||
		refusal.Code != CodeUnauthorized || !strings.Contains(refusal.Message, "environment variable") {
		t.Fatal(err)
	}
}

func TestConnectReadsTheInstanceFromTheEnvironment(t *testing.T) {
	t.Setenv(instanceEnv, "i_env01")
	inbox, err := Connect(Options{URL: "https://briefkasten.example", Token: "bk_sub_test"})
	if err != nil || inbox.client.options.Instance != "i_env01" || inbox.client.options.Transport != TransportAuto ||
		inbox.logger != slog.Default() || inbox.concurrency != 1 {
		t.Fatal(err)
	}
	given, _ := Connect(Options{URL: "https://briefkasten.example", Token: "bk_sub_test", Instance: "i_given"})
	if given.client.options.Instance != "i_given" {
		t.Fatal(given.client.options.Instance)
	}
	t.Setenv(instanceEnv, "not valid!")
	var refusal *Error
	if _, err := Connect(Options{URL: "https://briefkasten.example", Token: "bk_sub_test"}); !errors.As(err, &refusal) || refusal.Code != CodeBadRequest {
		t.Fatal(err)
	}
}

func testInbox(t *testing.T, g *fakeGateway, clock clock, options Options) *Inbox {
	t.Helper()
	options.URL = g.server.URL
	options.Token = "bk_sub_test"
	options.HTTPClient = g.server.Client()
	options.clock = clock
	options.random = func() float64 { return 1 }
	if options.Transport == "" {
		options.Transport = TransportSSE
	}
	inbox, err := Connect(options)
	if err != nil {
		t.Fatal(err)
	}
	return inbox
}

// runInbox runs an inbox in the background; stop closes it and answers what Run answered.
func runInbox(inbox *Inbox) (stop func() error, ended chan error) {
	ctx, cancel := context.WithCancel(context.Background())
	ended = make(chan error, 1)
	go func() { ended <- inbox.Run(ctx) }()
	return func() error {
		cancel()
		select {
		case err := <-ended:
			return err
		case <-time.After(5 * time.Second):
			return errors.New("Run did not end")
		}
	}, ended
}

// journal is what handlers saw, in order.
type journal struct {
	mu    sync.Mutex
	lines []string
}

func (j *journal) add(line string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.lines = append(j.lines, line)
}

func (j *journal) String() string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return strings.Join(j.lines, " ")
}

func TestEveryMatchingHandlerRunsInOrderAndTheFirstFailureIsTheOutcome(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	var j journal
	inbox := testInbox(t, g, clock, Options{
		Receipts: true, Instance: "i_1",
		OnEvent: func(e *Event) { j.add("onEvent:" + e.ID) },
	})
	inbox.On("gh:pull_request.*", func(ctx context.Context, e *Event, c *Context) error {
		j.add("a")
		return &deployError{}
	})
	inbox.OnAny([]string{"nope:*", "*:github:gh:**:*"}, func(ctx context.Context, e *Event, c *Context) error {
		j.add("b")
		if c.Delivery.ID != "dl_1" || ctx.Err() != nil {
			t.Error("not its delivery")
		}
		return nil
	})
	inbox.On("gh:*", func(context.Context, *Event, *Context) error {
		j.add("c")
		panic("boom")
	})
	inbox.On("ci:*", func(context.Context, *Event, *Context) error {
		j.add("never")
		return nil
	})
	var errs journal
	inbox.OnError(func(err error) { errs.add(err.Error()) })
	stop, _ := runInbox(inbox)
	body := g.next().sse()
	body.send(deliveryFrame("evt_1", "dl_1"))
	eventually(t, "the handlers", func() bool { return strings.Contains(j.String(), "onEvent") })
	if j.String() != "a b c onEvent:evt_1" || errs.String() != "deploy failed panic: boom" {
		t.Fatal(j.String(), "/", errs.String())
	}
	clock.advance(time.Second)
	if err := stop(); err != nil {
		t.Fatal(err)
	}
	posts := g.received()
	if len(posts) != 1 {
		t.Fatalf("%+v", posts)
	}
	r := posts[0].Messages[0].Receipts[0]
	if r.Outcome != "failed" || r.Error.Type != "DeployError" {
		t.Fatalf("%+v", r)
	}
}

func TestAHandlerSettlesByHandAndLogs(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	inbox := testInbox(t, g, clock, Options{Receipts: true, Instance: "i_1"})
	inbox.On("*:*:*:**:*", func(ctx context.Context, e *Event, c *Context) error {
		c.Log("looking")
		if e.ID == "evt_1" {
			c.Ack()
		} else {
			c.Nack(Nack{RetryIn: time.Minute})
		}
		return errors.New("ignored")
	})
	var errs journal
	inbox.OnError(func(err error) { errs.add(err.Error()) })
	stop, _ := runInbox(inbox)
	body := g.next().sse()
	body.send(deliveryFrame("evt_1", "dl_1"))
	body.send(deliveryFrame("evt_2", "dl_2"))
	eventually(t, "the handlers", func() bool { return strings.Count(errs.String(), "ignored") == 2 })
	clock.advance(time.Second)
	if err := stop(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(errs.String(), "gh:pull_request.opened evt_1: looking") {
		t.Fatal(errs.String())
	}
	// The two ran at once: their receipts come in either order.
	byDelivery := map[string]receipt{}
	for _, r := range g.received()[0].Messages[0].Receipts {
		byDelivery[r.Delivery] = r
	}
	if byDelivery["dl_1"].Outcome != "done" || byDelivery["dl_2"].Outcome != "failed" || *byDelivery["dl_2"].RetryIn != 60 {
		t.Fatalf("%+v", byDelivery)
	}
}

func TestWithoutReceiptsEventsRunOneAtATime(t *testing.T) {
	g := newFakeGateway(t)
	inbox := testInbox(t, g, newFakeClock(), Options{})
	var mu sync.Mutex
	active, most := 0, 0
	var j journal
	inbox.On("*:*:*:**:*", func(_ context.Context, e *Event, c *Context) error {
		mu.Lock()
		active++
		most = max(most, active)
		mu.Unlock()
		time.Sleep(20 * time.Millisecond)
		c.Ack()
		j.add(e.ID)
		mu.Lock()
		active--
		mu.Unlock()
		return nil
	})
	stop, _ := runInbox(inbox)
	body := g.next().sse()
	for _, id := range []string{"evt_1", "evt_2", "evt_3"} {
		body.send(eventFrame(id))
	}
	eventually(t, "the events", func() bool { return j.String() == "evt_1 evt_2 evt_3" })
	if err := stop(); err != nil || most != 1 {
		t.Fatal(err, most)
	}
}

func TestWithReceiptsUpToTheConcurrencyRunAtOnce(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	inbox := testInbox(t, g, clock, Options{Receipts: true, Instance: "i_1", Concurrency: 2})
	release := make(chan struct{})
	var mu sync.Mutex
	active, most := 0, 0
	inbox.On("*:*:*:**:*", func(context.Context, *Event, *Context) error {
		mu.Lock()
		active++
		most = max(most, active)
		mu.Unlock()
		<-release
		mu.Lock()
		active--
		mu.Unlock()
		return nil
	})
	stop, _ := runInbox(inbox)
	body := g.next().sse()
	for _, id := range []string{"evt_1", "evt_2", "evt_3"} {
		body.send(deliveryFrame(id, "dl_"+id))
	}
	eventually(t, "two at once", func() bool { mu.Lock(); defer mu.Unlock(); return active == 2 })
	time.Sleep(20 * time.Millisecond)
	close(release)
	clock.advance(time.Second)
	if err := stop(); err != nil || most != 2 {
		t.Fatal(err, most)
	}
}

func TestRunEndsOnAFinalRefusalAndRunsOnce(t *testing.T) {
	g := newFakeGateway(t)
	var logged bytes.Buffer
	inbox := testInbox(t, g, newFakeClock(), Options{Logger: slog.New(slog.NewTextHandler(&logged, nil))})
	_, ended := runInbox(inbox)
	g.next().refuse(http.StatusUnauthorized, "unauthorized")
	var refusal *Error
	if err := <-ended; !errors.As(err, &refusal) || refusal.Code != CodeUnauthorized {
		t.Fatal(err)
	}
	// Without error handlers the final error goes to the logger.
	if !strings.Contains(logged.String(), "briefkasten: briefkasten: unauthorized") {
		t.Fatal(logged.String())
	}
	if err := inbox.Run(context.Background()); !errors.As(err, &refusal) || refusal.Code != CodeBadRequest {
		t.Fatal(err)
	}
}

func TestCmpOr(t *testing.T) {
	first, second := errors.New("first"), errors.New("second")
	if cmpOr(nil, second) != second || cmpOr(first, second) != first {
		t.Fatal("not the first")
	}
}
