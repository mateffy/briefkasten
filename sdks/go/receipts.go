package briefkasten

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"
)

// The client side of delivery receipts: what an instance owes the gateway (the outbox), and what
// each delivery it holds can do (ack, nack, keep its lease, be revoked).
//
// Receipts travel in batches, so a busy instance sends about one message a second however many
// events it handles: the outbox flushes every second, or at 50 outcomes, whichever comes first,
// and at once for a failure only when the gateway retries sooner than the next flush. A long job
// keeps its lease with a heartbeat, but only once it ran half the timeout, and then every half
// timeout: a job shorter than that costs no message at all.

const (
	// flushEvery is how often the outbox flushes while it holds something.
	flushEvery = time.Second
	// flushCount is how many outcomes make it flush at once.
	flushCount = 50
	// outboxLimit is the most it holds; past it the oldest goes (and times out on the gateway).
	outboxLimit = 1000
	// doneKeep is how long an event id handled done is remembered, and doneLimit how many.
	doneKeep  = 10 * time.Minute
	doneLimit = 10_000
	// maxRunTimeouts is how many timeouts a handler runs before it is failed (unless MaxRun says).
	maxRunTimeouts = 10
	// defaultConcurrency is how many events run at once with receipts and no prefetch.
	defaultConcurrency = 10
)

// sender sends one message on the current connection.
type sender func(clientMessage) error

// outbox holds the receipts and extends an instance owes, sent in batches on whichever
// connection is open.
type outbox struct {
	clock clock
	// onError hears of a failed send; what it held is sent on the next connection.
	onError func(error)

	// sending lets one flush send at a time.
	sending sync.Mutex

	mu         sync.Mutex
	receipts   []receipt
	extensions []extension
	send       sender
	timer      *func()
	sent       int
}

// attach is a connection that opened: what is owed goes first.
func (o *outbox) attach(send sender) {
	o.mu.Lock()
	o.send = send
	o.mu.Unlock()
	o.flush()
}

func (o *outbox) detach() {
	o.mu.Lock()
	o.send = nil
	o.mu.Unlock()
}

// receipt queues an outcome; urgent sends it now (a failure the gateway retries soon).
func (o *outbox) receipt(r receipt, urgent bool) {
	o.mu.Lock()
	o.receipts = append(o.receipts, r)
	if len(o.receipts) > outboxLimit {
		o.receipts = o.receipts[1:]
	}
	owed := len(o.receipts)
	o.mu.Unlock()
	if urgent || owed >= flushCount {
		o.flush()
		return
	}
	o.later()
}

// extend keeps a lease: sent at once, with whatever receipts are owed. Extends of the same
// delivery are one.
func (o *outbox) extend(e extension) {
	o.mu.Lock()
	kept := o.extensions[:0:0]
	for _, each := range o.extensions {
		if each.Delivery != e.Delivery {
			kept = append(kept, each)
		}
	}
	o.extensions = append(kept, e)
	o.mu.Unlock()
	o.flush()
}

// pending is how many receipts wait to be sent.
func (o *outbox) pending() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.receipts)
}

func (o *outbox) later() {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.timer != nil {
		return
	}
	var stop func()
	timer := &stop
	o.timer = timer
	stop = o.clock.afterFunc(flushEvery, func() {
		o.mu.Lock()
		if o.timer == timer {
			o.timer = nil
		}
		o.mu.Unlock()
		o.flush()
	})
}

