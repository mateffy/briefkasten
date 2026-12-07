package briefkasten

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestSSEConnectsResumesAndBacksOff(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) { c.since = "evt_0" })
	r := runStream(s, 0)

	first := g.next()
	if first.request.Header.Get("Accept") != "text/event-stream" || first.request.Header.Get("Authorization") != "Bearer bk_sub_test" ||
		first.request.Header.Get("User-Agent") != userAgent || first.request.Header.Get("Last-Event-ID") != "evt_0" {
		t.Fatal(first.request.Header)
	}
	body := first.sse()
	body.send(": ping\n\n")
	body.send(eventFrame("evt_1"))
	body.send("event: gap\ndata: {\"since\":\"evt_1\"}\n\n")
	if it := r.next(t); it.kind != itemEvent || it.event.ID != "evt_1" {
		t.Fatalf("%+v", it)
	}
	if it := r.next(t); it.kind != itemGap {
		t.Fatalf("%+v", it)
	}
	body.close()

	// The reconnect waits the delay, then doubles it after each failure, up to the maximum.
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)
	g.next().refuse(http.StatusServiceUnavailable, "unavailable")
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(200 * time.Millisecond)
	second := g.next()
	if second.request.Header.Get("Last-Event-ID") != "evt_1" {
		t.Fatal(second.request.Header)
	}
	second.refuse(http.StatusTooManyRequests, "rate_limited")
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(399 * time.Millisecond)
	if len(g.attempts) != 0 {
		t.Fatal("came back early")
	}
	clock.advance(time.Millisecond)
	g.next().refuse(http.StatusInternalServerError, "bad_request")
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(400 * time.Millisecond)
	g.next().sse().close()
	// A successful open resets the delay.
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)
	g.next().refuse(http.StatusUnauthorized, "unauthorized")
	err := r.end(t)
	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Code != CodeUnauthorized || seen.errorCount() != 3 || seen.opened != 2 {
		t.Fatal(err, seen.errors)
	}
}

func TestReceiptsRequiredIsFinal(t *testing.T) {
	g := newFakeGateway(t)
	s, _ := newTestStream(g, newFakeClock(), nil)
	r := runStream(s, 0)
	g.next().refuse(http.StatusBadRequest, "receipts_required")
	var refusal *Error
	if err := r.end(t); !errors.As(err, &refusal) || refusal.Code != CodeReceiptsRequired {
		t.Fatal(err)
	}
}

func TestAnSSEConnectionThatFailsIsRetried(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) {
		c.url, _ = url.Parse("http://127.0.0.1:1" + streamPath)
	})
	r := runStream(s, 0)
	eventually(t, "the failure", func() bool { return seen.errorCount() == 1 })
	r.cancel()
	if err := r.end(t); err != nil {
		t.Fatal(err)
	}
}

func TestSSEStopsWhenTheReaderDoes(t *testing.T) {
	g := newFakeGateway(t)
	s, _ := newTestStream(g, newFakeClock(), nil)
	r := runStream(s, 1)
	body := g.next().sse()
	body.send(eventFrame("evt_1"))
	r.next(t)
	if err := r.end(t); err != nil {
		t.Fatal(err)
	}
}

func TestSSEPostsReceiptsForTheInstanceGivenOrNamed(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) { c.instance = "i_given" })
	r := runStream(s, 0)
	body := g.next().sse()
	eventually(t, "the sender", func() bool { return seen.lastSender() != nil })
	if err := seen.lastSender()(clientMessage{Type: "receipts", Receipts: []receipt{done("dl_1")}}); err != nil {
		t.Fatal(err)
	}
	posts := g.received()
	if len(posts) != 1 || posts[0].Instance != "i_given" || posts[0].Messages[0].Receipts[0].Delivery != "dl_1" {
		t.Fatalf("%+v", posts)
	}
	g.mu.Lock()
	g.postStatus = http.StatusUnauthorized
	g.mu.Unlock()
	var refusal *Error
	if err := seen.lastSender()(clientMessage{Type: "extend"}); !errors.As(err, &refusal) || refusal.Code != CodeUnauthorized {
		t.Fatal(err)
	}
	body.close()
	eventually(t, "the detach", func() bool { return seen.senderCount() == 2 && seen.lastSender() == nil })
	r.cancel()
	r.end(t)

	// Without an instance given, posting starts with the hello's, with receipts.
	named, seenNamed := newTestStream(g, clock, func(c *streamConfig) { c.receipts = true })
	r = runStream(named, 0)
	body = g.next().sse()
	body.send("event: hello\ndata: {" + hello + "}\n\n")
	body.send("event: hello\ndata: {" + hello + "}\n\n")
	r.next(t)
	r.next(t)
	if seenNamed.senderCount() != 1 || named.instance != "i_1" {
		t.Fatal("not posting once for the named instance")
	}
	r.cancel()
	r.end(t)
}

func TestReadSse(t *testing.T) {
	var got []item
	ended := readSse(strings.NewReader("\r\n"+eventFrame("evt_1")+"data: garbage\n\n"+eventFrame("evt_2")+"data: cut off"), func(it item) bool {
		got = append(got, it)
		return true
	})
	if !ended || len(got) != 2 || got[1].event.ID != "evt_2" {
		t.Fatal(ended, got)
	}
	stopped := readSse(strings.NewReader(eventFrame("evt_1")+eventFrame("evt_2")), func(item) bool { return false })
	if stopped {
		t.Fatal("not stopped")
	}
}
