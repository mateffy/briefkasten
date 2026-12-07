package briefkasten

import (
	"encoding/json"
	"strings"
	"testing"
)

const envelope = `{"id":"evt_1","tenant":"t_1","project":"acme-shop","adapter":"github","source":"gh",` +
	`"target":"acme/shop:pull:12","event":"pull_request.opened","at":"2026-12-03T10:00:00.000Z",` +
	`"body":{"pull_request":{"number":12}},"sizeBytes":120,"verification":"ok","held":false,"deliveries":[],"latencyMs":3}`

func TestAnEnvelopeIsReadAndUnknownFieldsIgnored(t *testing.T) {
	event, ok := decodeEvent(json.RawMessage(envelope))
	if !ok || event.ID != "evt_1" || event.Tenant != "t_1" || event.Project != "acme-shop" || event.Adapter != "github" ||
		event.Source != "gh" || event.Target != "acme/shop:pull:12" || event.Event != "pull_request.opened" ||
		event.At != "2026-12-03T10:00:00.000Z" || event.Test {
		t.Fatalf("%+v", event)
	}
	if event.Address() != "acme-shop:github:gh:acme/shop:pull:12:pull_request.opened" {
		t.Fatal(event.Address())
	}
	var body struct {
		PullRequest struct {
			Number int `json:"number"`
		} `json:"pull_request"`
	}
	if err := event.DecodeBody(&body); err != nil || body.PullRequest.Number != 12 {
		t.Fatal(err, body)
	}
}

func TestATestEventSaysSo(t *testing.T) {
	event, ok := decodeEvent(json.RawMessage(strings.Replace(envelope, `"body"`, `"test":true,"body"`, 1)))
	if !ok || !event.Test {
		t.Fatal("not a test event")
	}
}

func TestAnEnvelopeThatIsNotOneIsRefused(t *testing.T) {
	for _, broken := range []string{
		`[]`,
		strings.Replace(envelope, `"id":"evt_1"`, `"id":""`, 1),
		strings.Replace(envelope, `"tenant":"t_1",`, ``, 1),
		strings.Replace(envelope, `"event":"pull_request.opened"`, `"event":5`, 1),
		strings.Replace(envelope, `"at":"2026-12-03T10:00:00.000Z",`, ``, 1),
		strings.Replace(envelope, `"body":{"pull_request":{"number":12}}`, `"body":[]`, 1),
		strings.Replace(envelope, `"body":{"pull_request":{"number":12}}`, `"body":null`, 1),
		strings.Replace(envelope, `,"body":{"pull_request":{"number":12}}`, ``, 1),
	} {
		if _, ok := decodeEvent(json.RawMessage(broken)); ok {
			t.Errorf("read %s", broken)
		}
	}
}

func TestDecodeBodyOfAnEventMadeByHand(t *testing.T) {
	event := &Event{Body: map[string]any{"n": 3}}
	var body struct{ N int }
	if err := event.DecodeBody(&body); err != nil || body.N != 3 {
		t.Fatal(err, body)
	}
	broken := &Event{Body: map[string]any{"f": func() {}}}
	if err := broken.DecodeBody(&body); err == nil {
		t.Fatal("a body that cannot be JSON decoded")
	}
}
