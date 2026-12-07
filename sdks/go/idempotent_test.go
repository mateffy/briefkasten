package briefkasten

import (
	"context"
	"errors"
	"testing"
	"time"
)

// brokenStore fails what it is told to.
type brokenStore struct {
	IdempotencyStore
	claim, complete, release error
}

func (b brokenStore) Claim(ctx context.Context, key string, ttl time.Duration) (Claim, time.Duration, error) {
	if b.claim != nil {
		return "", 0, b.claim
	}
	return b.IdempotencyStore.Claim(ctx, key, ttl)
}

func (b brokenStore) Complete(ctx context.Context, key string, ttl time.Duration) error {
	if b.complete != nil {
		return b.complete
	}
	return b.IdempotencyStore.Complete(ctx, key, ttl)
}

func (b brokenStore) Release(ctx context.Context, key string) error {
	if b.release != nil {
		return b.release
	}
	return b.IdempotencyStore.Release(ctx, key)
}

func memoryAt(clock *fakeClock) *memoryStore {
	store := MemoryIdempotency().(*memoryStore)
	store.now = clock.now
	return store
}

func TestIdempotentRunsOncePerKey(t *testing.T) {
	ctx := context.Background()
	clock := newFakeClock()
	store := memoryAt(clock)
	runs := 0
	run := func(context.Context) (int, error) { runs++; return 42, nil }
	got, ran, err := Idempotent(ctx, "evt_1", store, run, IdempotentOptions{})
	if got != 42 || !ran || err != nil {
		t.Fatal(got, ran, err)
	}
	got, ran, err = Idempotent(ctx, "evt_1", store, run, IdempotentOptions{})
	if got != 0 || ran || err != nil || runs != 1 {
		t.Fatal(got, ran, err, runs)
	}
	// A done key is remembered for Keep (24 hours by default).
	clock.advance(defaultKeep)
	if _, ran, _ := Idempotent(ctx, "evt_1", store, run, IdempotentOptions{Keep: time.Hour}); !ran {
		t.Fatal("still done")
	}
}

func TestASecondRunWhileTheFirstHoldsTheKeyIsAlreadyRunning(t *testing.T) {
	ctx := context.Background()
	clock := newFakeClock()
	store := memoryAt(clock)
	_, _, err := Idempotent(ctx, "evt_1", store, func(context.Context) (struct{}, error) {
		clock.advance(30 * time.Second)
		_, _, inner := Idempotent(ctx, "evt_1", store, func(context.Context) (struct{}, error) {
			t.Fatal("ran twice")
			return struct{}{}, nil
		}, IdempotentOptions{Lock: time.Minute})
		var running *AlreadyRunning
		if !errors.As(inner, &running) || running.Key != "evt_1" || running.Remaining != 30*time.Second {
			t.Fatal(inner)
		}
		return struct{}{}, nil
	}, IdempotentOptions{Lock: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
}

func TestAFailedRunReleasesTheKey(t *testing.T) {
	ctx := context.Background()
	store := MemoryIdempotency()
	boom := errors.New("boom")
	if _, ran, err := Idempotent(ctx, "evt_1", store, func(context.Context) (int, error) { return 0, boom }, IdempotentOptions{}); !errors.Is(err, boom) || ran {
		t.Fatal(err)
	}
	if _, ran, _ := Idempotent(ctx, "evt_1", store, func(context.Context) (int, error) { return 1, nil }, IdempotentOptions{}); !ran {
		t.Fatal("still locked")
	}
}

func TestTheStoresFailuresAreAnswered(t *testing.T) {
	ctx := context.Background()
	broken := errors.New("broken")
	ok := func(context.Context) (int, error) { return 1, nil }
	if _, _, err := Idempotent(ctx, "k", brokenStore{IdempotencyStore: MemoryIdempotency(), claim: broken}, ok, IdempotentOptions{}); err != broken {
		t.Fatal(err)
	}
	if _, ran, err := Idempotent(ctx, "k", brokenStore{IdempotencyStore: MemoryIdempotency(), complete: broken}, ok, IdempotentOptions{}); err != broken || ran {
		t.Fatal(err)
	}
	boom := errors.New("boom")
	_, _, err := Idempotent(ctx, "k", brokenStore{IdempotencyStore: MemoryIdempotency(), release: broken},
		func(context.Context) (int, error) { return 0, boom }, IdempotentOptions{})
	if !errors.Is(err, boom) || !errors.Is(err, broken) {
		t.Fatal(err)
	}
}
