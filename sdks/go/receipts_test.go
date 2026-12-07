package briefkasten

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// wire records what a connection was given to send.
type wire struct {
	mu       sync.Mutex
	messages []clientMessage
	fail     error
}

func (w *wire) send(message clientMessage) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fail != nil {
		return w.fail
	}
	w.messages = append(w.messages, message)
	return nil
}

func (w *wire) sent() []clientMessage {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]clientMessage(nil), w.messages...)
}

func done(delivery string) receipt { return receipt{Delivery: delivery, Outcome: "done"} }

func newOutbox(clock clock) (*outbox, *[]error) {
	var errs []error
	return &outbox{clock: clock, onError: func(err error) { errs = append(errs, err) }}, &errs
}

func TestTheOutboxFlushesEverySecond(t *testing.T) {
	clock := newFakeClock()
	o, _ := newOutbox(clock)
	w := &wire{}
	o.attach(w.send)
	o.receipt(done("dl_1"), false)
	o.receipt(done("dl_2"), false)
	clock.advance(999 * time.Millisecond)
	if len(w.sent()) != 0 || o.pending() != 2 {
		t.Fatal("flushed early")
	}
	clock.advance(time.Millisecond)
	sent := w.sent()
	if len(sent) != 1 || len(sent[0].Receipts) != 2 || o.pending() != 0 || o.sent != 1 {
		t.Fatalf("%+v", sent)
	}
}

func TestTheOutboxFlushesAt50(t *testing.T) {
	clock := newFakeClock()
	o, _ := newOutbox(clock)
	w := &wire{}
	o.attach(w.send)
	for index := range 50 {
		o.receipt(done(fmt.Sprint("dl_", index)), false)
	}
	if sent := w.sent(); len(sent) != 1 || len(sent[0].Receipts) != 50 {
		t.Fatalf("%d messages", len(sent))
	}
	// The flush stopped the timer.
	if clock.waiting() != 0 {
		t.Fatal("a timer is left")
	}
}

func TestAnUrgentReceiptGoesAtOnce(t *testing.T) {
	o, _ := newOutbox(newFakeClock())
	w := &wire{}
	o.attach(w.send)
	o.receipt(receipt{Delivery: "dl_1", Outcome: "failed"}, true)
	if len(w.sent()) != 1 {
		t.Fatal("not sent")
	}
}

func TestOwedReceiptsGoInBatchesOf100WhenAConnectionOpens(t *testing.T) {
	clock := newFakeClock()
	o, _ := newOutbox(clock)
	for index := range 250 {
		o.receipts = append(o.receipts, done(fmt.Sprint("dl_", index)))
	}
	o.extend(extension{Delivery: "dl_x"})
	w := &wire{}
	o.attach(w.send)
	sent := w.sent()
	if len(sent) != 4 || len(sent[0].Receipts) != 100 || len(sent[1].Receipts) != 100 ||
		len(sent[2].Receipts) != 50 || sent[3].Type != "extend" || sent[3].Deliveries[0].Delivery != "dl_x" {
		t.Fatalf("%d messages", len(sent))
	}
}

func TestTheOutboxKeepsAtMost1000(t *testing.T) {
	o, _ := newOutbox(newFakeClock())
	for index := range outboxLimit + 1 {
		o.receipt(done(fmt.Sprint("dl_", index)), false)
	}
	if o.pending() != outboxLimit || o.receipts[0].Delivery != "dl_1" {
		t.Fatalf("%d, %s", o.pending(), o.receipts[0].Delivery)
	}
}

func TestExtendsOfOneDeliveryAreOne(t *testing.T) {
	o, _ := newOutbox(newFakeClock())
	o.extend(extension{Delivery: "dl_1"})
	o.extend(extension{Delivery: "dl_2"})
	o.extend(extension{Delivery: "dl_1"})
	w := &wire{}
	o.attach(w.send)
	sent := w.sent()
	if len(sent) != 1 || len(sent[0].Deliveries) != 2 || sent[0].Deliveries[0].Delivery != "dl_2" {
		t.Fatalf("%+v", sent)
	}
}

