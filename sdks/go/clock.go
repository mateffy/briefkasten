package briefkasten

import (
	"context"
	"time"
)

// clock is the time and the timers of the receipts, the heartbeats, the pings and the backoff,
// so a test can drive them.
type clock interface {
	now() time.Time
	// afterFunc runs f after d, in its own goroutine; the answer cancels it.
	afterFunc(d time.Duration, f func()) (stop func())
}

// systemClock is the real time.
type systemClock struct{}

func (systemClock) now() time.Time { return time.Now() }

func (systemClock) afterFunc(d time.Duration, f func()) func() {
	timer := time.AfterFunc(d, f)
	return func() { timer.Stop() }
}

// sleep waits d on the clock, or until ctx is done.
func sleep(ctx context.Context, c clock, d time.Duration) {
	done := make(chan struct{})
	stop := c.afterFunc(d, func() { close(done) })
	defer stop()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// millis is a duration in whole milliseconds, as the wire counts them.
func millis(d time.Duration) int64 { return d.Milliseconds() }
