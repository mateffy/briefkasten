package briefkasten

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeGateway is an HTTP server a test answers request by request: each stream connection
// attempt waits in attempts for the test to refuse it or open it (SSE or a WebSocket); receipts
// POSTs are answered by postStatus and recorded.
type fakeGateway struct {
	t        *testing.T
	server   *httptest.Server
	attempts chan *attempt

	mu         sync.Mutex
	posts      []receiptsPost
	postStatus int
}

type attempt struct {
	request *http.Request
	respond chan func(http.ResponseWriter, *http.Request)
}

func newFakeGateway(t *testing.T) *fakeGateway {
	g := &fakeGateway{t: t, attempts: make(chan *attempt, 16), postStatus: http.StatusNoContent}
	g.server = httptest.NewServer(http.HandlerFunc(g.serve))
	t.Cleanup(g.server.Close)
	return g
}

func (g *fakeGateway) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var post receiptsPost
		_ = json.NewDecoder(r.Body).Decode(&post)
		g.mu.Lock()
		g.posts = append(g.posts, post)
		status := g.postStatus
		g.mu.Unlock()
		if status != http.StatusNoContent {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"error":{"code":"unauthorized","message":"no"}}`)
			return
		}
		w.WriteHeader(status)
		return
	}
	a := &attempt{request: r, respond: make(chan func(http.ResponseWriter, *http.Request))}
	g.attempts <- a
	select {
	case respond := <-a.respond:
		respond(w, r)
	case <-r.Context().Done():
	}
}

func (g *fakeGateway) received() []receiptsPost {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]receiptsPost(nil), g.posts...)
}

// next is the next connection attempt.
func (g *fakeGateway) next() *attempt {
	g.t.Helper()
	select {
	case a := <-g.attempts:
		return a
	case <-time.After(5 * time.Second):
		g.t.Fatal("no connection attempt")
		return nil
	}
}

func (a *attempt) websocket() bool { return a.request.Header.Get("Upgrade") != "" }

// refuse answers the attempt with an error body.
func (a *attempt) refuse(status int, code string) {
	a.respond <- func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, `{"error":{"code":%q,"message":"refused: %s"}}`, code, code)
	}
}

// plain answers a WebSocket upgrade (or a probe) with a plain, empty 200, as a proxy that drops
// upgrades does.
func (a *attempt) plain() {
	a.respond <- func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
	}
}

// sseStream is an open SSE answer the test writes frames to.
type sseStream struct {
	frames chan string
	end    chan struct{}
	gone   chan struct{}
}

func (a *attempt) sse() *sseStream {
	s := &sseStream{frames: make(chan string), end: make(chan struct{}), gone: make(chan struct{})}
	a.respond <- func(w http.ResponseWriter, r *http.Request) {
		defer close(s.gone)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		for {
			select {
			case frame := <-s.frames:
				_, _ = io.WriteString(w, frame)
				w.(http.Flusher).Flush()
			case <-s.end:
				return
			case <-r.Context().Done():
				return
			}
		}
	}
	return s
}

// send writes a frame, unless the answer already ended (the client went).
func (s *sseStream) send(frame string) {
	select {
	case s.frames <- frame:
	case <-s.gone:
	}
}
func (s *sseStream) close() { close(s.end) }

// wsPeer is an open WebSocket the test talks on.
type wsPeer struct {
	conn     *websocket.Conn
	messages chan string
	closed   chan struct{}
}

func (a *attempt) accept() *wsPeer {
	peers := make(chan *wsPeer)
	a.respond <- func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{wsProtocol}})
		if err != nil {
			close(peers)
			return
		}
		peer := &wsPeer{conn: conn, messages: make(chan string, 64), closed: make(chan struct{})}
		peers <- peer
		defer close(peer.closed)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			peer.messages <- string(data)
		}
	}
	return <-peers
}

func (p *wsPeer) send(t *testing.T, text string) {
	t.Helper()
	if err := p.conn.Write(context.Background(), websocket.MessageText, []byte(text)); err != nil {
		t.Fatal(err)
	}
}

func (p *wsPeer) next(t *testing.T) string {
	t.Helper()
	select {
	case message := <-p.messages:
		return message
	case <-time.After(5 * time.Second):
		t.Fatal("no message")
		return ""
	}
}

// seen records what a stream told its callbacks.
type seen struct {
	mu      sync.Mutex
	errors  []error
	opened  int
	senders []sender
}

func (s *seen) onError(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.errors = append(s.errors, err)
}

func (s *seen) errorCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.errors)
}

func (s *seen) senderCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.senders)
}

func (s *seen) lastSender() sender {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.senders) == 0 {
		return nil
	}
	return s.senders[len(s.senders)-1]
}

func newTestStream(g *fakeGateway, clock clock, change func(*streamConfig)) (*stream, *seen) {
	base, _ := url.Parse(g.server.URL + streamPath + "?filter=a")
	s := &seen{}
	config := streamConfig{
		url:       base,
		token:     "bk_sub_test",
		transport: TransportSSE,
		delay:     100 * time.Millisecond,
		maxDelay:  400 * time.Millisecond,
		random:    func() float64 { return 1 },
		clock:     clock,
		ping:      30 * time.Second,
		http:      g.server.Client(),
		onError:   s.onError,
		onOpen: func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.opened++
		},
		onSender: func(send sender) {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.senders = append(s.senders, send)
		},
	}
	if change != nil {
		change(&config)
	}
	return newStream(config), s
}

// running is a stream run in the background, its items in a channel.
type runningStream struct {
	items  chan item
	ended  chan error
	cancel context.CancelFunc
}

func runStream(s *stream, stopAfter int) *runningStream {
	ctx, cancel := context.WithCancel(context.Background())
	r := &runningStream{items: make(chan item, 64), ended: make(chan error, 1), cancel: cancel}
	count := 0
	go func() {
		r.ended <- s.run(ctx, func(it item) bool {
			r.items <- it
			count++
			return stopAfter == 0 || count < stopAfter
		})
	}()
	return r
}

func (r *runningStream) next(t *testing.T) item {
	t.Helper()
	select {
	case it := <-r.items:
		return it
	case <-time.After(5 * time.Second):
		t.Fatal("no item")
		return item{}
	}
}

func (r *runningStream) end(t *testing.T) error {
	t.Helper()
	select {
	case err := <-r.ended:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("the stream did not end")
		return nil
	}
}

func eventFrame(id string) string {
	return "id: " + id + "\nevent: event\ndata: " + strings.Replace(envelope, `"evt_1"`, `"`+id+`"`, 1) + "\n\n"
}

func eventMessage(id string, delivery string) string {
	message := `{"type":"event","event":` + strings.Replace(envelope, `"evt_1"`, `"`+id+`"`, 1)
	if delivery != "" {
		message += `,"delivery":{"id":"` + delivery + `","attempt":1,"leaseMs":60000}`
	}
	return message + "}"
}

func TestJittered(t *testing.T) {
	if jittered(time.Second, func() float64 { return 0 }) != 500*time.Millisecond ||
		jittered(time.Second, func() float64 { return 0.5 }) != 750*time.Millisecond {
		t.Fatal("not from half to all")
	}
}

func TestTheStreamURLCarriesTheDeliveryParameters(t *testing.T) {
	g := newFakeGateway(t)
	s, _ := newTestStream(g, newFakeClock(), func(c *streamConfig) {
		c.instance, c.receipts, c.prefetch = "i_1", true, 3
	})
	query := s.streamURL().Query()
	if query.Get("instance") != "i_1" || query.Get("receipts") != "1" || query.Get("prefetch") != "3" || query.Get("filter") != "a" {
		t.Fatal(query)
	}
	s.last = "evt_9"
	ws, _ := url.Parse(s.webSocketURL())
	if ws.Scheme != "ws" || ws.Query().Get("since") != "evt_9" {
		t.Fatal(ws)
	}
	s.url.Scheme = "https"
	if !strings.HasPrefix(s.webSocketURL(), "wss://") {
		t.Fatal(s.webSocketURL())
	}
}

func TestAStreamCancelledDoesNotReport(t *testing.T) {
	g := newFakeGateway(t)
	s, seen := newTestStream(g, newFakeClock(), nil)
	r := runStream(s, 0)
	g.next()
	r.cancel()
	if err := r.end(t); err != nil || seen.errorCount() != 0 {
		t.Fatal(err, seen.errors)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := s.run(ctx, nil); err != nil {
		t.Fatal(err)
	}
}

func TestAReceiptsPostThatCannotBeSentFails(t *testing.T) {
	g := newFakeGateway(t)
	s, _ := newTestStream(g, newFakeClock(), func(c *streamConfig) {
		c.url, _ = url.Parse("http://127.0.0.1:1" + streamPath)
	})
	if err := s.post(context.Background(), "i_1")(clientMessage{Type: "extend"}); err == nil {
		t.Fatal("sent")
	}
}