// flush sends what is owed when it starts, at most 100 receipts or extends per message,
// receipts first. What is queued while it sends waits for its own flush.
func (o *outbox) flush() {
	o.sending.Lock()
	defer o.sending.Unlock()
	o.mu.Lock()
	if o.timer != nil {
		(*o.timer)()
		o.timer = nil
	}
	receipts, extensions := len(o.receipts), len(o.extensions)
	o.mu.Unlock()
	for {
		o.mu.Lock()
		send := o.send
		receipts, extensions = min(receipts, len(o.receipts)), min(extensions, len(o.extensions))
		var message clientMessage
		var taken int
		switch {
		case send == nil:
		case receipts > 0:
			taken = min(receipts, maxBatch)
			receipts -= taken
			message = clientMessage{Type: "receipts", Receipts: append([]receipt(nil), o.receipts[:taken]...)}
		case extensions > 0:
			taken = min(extensions, maxBatch)
			extensions -= taken
			message = clientMessage{Type: "extend", Deliveries: append([]extension(nil), o.extensions[:taken]...)}
		}
		o.mu.Unlock()
		if taken == 0 {
			return
		}
		if err := send(message); err != nil {
			// The connection went, or refused it: it is sent again on the next one.
			o.mu.Lock()
			o.send = nil
			o.mu.Unlock()
			o.onError(err)
			return
		}
		o.mu.Lock()
		o.sent++
		if message.Type == "receipts" {
			o.receipts = o.receipts[min(taken, len(o.receipts)):]
		} else {
			o.extensions = o.extensions[min(taken, len(o.extensions)):]
		}
		o.mu.Unlock()
	}
}

// Nack is how a delivery failed: when to retry, and the error its receipt reports.
type Nack struct {
	// RetryIn asks for the retry this long from now, in whole seconds (rounded up), capped at
	// the subscriber's backoff maximum. Zero leaves the wait to the subscriber's policy.
	RetryIn time.Duration
	// RetryNow asks for the retry at once (a retryIn of 0). RetryIn, when given, wins.
	RetryNow bool
	// Err is the failure, reported in the receipt (unless the subscriber turned errors off).
	Err error
}

// retryIn is the nack's retryIn in seconds, if it names one.
func (n Nack) retryIn() (int64, bool) {
	if n.RetryIn > 0 {
		return int64(math.Ceil(n.RetryIn.Seconds())), true
	}
	return 0, n.RetryNow
}

// Delivered is one event as a [Client] hands it on, with what settles it.
type Delivered struct {
	Event *Event
	// Delivery is its delivery (id, attempt, lease); nil without receipts, where Ack and Nack
	// do nothing.
	Delivery *DeliveryInfo

	ctx   context.Context
	state *held
}

// Context is cancelled when the gateway takes the delivery back (its lease ran out, another
// instance settled it), when it runs past MaxRun, and when the client closes (after Drain).
func (d *Delivered) Context() context.Context { return d.ctx }

// Ack says it is handled: a done receipt.
func (d *Delivered) Ack() {
	if d.state != nil {
		d.state.settle("done", Nack{})
	}
}

// Nack says it failed: a failed receipt, retried by the gateway's policy.
func (d *Delivered) Nack(n Nack) {
	if d.state != nil {
		d.state.settle("failed", n)
	}
}

// Settled is whether it was acked or nacked.
func (d *Delivered) Settled() bool {
	if d.state == nil {
		return false
	}
	d.state.mu.Lock()
	defer d.state.mu.Unlock()
	return d.state.settled
}

// held is one delivery an instance holds.
type held struct {
	tracker  *tracker
	event    *Event
	delivery *DeliveryInfo
	started  time.Time
	cancel   context.CancelCauseFunc
	// unlink stops the client's close from cancelling it.
	unlink func() bool

	mu      sync.Mutex
	settled bool
	stopped bool
	beat    func()
	limit   func()
}

// tracker is the deliveries an instance holds: each one's heartbeat, its context, and its receipt
// into the outbox.
type tracker struct {
	outbox *outbox
	clock  clock
	redact func(error) ReceiptError
	maxRun time.Duration

	mu        sync.Mutex
	hello     *Hello
	held      map[string]*held
	done      map[string]time.Time
	doneOrder []string
	idle      []chan struct{}
}

func newTracker(c clock, redact func(error) ReceiptError, maxRun time.Duration, onError func(error)) *tracker {
	return &tracker{
		outbox: &outbox{clock: c, onError: onError},
		clock:  c,
		redact: redact,
		maxRun: maxRun,
		held:   map[string]*held{},
		done:   map[string]time.Time{},
	}
}