func TestAFailedSendKeepsWhatIsOwed(t *testing.T) {
	clock := newFakeClock()
	o, errs := newOutbox(clock)
	refused := errors.New("refused")
	w := &wire{fail: refused}
	o.attach(w.send)
	o.receipt(done("dl_1"), true)
	if o.pending() != 1 || len(*errs) != 1 || (*errs)[0] != refused {
		t.Fatal("not kept", *errs)
	}
	// Detached: the next flush sends nothing until a connection opens.
	o.receipt(done("dl_2"), true)
	if len(*errs) != 1 {
		t.Fatal("sent without a connection")
	}
	o.extend(extension{Delivery: "dl_3"})
	other := &wire{}
	o.attach(other.send)
	if sent := other.sent(); len(sent) != 2 || len(sent[0].Receipts) != 2 {
		t.Fatalf("%+v", sent)
	}
	o.detach()
	o.receipt(done("dl_4"), true)
	if o.pending() != 1 {
		t.Fatal("sent after detach")
	}
	o.attach((&wire{fail: refused}).send)
	o.extend(extension{Delivery: "dl_5"})
	o.receipts = nil
	o.attach((&wire{fail: refused}).send)
	if len(o.extensions) != 1 || len(*errs) != 3 {
		t.Fatal("the extension is not kept", len(*errs))
	}
}

func TestWhatIsQueuedDuringASendWaitsForItsOwnFlush(t *testing.T) {
	clock := newFakeClock()
	o, _ := newOutbox(clock)
	var sent []clientMessage
	o.attach(func(message clientMessage) error {
		sent = append(sent, message)
		if len(sent) == 1 {
			o.mu.Lock()
			o.receipts = append(o.receipts, done("dl_2"))
			o.mu.Unlock()
		}
		return nil
	})
	o.receipt(done("dl_1"), true)
	if len(sent) != 1 || o.pending() != 1 {
		t.Fatal("sent at once", len(sent))
	}
}

func newTestTracker(clock clock) (*tracker, *wire, *[]error) {
	var errs []error
	tr := newTracker(clock, nil, 0, func(err error) { errs = append(errs, err) })
	w := &wire{}
	tr.outbox.attach(w.send)
	return tr, w, &errs
}

func ev(id string) *Event {
	return &Event{ID: id, Project: "p", Adapter: "a", Source: "ci", Target: "t", Event: "deploy.started"}
}

func delivery(id string) *DeliveryInfo {
	return &DeliveryInfo{ID: id, Attempt: 1, Lease: 60 * time.Second}
}

func policy(timeout, retry time.Duration, errs bool) *Hello {
	return &Hello{Instance: "i_1", Mode: "one", Receipts: &HelloReceipts{Timeout: timeout, Errors: errs, Retry: retry}}
}

func receipts(w *wire) []receipt {
	var all []receipt
	for _, message := range w.sent() {
		all = append(all, message.Receipts...)
	}
	return all
}

func TestWithoutADeliveryAckAndNackDoNothing(t *testing.T) {
	tr, w, _ := newTestTracker(newFakeClock())
	closing, cancel := context.WithCancel(context.Background())
	d := tr.track(ev("evt_1"), nil, closing)
	d.Ack()
	d.Nack(Nack{Err: errors.New("x")})
	if d.Settled() || d.Delivery != nil || tr.holding() != 0 || len(w.sent()) != 0 {
		t.Fatal("settled without receipts")
	}
	cancel()
	if d.Context().Err() == nil {
		t.Fatal("not cancelled by the close")
	}
}

func TestAnAckIsADoneReceiptWithItsDuration(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	if tr.holding() != 1 {
		t.Fatal("not held")
	}
	clock.advance(250 * time.Millisecond)
	d.Ack()
	d.Ack()
	d.Nack(Nack{})
	if !d.Settled() || tr.holding() != 0 {
		t.Fatal("not settled")
	}
	clock.advance(time.Second)
	got := receipts(w)
	if len(got) != 1 || got[0].Outcome != "done" || got[0].DurationMs != 250 || got[0].Error != nil {
		t.Fatalf("%+v", got)
	}
}

