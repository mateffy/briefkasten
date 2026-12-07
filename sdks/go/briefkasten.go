// Package briefkasten is the Go client of a briefkasten gateway (briefkasten cloud or a
// self-hosted one): an app connects out over a WebSocket (SSE when no WebSocket opens), receives
// the events it subscribed to, and answers each one with a receipt when its subscriber uses
// delivery receipts.
//
// It is a phone-out library, not a port of briefkasten: it does not verify webhooks, run
// adapters or serve anything. The gateway does all of that.
//
// There are two layers. [Connect] makes an [Inbox]: register handlers with [Inbox.On], then
// [Inbox.Run] it. Every handler whose pattern matches runs, in registration order; without
// receipts one event at a time, with receipts up to [Options.Concurrency] at once, each event
// answered done or failed by how its handlers ended. [NewClient] makes the low-level [Client],
// whose [Client.Listen] yields each delivery for the caller to settle.
//
// Both reconnect with a jittered, doubling backoff after any drop, resume after the last event
// they handed on, and end only on a final refusal (a refused token, a suspended or deleted
// tenant, receipts required), as an [*Error].
//
// The package keeps no global state. Its behaviour is the TypeScript client's, checked by the
// same conformance scenarios.
package briefkasten

const (
	// Version is this library's version, which every briefkasten package shares, in every language.
	Version = "0.4.0"
	// ProtocolVersion is the briefkasten stream protocol this library speaks, and whose
	// conformance scenarios it passes.
	ProtocolVersion = "1.1"
)

// userAgent is how this library names itself on every request.
const userAgent = "briefkasten-go/" + Version + " (protocol " + ProtocolVersion + ")"

// Transport is how the stream travels.
type Transport string

const (
	// TransportAuto opens a WebSocket and falls back to SSE for good when the gateway serves the
	// stream over HTTP but no WebSocket opens (a proxy that does not pass upgrades). The
	// default of [Connect].
	TransportAuto Transport = "auto"
	// TransportWebSocket only ever opens a WebSocket.
	TransportWebSocket Transport = "websocket"
	// TransportSSE reads the stream as server-sent events. The default of [NewClient].
	TransportSSE Transport = "sse"
)
