package briefkasten

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// The stream's wire protocol (docs/briefkasten-protocol.md): its path, the WebSocket's
// subprotocol and keep-alive, the close codes that end a stream, and the receipts' limits.
const (
	streamPath     = "/api/v1/stream"
	receiptsSuffix = "/receipts"
	wsProtocol     = "briefkasten.v1"
	wsPing         = "ping"
	wsPong         = "pong"
	// wsClosedRefused is a stream refused in place because the subscriber uses receipts.
	wsClosedRefused = 4400
	// wsClosedSuspended and wsClosedDeleted end a stream whose tenant was suspended or deleted.
	wsClosedSuspended = 4403
	wsClosedDeleted   = 4404
	// maxBatch is the most receipts or extends in one message.
	maxBatch        = 100
	maxErrorBytes   = 2048
	maxMessageBytes = 512
	maxTypeBytes    = 128
	// instanceEnv names this process's instance of a subscriber.
	instanceEnv = "BRIEFKASTEN_INSTANCE"
)

// instanceID is what an instance id may be.
var instanceID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// DeliveryInfo is what one event's delivery is, with receipts: its id (the receipt names it),
// its attempt and its lease.
type DeliveryInfo struct {
	ID      string
	Attempt int
	Lease   time.Duration
}

// Hello is what the gateway expects of a connection: sent first to a subscriber in mode one or
// with receipts.
type Hello struct {
	// Instance is the connection's instance id, the one given or the one the gateway named.
	Instance   string
	Subscriber string
	// Mode is "all" (every instance gets every event) or "one" (one instance of the group).
	Mode string
	// Receipts is the subscriber's receipts policy; nil without receipts.
	Receipts *HelloReceipts
	// Prefetch is how many events an instance holds at once; 0 when the subscriber sets none.
	Prefetch int
}

// HelloReceipts is a subscriber's receipts policy.
type HelloReceipts struct {
	// Timeout is how long a delivery's lease lasts without an extend.
	Timeout time.Duration
	// Errors is whether a failed receipt may carry its error.
	Errors bool
	// Retry is the wait before a failed event's first retry.
	Retry time.Duration
}

// ReceiptError is what a failed receipt reports, trimmed to 2048 UTF-8 bytes: the message to
// 512, the type to 128, the stack to what is left.
type ReceiptError struct {
	Message string `json:"message"`
	Type    string `json:"type,omitempty"`
	Stack   string `json:"stack,omitempty"`
}

// receipt is one event's outcome.
type receipt struct {
	Delivery   string        `json:"delivery"`
	Outcome    string        `json:"outcome"`
	DurationMs int64         `json:"durationMs"`
	RetryIn    *int64        `json:"retryIn,omitempty"`
	Error      *ReceiptError `json:"error,omitempty"`
}

// extension keeps a delivery's lease.
type extension struct {
	Delivery string `json:"delivery"`
}

// clientMessage is what a client sends: receipts in one message, extends in another.
type clientMessage struct {
	Type       string      `json:"type"`
	Receipts   []receipt   `json:"receipts,omitempty"`
	Deliveries []extension `json:"deliveries,omitempty"`
}

// receiptsPost is the body of a receipts POST, for a client on SSE.
type receiptsPost struct {
	Instance string          `json:"instance"`
	Messages []clientMessage `json:"messages"`
}