func TestAFailureWaitsForTheFlushWhenTheRetryIsLater(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.greet(policy(time.Minute, 10*time.Second, true))
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Nack(Nack{Err: errors.New("boom")})
	if len(w.sent()) != 0 {
		t.Fatal("sent at once")
	}
	clock.advance(time.Second)
	got := receipts(w)
	if len(got) != 1 || got[0].Outcome != "failed" || got[0].Error.Message != "boom" ||
		got[0].Error.Type != "*errors.errorString" || got[0].RetryIn != nil {
		t.Fatalf("%+v", got[0])
	}
}

func TestAFailureRetriedSoonGoesAtOnce(t *testing.T) {
	tr, w, _ := newTestTracker(newFakeClock())
	// No hello: the retry wait is 0.
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Nack(Nack{})
	got := receipts(w)
	if len(got) != 1 || got[0].Error != nil {
		t.Fatalf("%+v", got)
	}
}

func TestRetryInIsSentAndDecidesTheWait(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.greet(policy(time.Minute, 0, true))
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Nack(Nack{RetryIn: 119500 * time.Millisecond})
	if len(w.sent()) != 0 {
		t.Fatal("a retry in two minutes went at once")
	}
	tr.track(ev("evt_2"), delivery("dl_2"), context.Background()).Nack(Nack{RetryNow: true})
	got := receipts(w)
	if len(got) != 2 || *got[0].RetryIn != 120 || *got[1].RetryIn != 0 {
		t.Fatalf("%+v", got)
	}
}

func TestErrorsOffLeavesTheErrorOut(t *testing.T) {
	tr, w, _ := newTestTracker(newFakeClock())
	tr.greet(policy(time.Minute, 0, false))
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Nack(Nack{Err: errors.New("secret")})
	if got := receipts(w); got[0].Error != nil {
		t.Fatalf("%+v", got[0].Error)
	}
}

func TestRedactErrorReplacesTheErrorAndIsTrimmed(t *testing.T) {
	tr := newTracker(newFakeClock(), func(error) ReceiptError {
		return ReceiptError{Message: "redacted", Type: strings.Repeat("R", 200)}
	}, 0, func(error) {})
	w := &wire{}
	tr.outbox.attach(w.send)
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Nack(Nack{Err: errors.New("secret")})
	if got := receipts(w); got[0].Error.Message != "redacted" || len(got[0].Error.Type) != 128 {
		t.Fatalf("%+v", got[0].Error)
	}
}

type deployError struct{}

func (deployError) Error() string     { return "deploy failed" }
func (deployError) ErrorType() string { return "DeployError" }

func TestErrorOf(t *testing.T) {
	if got := errorOf(fmt.Errorf("wrapped: %w", deployError{})); got != (ReceiptError{Message: "wrapped: deploy failed", Type: "DeployError"}) {
		t.Fatalf("%+v", got)
	}
	failure := &ReceiptFailure{Message: "x", Receipt: ReceiptError{Message: "exit 2", Type: "exit", Stack: "tail"}}
	if got := errorOf(fmt.Errorf("run: %w", failure)); got != failure.Receipt {
		t.Fatalf("%+v", got)
	}
}

func TestAHeartbeatAfterHalfTheTimeoutThenEveryHalf(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.greet(policy(600*time.Millisecond, 0, true))
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	clock.advance(299 * time.Millisecond)
	if len(w.sent()) != 0 {
		t.Fatal("extended early")
	}
	clock.advance(time.Millisecond)
	clock.advance(300 * time.Millisecond)
	sent := w.sent()
	if len(sent) != 2 || sent[0].Type != "extend" || sent[1].Deliveries[0].Delivery != "dl_1" {
		t.Fatalf("%+v", sent)
	}
	d.Ack()
	clock.advance(10 * time.Second)
	if got := w.sent(); len(got) != 3 || got[2].Type != "receipts" {
		t.Fatalf("%+v", got)
	}
}

