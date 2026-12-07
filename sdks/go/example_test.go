package briefkasten_test

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"time"

	"github.com/coder/websocket"
	briefkasten "github.com/mateffy/briefkasten/sdks/go"
	_ "modernc.org/sqlite"
)

// exampleEvent is the one event the examples' gateway sends.
const exampleEvent = `{"id":"evt_1","tenant":"t_1","project":"acme-shop","adapter":"github","source":"github",` +
	`"target":"acme/shop:pull:12","event":"pull_request.opened","at":"2026-12-07T10:00:00.000Z",` +
	`"body":{"pull_request":{"number":12,"title":"Faster checkout"}}}`

// exampleGateway is a stand-in for a briefkasten gateway: it sends one event over a WebSocket
// or SSE, and takes receipts.
func exampleGateway() *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost:
			w.WriteHeader(http.StatusNoContent)
		case r.Header.Get("Upgrade") != "":
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"briefkasten.v1"}})
			if err != nil {
				return
			}
			_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"event","event":`+exampleEvent+`}`))
			for {
				if _, _, err := conn.Read(r.Context()); err != nil {
					return
				}
			}
		default:
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "id: evt_1\nevent: event\ndata: %s\n\n", exampleEvent)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}
	}))
}

// An inbox runs the handlers whose pattern matches each event, until its context is done.
func ExampleConnect() {
	gateway := exampleGateway()
	defer gateway.Close()

	inbox, err := briefkasten.Connect(briefkasten.Options{
		URL:     gateway.URL, // e.g. https://briefkasten.example
		Token:   "bk_sub_example",
		Filters: []string{"github:pull_request.*"},
	})
	if err != nil {
		log.Fatal(err) // an *briefkasten.Error with Code "unauthorized" for an empty token
	}

	ctx, stop := context.WithCancel(context.Background())
	inbox.On("github:pull_request.opened", func(ctx context.Context, event *briefkasten.Event, c *briefkasten.Context) error {
		var body struct {
			PullRequest struct {
				Number int    `json:"number"`
				Title  string `json:"title"`
			} `json:"pull_request"`
		}
		if err := event.DecodeBody(&body); err != nil {
			return err // with receipts: failed, the error in the receipt
		}
		fmt.Printf("#%d opened: %s\n", body.PullRequest.Number, body.PullRequest.Title)
		stop()     // an app runs until SIGTERM instead
		return nil // with receipts: done
	})
	inbox.OnError(func(err error) { log.Printf("briefkasten: %v", err) })

	// Run blocks until ctx is done (nil) or the gateway refuses the stream for good.
	if err := inbox.Run(ctx); err != nil {
		log.Fatal(err)
	}
	// Output: #12 opened: Faster checkout
}

// The low-level stream yields each delivery; with receipts, the caller settles it.
func ExampleClient_Listen() {
	gateway := exampleGateway()
	defer gateway.Close()

	client, err := briefkasten.NewClient(briefkasten.ClientOptions{
		URL:      gateway.URL,
		Token:    "bk_sub_example",
		Receipts: true,
		OnGap:    func(since string) { log.Printf("missed events after %s", since) },
	})
	if err != nil {
		log.Fatal(err)
	}
	for delivered, err := range client.Listen(context.Background(), "github:*") {
		if err != nil {
			log.Fatal(err) // final; the others go to OnError
		}
		fmt.Println(delivered.Event.Source + ":" + delivered.Event.Event)
		delivered.Ack() // or delivered.Nack(briefkasten.Nack{RetryIn: 30 * time.Second, Err: err})
		break
	}
	// Output: github:pull_request.opened
}

// Idempotent runs work once per key across every instance that shares the store.
func ExampleIdempotent() {
	ctx := context.Background()
	store := briefkasten.MemoryIdempotency()
	charge := func(ctx context.Context) (string, error) { return "charged", nil }

	for range 2 {
		receipt, ran, err := briefkasten.Idempotent(ctx, "evt_1", store, charge, briefkasten.IdempotentOptions{Lock: 2 * time.Minute})
		fmt.Printf("%q %v %v\n", receipt, ran, err)
	}
	// Output:
	// "charged" true <nil>
	// "" false <nil>
}

// The store in a SQL database, shared by every instance: here SQLite, in production usually
// PostgreSQL.
func ExampleSQLIdempotency() {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	store := briefkasten.SQLIdempotency(db, briefkasten.SQLOptions{}) // table briefkasten_idempotency
	if err := store.CreateTable(context.Background()); err != nil {
		log.Fatal(err)
	}
	claim, _, err := store.Claim(context.Background(), "evt_1", time.Minute)
	fmt.Println(claim, err)
	// Output: claimed <nil>
}

// A pattern is a glob over source:event, or over the whole address.
func ExampleAddressPattern() {
	fmt.Println(briefkasten.AddressPattern("github:pull_request.*"))
	fmt.Println(briefkasten.AddressPattern("acme-shop:github:*:**"))
	// Output:
	// *:*:github:**:pull_request.*
	// acme-shop:github:*:**
}
