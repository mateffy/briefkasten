package briefkasten

import (
	"bytes"
	"encoding/json"
)

// Event is the envelope of one event, as the gateway sends it to every subscriber it is routed
// to. Ids are stable: a client that sees one twice (at-least-once delivery) may drop the second.
// Fields the gateway adds beyond these are ignored.
type Event struct {
	// ID is gateway-generated and time-ordered; a client resumes after the last one it saw.
	ID string `json:"id"`
	// Tenant is whose event it is. A stream only ever carries one tenant's events.
	Tenant string `json:"tenant"`
	// Project is the project the receiving source belongs to.
	Project string `json:"project"`
	// Adapter is the adapter that verified and normalised the delivery, e.g. github.
	Adapter string `json:"adapter"`
	// Source is the source (one webhook sender) that received it.
	Source string `json:"source"`
	// Target is the adapter-defined address inside the source, e.g. octo/repo:pull:12.
	Target string `json:"target"`
	// Event is the adapter-defined event name, e.g. pull_request.
	Event string `json:"event"`
	// At is when the gateway accepted it (ISO 8601).
	At string `json:"at"`
	// Body is the adapter's normalised payload; empty when it has nothing to add. DecodeBody
	// reads it into a type of the app's.
	Body map[string]any `json:"body"`
	// Test is true for a sample sent with `briefkasten source test`, not a provider's.
	Test bool `json:"test,omitempty"`

	// raw is the body as it came, for DecodeBody.
	raw json.RawMessage
}

// Address is the address patterns match against: project:adapter:source:target:event.
func (e *Event) Address() string {
	return e.Project + ":" + e.Adapter + ":" + e.Source + ":" + e.Target + ":" + e.Event
}

// DecodeBody reads the body into v, as json.Unmarshal does.
func (e *Event) DecodeBody(v any) error {
	raw := e.raw
	if raw == nil {
		var err error
		if raw, err = json.Marshal(e.Body); err != nil {
			return err
		}
	}
	return json.Unmarshal(raw, v)
}

// wireEvent is an envelope as it travels: every field is checked for being there.
type wireEvent struct {
	ID      *string         `json:"id"`
	Tenant  *string         `json:"tenant"`
	Project *string         `json:"project"`
	Adapter *string         `json:"adapter"`
	Source  *string         `json:"source"`
	Target  *string         `json:"target"`
	Event   *string         `json:"event"`
	At      *string         `json:"at"`
	Body    json.RawMessage `json:"body"`
	Test    *bool           `json:"test"`
}

// decodeEvent reads an envelope; false for one that is not (a missing or empty field, a body
// that is not an object).
func decodeEvent(raw json.RawMessage) (*Event, bool) {
	var wire wireEvent
	if json.Unmarshal(raw, &wire) != nil {
		return nil, false
	}
	for _, field := range []*string{wire.ID, wire.Tenant, wire.Project, wire.Adapter, wire.Source, wire.Target, wire.Event} {
		if field == nil || *field == "" {
			return nil, false
		}
	}
	var body map[string]any
	if wire.At == nil || !bytes.HasPrefix(bytes.TrimSpace(wire.Body), []byte("{")) ||
		json.Unmarshal(wire.Body, &body) != nil {
		return nil, false
	}
	return &Event{
		ID:      *wire.ID,
		Tenant:  *wire.Tenant,
		Project: *wire.Project,
		Adapter: *wire.Adapter,
		Source:  *wire.Source,
		Target:  *wire.Target,
		Event:   *wire.Event,
		At:      *wire.At,
		Body:    body,
		Test:    wire.Test != nil && *wire.Test,
		raw:     wire.Body,
	}, true
}