func TestTheLeaseIsTheTimeoutWithoutAHello(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.track(ev("evt_1"), &DeliveryInfo{ID: "dl_1", Attempt: 1, Lease: time.Second}, context.Background())
	clock.advance(500 * time.Millisecond)
	if sent := w.sent(); len(sent) != 1 || sent[0].Type != "extend" {
		t.Fatalf("%+v", sent)
	}
}

func TestAHeartbeatThatFiresAfterTheStopDoesNothing(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	d.state.mu.Lock()
	d.state.stopped = true
	d.state.mu.Unlock()
	d.state.heartbeat(time.Second)
	if len(w.sent()) != 0 {
		t.Fatal("extended after the stop")
	}
}

func TestMaxRunFailsTheDeliveryAndCancelsIt(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.maxRun = 400 * time.Millisecond
	tr.greet(policy(time.Minute, 0, true))
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	clock.advance(400 * time.Millisecond)
	got := receipts(w)
	if len(got) != 1 || got[0].Outcome != "failed" || got[0].Error.Message != "ran longer than 400 ms" ||
		context.Cause(d.Context()).Error() != "ran longer than 400 ms" {
		t.Fatalf("%+v", got)
	}
	d.Ack()
	if len(receipts(w)) != 1 {
		t.Fatal("settled twice")
	}
}

func TestMaxRunDefaultsToTenTimeouts(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.track(ev("evt_1"), &DeliveryInfo{ID: "dl_1", Attempt: 1, Lease: 100 * time.Millisecond}, context.Background())
	clock.advance(999 * time.Millisecond)
	if len(receipts(w)) != 0 {
		t.Fatal("failed early")
	}
	clock.advance(time.Millisecond)
	if got := receipts(w); len(got) != 1 || got[0].Error.Message != "ran longer than 1000 ms" {
		t.Fatalf("%+v", got)
	}
}

func TestARevokeCancelsTheDelivery(t *testing.T) {
	tr, w, _ := newTestTracker(newFakeClock())
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	tr.revoke("dl_unknown")
	tr.revoke("dl_1")
	if context.Cause(d.Context()).Error() != "the gateway took delivery dl_1 back" {
		t.Fatal(context.Cause(d.Context()))
	}
	// Its outcome is still sent.
	d.Nack(Nack{RetryNow: true})
	if len(receipts(w)) != 1 {
		t.Fatal("not sent")
	}
}

func TestTheCloseCancelsWhatIsStillHeldButNotWhatIsSettled(t *testing.T) {
	tr, _, _ := newTestTracker(newFakeClock())
	closing, cancel := context.WithCancel(context.Background())
	held := tr.track(ev("evt_1"), delivery("dl_1"), closing)
	settled := tr.track(ev("evt_2"), delivery("dl_2"), closing)
	settled.Ack()
	cancel()
	eventually(t, "the close", func() bool { return held.Context().Err() != nil })
	if settled.Context().Err() != nil {
		t.Fatal("a settled delivery was cancelled")
	}
}

func TestARedeliveryOfADoneEventIsAnsweredDone(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.track(ev("evt_1"), delivery("dl_1"), context.Background()).Ack()
	if again := tr.track(ev("evt_1"), delivery("dl_2"), context.Background()); again != nil {
		t.Fatal("handed on again")
	}
	clock.advance(time.Second)
	got := receipts(w)
	if len(got) != 2 || got[1] != (receipt{Delivery: "dl_2", Outcome: "done"}) {
		t.Fatalf("%+v", got)
	}
	// Ten minutes later it is forgotten.
	clock.advance(doneKeep)
	if tr.track(ev("evt_1"), delivery("dl_3"), context.Background()) == nil {
		t.Fatal("still remembered")
	}
}