// truncateBytes cuts text to at most max UTF-8 bytes, never inside a character.
func truncateBytes(text string, max int) string {
	if len(text) <= max {
		return text
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// trimError cuts an error to 2048 bytes; an empty stack is left out.
func trimError(e ReceiptError) ReceiptError {
	message := truncateBytes(e.Message, maxMessageBytes)
	kind := truncateBytes(e.Type, maxTypeBytes)
	return ReceiptError{
		Message: message,
		Type:    kind,
		Stack:   truncateBytes(e.Stack, maxErrorBytes-len(message)-len(kind)),
	}
}

type itemKind int

const (
	itemEvent itemKind = iota
	itemGap
	itemHello
	itemRevoke
)

// item is one thing a stream carries.
type item struct {
	kind     itemKind
	event    *Event
	delivery *DeliveryInfo
	since    string
	hello    *Hello
	// revoked is the delivery a revoke takes back.
	revoked string
}

// whole reads a whole number of at least min from a JSON value.
func whole(raw json.RawMessage, min int64) (int64, bool) {
	var n int64
	if string(raw) == "null" || json.Unmarshal(raw, &n) != nil || n < min {
		return 0, false
	}
	return n, true
}

func decodeDelivery(raw json.RawMessage) (*DeliveryInfo, bool) {
	var wire struct {
		ID      *string         `json:"id"`
		Attempt json.RawMessage `json:"attempt"`
		LeaseMs json.RawMessage `json:"leaseMs"`
	}
	if json.Unmarshal(raw, &wire) != nil || wire.ID == nil || *wire.ID == "" || len(*wire.ID) > 64 {
		return nil, false
	}
	attempt, ok := whole(wire.Attempt, 1)
	lease, leaseOK := whole(wire.LeaseMs, 1)
	if !ok || !leaseOK {
		return nil, false
	}
	return &DeliveryInfo{ID: *wire.ID, Attempt: int(attempt), Lease: time.Duration(lease) * time.Millisecond}, true
}

func decodeHello(raw json.RawMessage) (*Hello, bool) {
	var wire struct {
		Instance   *string         `json:"instance"`
		Subscriber *string         `json:"subscriber"`
		Mode       *string         `json:"mode"`
		Receipts   json.RawMessage `json:"receipts"`
		Prefetch   json.RawMessage `json:"prefetch"`
	}
	if json.Unmarshal(raw, &wire) != nil || wire.Instance == nil || !instanceID.MatchString(*wire.Instance) ||
		wire.Subscriber == nil || wire.Mode == nil || (*wire.Mode != "all" && *wire.Mode != "one") ||
		wire.Receipts == nil || wire.Prefetch == nil {
		return nil, false
	}
	hello := &Hello{Instance: *wire.Instance, Subscriber: *wire.Subscriber, Mode: *wire.Mode}
	if string(wire.Receipts) != "null" {
		var policy struct {
			TimeoutMs json.RawMessage `json:"timeoutMs"`
			Errors    *bool           `json:"errors"`
			RetryMs   json.RawMessage `json:"retryMs"`
		}
		_ = json.Unmarshal(wire.Receipts, &policy)
		timeout, ok := whole(policy.TimeoutMs, 1)
		retry, retryOK := whole(policy.RetryMs, 0)
		if !ok || !retryOK || policy.Errors == nil {
			return nil, false
		}
		hello.Receipts = &HelloReceipts{
			Timeout: time.Duration(timeout) * time.Millisecond,
			Errors:  *policy.Errors,
			Retry:   time.Duration(retry) * time.Millisecond,
		}
	}
	if string(wire.Prefetch) != "null" {
		prefetch, ok := whole(wire.Prefetch, 1)
		if !ok {
			return nil, false
		}
		hello.Prefetch = int(prefetch)
	}
	return hello, true
}

func decodeGap(raw json.RawMessage) (item, bool) {
	var gap struct {
		Since *string `json:"since"`
	}
	if json.Unmarshal(raw, &gap) != nil || gap.Since == nil {
		return item{}, false
	}
	return item{kind: itemGap, since: *gap.Since}, true
}

func decodeRevoke(raw json.RawMessage) (item, bool) {
	var revoke struct {
		Delivery *string `json:"delivery"`
		Reason   *string `json:"reason"`
	}
	if json.Unmarshal(raw, &revoke) != nil || revoke.Delivery == nil || revoke.Reason == nil ||
		(*revoke.Reason != "expired" && *revoke.Reason != "settled") {
		return item{}, false
	}
	return item{kind: itemRevoke, revoked: *revoke.Delivery}, true
}

// decodeEventItem reads an event with its delivery, when it has one (or must).
func decodeEventItem(rawEvent, rawDelivery json.RawMessage, needsDelivery bool) (item, bool) {
	event, ok := decodeEvent(rawEvent)
	if !ok {
		return item{}, false
	}
	if rawDelivery == nil && !needsDelivery {
		return item{kind: itemEvent, event: event}, true
	}
	delivery, ok := decodeDelivery(rawDelivery)
	if !ok {
		return item{}, false
	}
	return item{kind: itemEvent, event: event, delivery: delivery}, true
}

// decodeWs reads one WebSocket message; false for anything else (an unknown or unreadable one).
func decodeWs(text string) (item, bool) {
	raw := json.RawMessage(text)
	var message struct {
		Type     string          `json:"type"`
		Event    json.RawMessage `json:"event"`
		Delivery json.RawMessage `json:"delivery"`
	}
	if json.Unmarshal(raw, &message) != nil {
		return item{}, false
	}
	switch message.Type {
	case "event":
		return decodeEventItem(message.Event, message.Delivery, false)
	case "gap":
		return decodeGap(raw)
	case "hello":
		hello, ok := decodeHello(raw)
		return item{kind: itemHello, hello: hello}, ok
	case "revoke":
		return decodeRevoke(raw)
	}
	return item{}, false
}

// decodeSseFrame reads one SSE frame (its lines, without the blank one); false for a comment
// and for anything unreadable.
func decodeSseFrame(lines []string) (item, bool) {
	var data []string
	named := map[string]bool{}
	for _, line := range lines {
		if rest, ok := strings.CutPrefix(line, "data:"); ok {
			data = append(data, strings.TrimLeftFunc(rest, unicode.IsSpace))
		}
		named[line] = true
	}
	joined := json.RawMessage(strings.Join(data, "\n"))
	if len(joined) == 0 {
		return item{}, false
	}
	switch {
	case named["event: gap"]:
		return decodeGap(joined)
	case named["event: hello"]:
		hello, ok := decodeHello(joined)
		return item{kind: itemHello, hello: hello}, ok
	case named["event: revoke"]:
		return decodeRevoke(joined)
	case named["event: delivery"]:
		var delivered struct {
			Event    json.RawMessage `json:"event"`
			Delivery json.RawMessage `json:"delivery"`
		}
		if json.Unmarshal(joined, &delivered) != nil {
			return item{}, false
		}
		return decodeEventItem(delivered.Event, delivered.Delivery, true)
	}
	return decodeEventItem(joined, nil, false)
}
