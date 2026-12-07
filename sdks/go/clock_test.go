package briefkasten

import (
	"context"
	"sort"
	"sync"
	"testing"
	"time"
)

// fakeClock is a clock a test moves by hand: advance runs the timers that come due, in order,
// on the test's goroutine.
type fakeClock struct {
	mu     sync.Mutex
	at     time.Time
	seq    int
	timers []*fakeTimer
}

type fakeTimer struct {
	at   time.Time
	seq  int
	run  func()
	done bool
}

func newFakeClock() *fakeClock { return &fakeClock{at: time.Unix(1_800_000_000, 0)} }

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *fakeClock) afterFunc(d time.Duration, run func()) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seq++
	timer := &fakeTimer{at: c.at.Add(d), seq: c.seq, run: run}
	c.timers = append(c.timers, timer)
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		timer.done = true
	}
}

// advance moves the time on by d, running every timer that comes due on the way.
func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	target := c.at.Add(d)
	for {
		var due []*fakeTimer
		for _, timer := range c.timers {
			if !timer.done && !timer.at.After(target) {
				due = append(due, timer)
			}
		}
		if len(due) == 0 {
			break
		}
		sort.Slice(due, func(a, b int) bool {
			if due[a].at.Equal(due[b].at) {
				return due[a].seq < due[b].seq
			}
			return due[a].at.Before(due[b].at)
		})
		next := due[0]
		next.done = true
		c.at = next.at
		c.mu.Unlock()
		next.run()
		c.mu.Lock()
	}
	c.at = target
	c.mu.Unlock()
}

// waiting is how many timers are set and not yet run or stopped.
func (c *fakeClock) waiting() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	count := 0
	for _, timer := range c.timers {
		if !timer.done {
			count++
		}
	}
	return count
}

// eventually waits (in real time) until ok, or fails the test.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSleepWaitsOnTheClock(t *testing.T) {
	clock := newFakeClock()
	slept := make(chan struct{})
	go func() {
		sleep(context.Background(), clock, time.Second)
		close(slept)
	}()
	eventually(t, "the timer", func() bool { return clock.waiting() == 1 })
	clock.advance(999 * time.Millisecond)
	select {
	case <-slept:
		t.Fatal("woke early")
	case <-time.After(10 * time.Millisecond):
	}
	clock.advance(time.Millisecond)
	<-slept
}

func TestSleepEndsWithTheContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	clock := newFakeClock()
	sleep(ctx, clock, time.Hour)
	if clock.waiting() != 0 {
		t.Fatal("the timer was not stopped")
	}
}

func TestTheSystemClock(t *testing.T) {
	clock := systemClock{}
	if time.Since(clock.now()) > time.Second {
		t.Fatal("not now")
	}
	ran := make(chan struct{})
	clock.afterFunc(time.Millisecond, func() { close(ran) })
	<-ran
	stop := clock.afterFunc(time.Hour, func() { t.Error("ran after it was stopped") })
	stop()
	sleep(context.Background(), clock, time.Millisecond)
}

func TestMillis(t *testing.T) {
	if millis(1500*time.Microsecond) != 1 || millis(2*time.Second) != 2000 {
		t.Fatal("not whole milliseconds")
	}
}