func TestTheDoneCacheKeepsAtMostItsLimit(t *testing.T) {
	tr, _, _ := newTestTracker(newFakeClock())
	at := tr.clock.now()
	tr.remember("first", at)
	tr.remember("first", at)
	for index := range doneLimit {
		tr.remember(fmt.Sprint("evt_", index), at)
	}
	if len(tr.done) != doneLimit || len(tr.doneOrder) != doneLimit {
		t.Fatal(len(tr.done))
	}
	if _, kept := tr.done["first"]; kept {
		t.Fatal("the oldest is kept")
	}
}

func TestDrainedWaitsForTheHeldOrItsTime(t *testing.T) {
	clock := newFakeClock()
	tr, _, _ := newTestTracker(clock)
	tr.drained(time.Hour) // nothing held: at once
	d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
	drained := make(chan struct{})
	go func() {
		tr.drained(time.Hour)
		close(drained)
	}()
	eventually(t, "the drain", func() bool {
		tr.mu.Lock()
		defer tr.mu.Unlock()
		return len(tr.idle) == 1
	})
	d.Ack()
	<-drained
	tr.track(ev("evt_2"), delivery("dl_2"), context.Background())
	timedOut := make(chan struct{})
	go func() {
		tr.drained(time.Second)
		close(timedOut)
	}()
	eventually(t, "the drain", func() bool {
		tr.mu.Lock()
		defer tr.mu.Unlock()
		return len(tr.idle) == 1
	})
	clock.advance(time.Second)
	<-timedOut
	tr.close()
	if tr.holding() != 0 {
		t.Fatal("still held")
	}
}

func TestSettleBy(t *testing.T) {
	clock := newFakeClock()
	tr, w, _ := newTestTracker(clock)
	tr.greet(policy(time.Minute, 0, true))
	byHand := tr.track(ev("evt_0"), delivery("dl_0"), context.Background())
	byHand.Nack(Nack{RetryNow: true})
	settleBy(byHand, nil)
	settleBy(tr.track(ev("evt_1"), delivery("dl_1"), context.Background()), nil)
	settleBy(tr.track(ev("evt_2"), delivery("dl_2"), context.Background()), &AlreadyRunning{Key: "k", Remaining: 2500 * time.Millisecond})
	settleBy(tr.track(ev("evt_3"), delivery("dl_3"), context.Background()), &AlreadyRunning{Key: "k"})
	settleBy(tr.track(ev("evt_4"), delivery("dl_4"), context.Background()), errors.New("boom"))
	clock.advance(time.Second)
	got := receipts(w)
	if len(got) != 5 || got[1].Outcome != "done" || *got[0].RetryIn != 0 {
		t.Fatalf("%+v", got)
	}
	byDelivery := map[string]receipt{}
	for _, r := range got {
		byDelivery[r.Delivery] = r
	}
	if *byDelivery["dl_2"].RetryIn != 3 || byDelivery["dl_2"].Error != nil || *byDelivery["dl_3"].RetryIn != 1 ||
		byDelivery["dl_4"].Error.Message != "boom" {
		t.Fatalf("%+v", byDelivery)
	}
}

func TestConcurrencyOf(t *testing.T) {
	if concurrencyOf(false, 8, 3) != 1 || concurrencyOf(true, 8, 3) != 8 || concurrencyOf(true, 0, 3) != 3 ||
		concurrencyOf(true, 0, 0) != 10 {
		t.Fatal("not as the TypeScript client")
	}
}

func TestAReceiptIsOwedBeforeTheDrainEnds(t *testing.T) {
	// A close waits in drained, then flushes: the settled delivery's receipt must be in the
	// outbox by the time drained lets the close go on, or the flush misses it.
	for range 200 {
		tr := newTracker(newFakeClock(), nil, 0, func(error) {})
		d := tr.track(ev("evt_1"), delivery("dl_1"), context.Background())
		drained := make(chan int)
		go func() {
			tr.drained(time.Hour)
			drained <- tr.outbox.pending()
		}()
		eventually(t, "the drain", func() bool {
			tr.mu.Lock()
			defer tr.mu.Unlock()
			return len(tr.idle) == 1
		})
		d.Ack()
		if owed := <-drained; owed != 1 {
			t.Fatalf("the drain ended with %d receipts owed", owed)
		}
	}
}
