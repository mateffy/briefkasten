package briefkasten

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestAWebSocketCarriesTheStream(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) {
		c.transport, c.receipts, c.since = TransportWebSocket, true, "evt_0"
	})
	r := runStream(s, 0)
	a := g.next()
	if !a.websocket() || a.request.Header.Get("Authorization") != "Bearer bk_sub_test" || a.request.Header.Get("User-Agent") != userAgent ||
		a.request.Header.Get("Sec-WebSocket-Protocol") != wsProtocol || a.request.URL.Query().Get("since") != "evt_0" ||
		a.request.URL.Query().Get("receipts") != "1" {
		t.Fatal(a.request.URL, a.request.Header)
	}
	peer := a.accept()
	peer.send(t, wsPong)
	_ = peer.conn.Write(context.Background(), websocket.MessageBinary, []byte(eventMessage("evt_x", "")))
	peer.send(t, "garbage")
	peer.send(t, eventMessage("evt_1", "dl_1"))
	if it := r.next(t); it.event.ID != "evt_1" || it.delivery.ID != "dl_1" {
		t.Fatalf("%+v", it)
	}
	// The text ping, every ping interval.
	eventually(t, "the ping timer", func() bool { return clock.waiting() >= 1 })
	clock.advance(30 * time.Second)
	if message := peer.next(t); message != wsPing {
		t.Fatal(message)
	}
	clock.advance(30 * time.Second)
	peer.next(t)
	// Receipts go as messages.
	eventually(t, "the sender", func() bool { return seen.lastSender() != nil })
	if err := seen.lastSender()(clientMessage{Type: "receipts", Receipts: []receipt{done("dl_1")}}); err != nil {
		t.Fatal(err)
	}
	if message := peer.next(t); !strings.Contains(message, `"delivery":"dl_1"`) {
		t.Fatal(message)
	}
	// A plain close is a drop: it reconnects, resuming after the last event.
	_ = peer.conn.Close(websocket.StatusNormalClosure, "")
	eventually(t, "the detach", func() bool { return seen.senderCount() == 2 })
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)
	again := g.next()
	if again.request.URL.Query().Get("since") != "evt_1" {
		t.Fatal(again.request.URL)
	}
	again.accept().conn.Close(wsClosedSuspended, "suspended")
	var refusal *Error
	if err := r.end(t); !errors.As(err, &refusal) || refusal.Code != CodeTenantSuspended {
		t.Fatal(err)
	}
}

func TestTheCloseCodesThatEndAWebSocketStream(t *testing.T) {
	for code, want := range map[websocket.StatusCode]ErrorCode{
		wsClosedRefused: CodeReceiptsRequired, wsClosedDeleted: CodeNotFound,
	} {
		g := newFakeGateway(t)
		s, _ := newTestStream(g, newFakeClock(), func(c *streamConfig) { c.transport = TransportWebSocket })
		r := runStream(s, 0)
		g.next().accept().conn.Close(code, "")
		var refusal *Error
		if err := r.end(t); !errors.As(err, &refusal) || refusal.Code != want {
			t.Fatal(code, err)
		}
	}
}

func TestAWebSocketStopsWhenTheReaderDoes(t *testing.T) {
	g := newFakeGateway(t)
	s, _ := newTestStream(g, newFakeClock(), func(c *streamConfig) { c.transport = TransportWebSocket })
	r := runStream(s, 1)
	peer := g.next().accept()
	peer.send(t, eventMessage("evt_1", ""))
	r.next(t)
	if err := r.end(t); err != nil {
		t.Fatal(err)
	}
	<-peer.closed
}

func TestAWebSocketThatDoesNotOpenIsProbed(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) { c.transport = TransportWebSocket })
	r := runStream(s, 0)

	// A refusal that is not final is reported, and retried as a WebSocket.
	g.next().refuse(http.StatusServiceUnavailable, "unavailable")
	probe := g.next()
	if probe.websocket() || probe.request.Header.Get("Accept") != "text/event-stream" {
		t.Fatal(probe.request.Header)
	}
	probe.refuse(http.StatusServiceUnavailable, "unavailable")
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)

	// An upgrade that fails with an ok probe is the WebSocket's failure, without auto.
	g.next().plain()
	g.next().plain()
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	var refusal *Error
	if seen.errorCount() != 2 || !errors.As(seen.errors[0], &refusal) || errors.As(seen.errors[1], &refusal) {
		t.Fatal(seen.errors)
	}
	clock.advance(200 * time.Millisecond)

	// A final refusal ends the stream.
	g.next().refuse(http.StatusForbidden, "tenant_suspended")
	g.next().refuse(http.StatusForbidden, "tenant_suspended")
	if err := r.end(t); !errors.As(err, &refusal) || refusal.Code != CodeTenantSuspended {
		t.Fatal(err)
	}
}

func TestAutoFallsBackToSSEForGood(t *testing.T) {
	g := newFakeGateway(t)
	clock := newFakeClock()
	s, seen := newTestStream(g, clock, func(c *streamConfig) { c.transport = TransportAuto })
	r := runStream(s, 0)
	g.next().plain()
	g.next().plain()
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)
	body := g.next()
	if body.websocket() {
		t.Fatal("a WebSocket again")
	}
	body.sse().close()
	eventually(t, "the backoff", func() bool { return clock.waiting() == 1 })
	clock.advance(100 * time.Millisecond)
	if g.next().websocket() || seen.errorCount() != 0 {
		t.Fatal("not SSE for good")
	}
	r.cancel()
	r.end(t)
}

func TestAProbeThatFailsReportsTheWebSocketsFailure(t *testing.T) {
	g := newFakeGateway(t)
	s, seen := newTestStream(g, newFakeClock(), func(c *streamConfig) {
		c.transport = TransportAuto
		c.url, _ = url.Parse("http://127.0.0.1:1" + streamPath)
	})
	r := runStream(s, 0)
	eventually(t, "the failure", func() bool { return seen.errorCount() == 1 })
	r.cancel()
	r.end(t)
	if s.using != TransportAuto {
		t.Fatal("fell back without a probe")
	}
}

func TestAWebSocketCancelledWhileItOpensIsQuiet(t *testing.T) {
	g := newFakeGateway(t)
	s, seen := newTestStream(g, newFakeClock(), func(c *streamConfig) { c.transport = TransportWebSocket })
	r := runStream(s, 0)
	g.next()
	r.cancel()
	if err := r.end(t); err != nil || seen.errorCount() != 0 {
		t.Fatal(err, seen.errors)
	}
}

func TestPingsStopWithTheConnection(t *testing.T) {
	clock := newFakeClock()
	s := &stream{streamConfig: streamConfig{clock: clock, ping: time.Second}}
	g := newFakeGateway(t)
	go func() {
		a := g.next()
		a.accept()
	}()
	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(g.server.URL, "http"), &websocket.DialOptions{Subprotocols: []string{wsProtocol}})
	if err != nil {
		t.Fatal(err)
	}
	stop := s.pings(context.Background(), conn)
	stop()
	clock.advance(time.Second)
	// A tick already running when it stopped sets no next one.
	s.pings(context.Background(), conn)()
	timer := clock.timers[len(clock.timers)-1]
	timer.run()
	if clock.waiting() != 0 {
		t.Fatal("a ping after the stop")
	}
	_ = conn.CloseNow()
}