// greet keeps the gateway's hello: the timeout and the retry wait the receipts keep to.
func (t *tracker) greet(hello *Hello) {
	t.mu.Lock()
	t.hello = hello
	t.mu.Unlock()
}

// revoke cancels a delivery the gateway took back.
func (t *tracker) revoke(delivery string) {
	t.mu.Lock()
	h := t.held[delivery]
	t.mu.Unlock()
	if h != nil {
		h.cancel(fmt.Errorf("the gateway took delivery %s back", delivery))
	}
}

// holding is how many deliveries it holds.
func (t *tracker) holding() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.held)
}

// drained waits until it holds no delivery, or d passed.
func (t *tracker) drained(d time.Duration) {
	t.mu.Lock()
	if len(t.held) == 0 {
		t.mu.Unlock()
		return
	}
	idle := make(chan struct{})
	t.idle = append(t.idle, idle)
	t.mu.Unlock()
	timeout := make(chan struct{})
	stop := t.clock.afterFunc(d, func() { close(timeout) })
	defer stop()
	select {
	case <-idle:
	case <-timeout:
	}
}

// track is one event to hand on. Without a delivery it is as it always was. An event already
// handled done here is answered done at once (nil): a redelivery the instance finished.
func (t *tracker) track(event *Event, delivery *DeliveryInfo, closing context.Context) *Delivered {
	if delivery == nil {
		return &Delivered{Event: event, ctx: closing}
	}
	t.mu.Lock()
	t.forgetOld()
	if _, done := t.done[event.ID]; done {
		t.mu.Unlock()
		t.outbox.receipt(receipt{Delivery: delivery.ID, Outcome: "done"}, false)
		return nil
	}
	timeout := delivery.Lease
	if t.hello != nil && t.hello.Receipts != nil {
		timeout = t.hello.Receipts.Timeout
	}
	maxRun := t.maxRun
	if maxRun <= 0 {
		maxRun = maxRunTimeouts * timeout
	}
	started := t.clock.now()
	t.mu.Unlock()

	ctx, cancel := context.WithCancelCause(context.WithoutCancel(closing))
	h := &held{tracker: t, event: event, delivery: delivery, started: started, cancel: cancel}
	// Its timers may fire at once: they wait for it to be complete and held.
	h.mu.Lock()
	defer h.mu.Unlock()
	h.unlink = context.AfterFunc(closing, func() { cancel(context.Cause(closing)) })
	h.beat = t.clock.afterFunc(timeout/2, func() { h.heartbeat(timeout) })
	h.limit = t.clock.afterFunc(maxRun, func() {
		ran := fmt.Errorf("ran longer than %d ms", millis(maxRun))
		h.settle("failed", Nack{Err: ran})
		cancel(ran)
	})
	t.mu.Lock()
	t.held[delivery.ID] = h
	t.mu.Unlock()
	return &Delivered{Event: event, Delivery: delivery, ctx: ctx, state: h}
}

// heartbeat extends the lease, every half timeout.
func (h *held) heartbeat(timeout time.Duration) {
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	h.beat = h.tracker.clock.afterFunc(timeout/2, func() { h.heartbeat(timeout) })
	h.mu.Unlock()
	h.tracker.outbox.extend(extension{Delivery: h.delivery.ID})
}

// stop ends its timers and lets it go.
func (h *held) stop() {
	h.stopTimers()
	h.release()
}

func (h *held) stopTimers() {
	h.mu.Lock()
	h.stopped = true
	h.beat()
	h.limit()
	h.mu.Unlock()
	h.unlink()
}

// release lets it go: once nothing is held, a close waiting in drained goes on.
func (h *held) release() {
	t := h.tracker
	t.mu.Lock()
	delete(t.held, h.delivery.ID)
	var idle []chan struct{}
	if len(t.held) == 0 {
		idle, t.idle = t.idle, nil
	}
	t.mu.Unlock()
	for _, each := range idle {
		close(each)
	}
}

