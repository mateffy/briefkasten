package briefkasten

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestTruncateBytesNeverCutsACharacter(t *testing.T) {
	if truncateBytes("short", 10) != "short" {
		t.Fatal("cut what fits")
	}
	cut := truncateBytes(strings.Repeat("€", 10), 7) // three bytes each
	if cut != "€€" || !utf8.ValidString(cut) {
		t.Fatal(cut)
	}
	if truncateBytes("€", 2) != "" {
		t.Fatal("kept half a character")
	}
}

func TestTrimError(t *testing.T) {
	trimmed := trimError(ReceiptError{
		Message: strings.Repeat("€", 200),
		Type:    strings.Repeat("T", 200),
		Stack:   strings.Repeat("s", 3000),
	})
	if trimmed.Message != strings.Repeat("€", 170) || trimmed.Type != strings.Repeat("T", 128) ||
		trimmed.Stack != strings.Repeat("s", 2048-510-128) {
		t.Fatalf("%d %d %d", len(trimmed.Message), len(trimmed.Type), len(trimmed.Stack))
	}
	if small := trimError(ReceiptError{Message: "x"}); small != (ReceiptError{Message: "x"}) {
		t.Fatalf("%+v", small)
	}
}

const hello = `"instance":"i_1","subscriber":"workers","mode":"one","receipts":{"timeoutMs":600,"errors":true,"retryMs":0},"prefetch":3`

func TestDecodeWs(t *testing.T) {
	it, ok := decodeWs(`{"type":"event","event":` + envelope + `}`)
	if !ok || it.kind != itemEvent || it.event.ID != "evt_1" || it.delivery != nil {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeWs(`{"type":"event","event":` + envelope + `,"delivery":{"id":"dl_1","attempt":2,"leaseMs":60000}}`)
	if !ok || *it.delivery != (DeliveryInfo{ID: "dl_1", Attempt: 2, Lease: time.Minute}) {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeWs(`{"type":"gap","since":"evt_9"}`)
	if !ok || it.kind != itemGap || it.since != "evt_9" {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeWs(`{"type":"hello",` + hello + `}`)
	want := Hello{Instance: "i_1", Subscriber: "workers", Mode: "one", Prefetch: 3,
		Receipts: &HelloReceipts{Timeout: 600 * time.Millisecond, Errors: true}}
	if !ok || it.kind != itemHello || it.hello.Instance != want.Instance || it.hello.Prefetch != 3 ||
		*it.hello.Receipts != *want.Receipts || it.hello.Mode != "one" || it.hello.Subscriber != "workers" {
		t.Fatalf("%+v", it.hello)
	}
	it, ok = decodeWs(`{"type":"revoke","delivery":"dl_1","reason":"expired"}`)
	if !ok || it.kind != itemRevoke || it.revoked != "dl_1" {
		t.Fatalf("%+v", it)
	}
	for _, unreadable := range []string{
		`garbage`,
		`{"type":"nope"}`,
		`{"type":"event","event":{}}`,
		`{"type":"event","event":` + envelope + `,"delivery":null}`,
		`{"type":"gap"}`,
		`{"type":"gap","since":5}`,
		`{"type":"revoke","delivery":"dl_1","reason":"bored"}`,
		`{"type":"revoke","reason":"settled"}`,
		`{"type":"hello"}`,
	} {
		if _, ok := decodeWs(unreadable); ok {
			t.Errorf("read %s", unreadable)
		}
	}
}

func TestDecodeHello(t *testing.T) {
	plain, ok := decodeHello([]byte(`{"instance":"i_1","subscriber":"s","mode":"all","receipts":null,"prefetch":null}`))
	if !ok || plain.Receipts != nil || plain.Prefetch != 0 || plain.Mode != "all" {
		t.Fatalf("%+v", plain)
	}
	for _, broken := range []string{
		`[]`,
		`{"instance":"not valid!","subscriber":"s","mode":"all","receipts":null,"prefetch":null}`,
		`{"subscriber":"s","mode":"all","receipts":null,"prefetch":null}`,
		`{"instance":"i_1","mode":"all","receipts":null,"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","receipts":null,"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"some","receipts":null,"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":null,"prefetch":0}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":{"timeoutMs":0,"errors":true,"retryMs":0},"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":{"timeoutMs":1,"errors":true,"retryMs":-1},"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":{"timeoutMs":1,"retryMs":0},"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":{"timeoutMs":1,"errors":true,"retryMs":null},"prefetch":null}`,
		`{"instance":"i_1","subscriber":"s","mode":"all","receipts":5,"prefetch":null}`,
	} {
		if _, ok := decodeHello([]byte(broken)); ok {
			t.Errorf("read %s", broken)
		}
	}
}

func TestDecodeDelivery(t *testing.T) {
	for _, broken := range []string{
		`5`,
		`{"attempt":1,"leaseMs":1}`,
		`{"id":"","attempt":1,"leaseMs":1}`,
		`{"id":"` + strings.Repeat("d", 65) + `","attempt":1,"leaseMs":1}`,
		`{"id":"dl","attempt":0,"leaseMs":1}`,
		`{"id":"dl","attempt":1.5,"leaseMs":1}`,
		`{"id":"dl","attempt":1,"leaseMs":0}`,
	} {
		if _, ok := decodeDelivery([]byte(broken)); ok {
			t.Errorf("read %s", broken)
		}
	}
}

func lines(frame string) []string { return strings.Split(frame, "\n") }

func TestDecodeSseFrame(t *testing.T) {
	it, ok := decodeSseFrame(lines("id: evt_1\nevent: event\ndata: " + envelope))
	if !ok || it.kind != itemEvent || it.event.ID != "evt_1" || it.delivery != nil {
		t.Fatalf("%+v", it)
	}
	// Data lines are joined with a line break, which JSON reads as space.
	it, ok = decodeSseFrame(lines("event: delivery\ndata: {\"event\":" + envelope + ",\ndata:\t\"delivery\":{\"id\":\"dl_1\",\"attempt\":1,\"leaseMs\":5}}"))
	if !ok || it.delivery.ID != "dl_1" || it.delivery.Lease != 5*time.Millisecond {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeSseFrame(lines(`event: gap` + "\n" + `data: {"since":"evt_3"}`))
	if !ok || it.kind != itemGap || it.since != "evt_3" {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeSseFrame(lines("event: hello\ndata: {" + hello + "}"))
	if !ok || it.kind != itemHello || it.hello.Instance != "i_1" {
		t.Fatalf("%+v", it)
	}
	it, ok = decodeSseFrame(lines(`event: revoke` + "\n" + `data: {"delivery":"dl_1","reason":"settled"}`))
	if !ok || it.kind != itemRevoke || it.revoked != "dl_1" {
		t.Fatalf("%+v", it)
	}
	for _, unreadable := range []string{
		": ping",
		"event: event",
		"data: garbage",
		"event: delivery\ndata: []",
		"event: delivery\ndata: {\"event\":" + envelope + "}",
		"event: hello\ndata: {}",
	} {
		if _, ok := decodeSseFrame(lines(unreadable)); ok {
			t.Errorf("read %q", unreadable)
		}
	}
}
