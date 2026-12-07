package briefkasten

import (
	"context"
	"encoding/json"
	"sync"

	"github.com/coder/websocket"
)

// webSocketURL is the stream's WebSocket URL, resuming after the last event.
func (s *stream) webSocketURL() string {
	target := s.streamURL()
	if target.Scheme == "https" {
		target.Scheme = "wss"
	} else {
		target.Scheme = "ws"
	}
	if s.last != "" {
		query := target.Query()
		query.Set("since", s.last)
		target.RawQuery = query.Encode()
	}
	return target.String()
}

// websocket is one connection over a WebSocket (subprotocol briefkasten.v1, the token in the
// Authorization header): it hands each message's item to yield and says the text ping every
// ping interval. It answers whether yield stopped it, or the final refusal that ends the stream:
// a refused probe, or a close with 4400, 4403 or 4404.
func (s *stream) websocket(ctx context.Context, yield func(item) bool) (bool, error) {
	conn, _, err := websocket.Dial(ctx, s.webSocketURL(), &websocket.DialOptions{
		HTTPClient:   s.http,
		HTTPHeader:   s.header(),
		Subprotocols: []string{wsProtocol},
	})
	if err != nil {
		if ctx.Err() != nil {
			return false, nil
		}
		return false, s.probe(ctx, err)
	}
	conn.SetReadLimit(-1)
	s.wait = s.delay
	s.onOpen()
	stopPings := s.pings(ctx, conn)
	if s.receipts {
		s.onSender(func(message clientMessage) error {
			text, _ := json.Marshal(message)
			return conn.Write(ctx, websocket.MessageText, text)
		})
	}
	stopped := false
	var closed error
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			closed = err
			break
		}
		text := string(data)
		if kind != websocket.MessageText || text == wsPong {
			continue
		}
		if it, readable := decodeWs(text); readable && !yield(it) {
			stopped = true
			break
		}
	}
	stopPings()
	_ = conn.Close(websocket.StatusNormalClosure, "")
	if s.receipts {
		s.onSender(nil)
	}
	if stopped {
		return true, nil
	}
	switch websocket.CloseStatus(closed) {
	case wsClosedRefused:
		return false, newError(CodeReceiptsRequired, "the gateway refused the stream: the subscriber uses delivery receipts")
	case wsClosedSuspended:
		return false, newError(CodeTenantSuspended, "the gateway ended the stream: the tenant was suspended")
	case wsClosedDeleted:
		return false, newError(CodeNotFound, "the gateway ended the stream: the tenant was deleted")
	}
	return false, nil
}

// pings says the text ping every ping interval until stopped. Never a ping frame: on Cloudflare
// the text is answered without waking the gateway's Durable Object, a frame wakes it.
func (s *stream) pings(ctx context.Context, conn *websocket.Conn) (stop func()) {
	var mu sync.Mutex
	stopped := false
	var next func()
	var tick func()
	tick = func() {
		_ = conn.Write(ctx, websocket.MessageText, []byte(wsPing))
		mu.Lock()
		defer mu.Unlock()
		if !stopped {
			next = s.clock.afterFunc(s.ping, tick)
		}
	}
	mu.Lock()
	next = s.clock.afterFunc(s.ping, tick)
	mu.Unlock()
	return func() {
		mu.Lock()
		defer mu.Unlock()
		stopped = true
		next()
	}
}

// probe asks over HTTP why a WebSocket did not open: a refusal for good ends the stream, another
// refusal is reported. With auto, a gateway that serves the stream over HTTP is read over SSE
// from then on; otherwise the WebSocket's failure is reported.
func (s *stream) probe(ctx context.Context, failure error) error {
	response, err := s.http.Do(s.request(ctx))
	if err == nil {
		defer response.Body.Close()
		if !ok(response) {
			refusal := refusalOf(response)
			if final(response.StatusCode, refusal) {
				return refusal
			}
			s.onError(refusal)
			return nil
		}
		if s.transport == TransportAuto {
			s.using = TransportSSE
			return nil
		}
	}
	s.onError(failure)
	return nil
}