// settle answers the delivery, once: its receipt goes into the outbox before the delivery is
// let go, so a close that waits for the held deliveries finds the receipt owed and sends it.
func (h *held) settle(outcome string, n Nack) {
	h.mu.Lock()
	if h.settled {
		h.mu.Unlock()
		return
	}
	h.settled = true
	h.mu.Unlock()
	h.stopTimers()
	defer h.release()
	t := h.tracker
	now := t.clock.now()
	r := receipt{Delivery: h.delivery.ID, Outcome: outcome, DurationMs: max(0, millis(now.Sub(h.started)))}
	t.mu.Lock()
	hello := t.hello
	if outcome == "done" {
		t.remember(h.event.ID, now)
		t.mu.Unlock()
		t.outbox.receipt(r, false)
		return
	}
	t.mu.Unlock()
	var retry time.Duration
	if hello != nil && hello.Receipts != nil {
		retry = hello.Receipts.Retry
	}
	if seconds, ok := n.retryIn(); ok {
		r.RetryIn = &seconds
		retry = time.Duration(seconds) * time.Second
	}
	if n.Err != nil && (hello == nil || hello.Receipts == nil || hello.Receipts.Errors) {
		reported := t.errorOf(n.Err)
		r.Error = &reported
	}
	t.outbox.receipt(r, retry < flushEvery)
}

// remember keeps an event id handled done; the oldest go past the limit.
func (t *tracker) remember(id string, at time.Time) {
	if _, known := t.done[id]; !known {
		t.doneOrder = append(t.doneOrder, id)
	}
	t.done[id] = at
	for len(t.done) > doneLimit {
		delete(t.done, t.doneOrder[0])
		t.doneOrder = t.doneOrder[1:]
	}
}

// forgetOld lets go of the done ids older than doneKeep.
func (t *tracker) forgetOld() {
	before := t.clock.now().Add(-doneKeep)
	for len(t.doneOrder) > 0 && t.done[t.doneOrder[0]].Before(before) {
		delete(t.done, t.doneOrder[0])
		t.doneOrder = t.doneOrder[1:]
	}
}

// errorOf is how a failure is told: redacted when the client says so, trimmed to 2 KB.
func (t *tracker) errorOf(err error) ReceiptError {
	if t.redact != nil {
		return trimError(t.redact(err))
	}
	return errorOf(err)
}

// close stops every heartbeat: the client closes.
func (t *tracker) close() {
	t.mu.Lock()
	all := make([]*held, 0, len(t.held))
	for _, h := range t.held {
		all = append(all, h)
	}
	t.mu.Unlock()
	for _, h := range all {
		h.stop()
	}
}

// errorOf is how a handler's failure is told: a [ReceiptFailure]'s own receipt, else the error's
// message and type, trimmed. The type is ErrorType() of the first error in the chain that has
// that method, else the error's Go type (%T).
func errorOf(err error) ReceiptError {
	var failure *ReceiptFailure
	if errors.As(err, &failure) {
		return trimError(failure.Receipt)
	}
	kind := fmt.Sprintf("%T", err)
	var named interface{ ErrorType() string }
	if errors.As(err, &named) {
		kind = named.ErrorType()
	}
	return trimError(ReceiptError{Message: err.Error(), Type: kind})
}

// settleBy settles a delivery by how its work ended, unless it was settled by hand: nil is done;
// an [*AlreadyRunning] waits for the lock; anything else is failed with the error.
func settleBy(d *Delivered, failure error) {
	if d.Settled() {
		return
	}
	var running *AlreadyRunning
	switch {
	case failure == nil:
		d.Ack()
	case errors.As(failure, &running):
		seconds := max(1, math.Ceil(running.Remaining.Seconds()))
		d.Nack(Nack{RetryIn: time.Duration(seconds) * time.Second})
	default:
		d.Nack(Nack{Err: failure})
	}
}

// concurrencyOf is how many events run at once: one after another without receipts; with them
// the concurrency, else the prefetch, else 10.
func concurrencyOf(receipts bool, concurrency, prefetch int) int {
	switch {
	case !receipts:
		return 1
	case concurrency > 0:
		return concurrency
	case prefetch > 0:
		return prefetch
	}
	return defaultConcurrency
}
