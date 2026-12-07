package briefkasten

import (
	"context"
	"errors"
	"sync"
	"time"
)

// At-least-once delivery means a handler can run twice: a lease that ran out during a network
// partition, a crash after the work but before the receipt. Idempotent makes that harmless: the
// first run takes the key, a second one while it runs waits (it answers [*AlreadyRunning], which
// the inbox turns into a retry after the lock's time), and one after it is done returns at once.
// The lock must hold at least as long as the lease (the subscriber's timeout), or a redelivery
// after a timeout could take a key the first run still holds.

// Claim is what a store answers for a key.
type Claim string

const (
	// Claimed: the key is this run's now.
	Claimed Claim = "claimed"
	// Running: another run holds it.
	Running Claim = "running"
	// Done: a run finished it.
	Done Claim = "done"
)

// IdempotencyStore keeps the keys of [Idempotent], shared by every instance that runs the same
// work.
type IdempotencyStore interface {
	// Claim takes the key for ttl; Running when another holds it, Done when it finished, each
	// with how long that still holds.
	Claim(ctx context.Context, key string, ttl time.Duration) (Claim, time.Duration, error)
	// Complete says the key is done: remembered for ttl.
	Complete(ctx context.Context, key string, ttl time.Duration) error
	// Release frees the key again: its run failed.
	Release(ctx context.Context, key string) error
}

// IdempotentOptions are how long a run holds its key and how long a done one is remembered.
type IdempotentOptions struct {
	// Lock is how long a run holds its key: at least the subscriber's timeout. Default 5 minutes.
	Lock time.Duration
	// Keep is how long a done key is remembered. Default 24 hours.
	Keep time.Duration
}

const (
	defaultLock = 5 * time.Minute
	defaultKeep = 24 * time.Hour
)

// Idempotent runs run once per key across every instance that shares the store. It answers run's
// result and true, or the zero value and false when the key was done before. While another run
// holds the key it answers an [*AlreadyRunning]. A run that fails releases the key, so a retry
// may take it.
func Idempotent[T any](ctx context.Context, key string, store IdempotencyStore, run func(context.Context) (T, error), options IdempotentOptions) (T, bool, error) {
	var zero T
	claim, remaining, err := store.Claim(ctx, key, durationOr(options.Lock, defaultLock))
	switch {
	case err != nil:
		return zero, false, err
	case claim == Done:
		return zero, false, nil
	case claim == Running:
		return zero, false, &AlreadyRunning{Key: key, Remaining: remaining}
	}
	result, err := run(ctx)
	if err != nil {
		// Released even when ctx is done, so a retry is not locked out.
		return zero, false, errors.Join(err, store.Release(context.WithoutCancel(ctx), key))
	}
	if err := store.Complete(context.WithoutCancel(ctx), key, durationOr(options.Keep, defaultKeep)); err != nil {
		return zero, false, err
	}
	return result, true, nil
}

// memoryStore keeps the keys in this process.
type memoryStore struct {
	now  func() time.Time
	mu   sync.Mutex
	keys map[string]memoryKey
}

type memoryKey struct {
	state Claim
	until time.Time
}

// MemoryIdempotency is a store in this process: for one instance, and for tests.
func MemoryIdempotency() IdempotencyStore {
	return &memoryStore{now: time.Now, keys: map[string]memoryKey{}}
}

func (m *memoryStore) Claim(_ context.Context, key string, ttl time.Duration) (Claim, time.Duration, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	at := m.now()
	if held, ok := m.keys[key]; ok && held.until.After(at) {
		return held.state, held.until.Sub(at), nil
	}
	m.keys[key] = memoryKey{state: Running, until: at.Add(ttl)}
	return Claimed, ttl, nil
}

func (m *memoryStore) Complete(_ context.Context, key string, ttl time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.keys[key] = memoryKey{state: Done, until: m.now().Add(ttl)}
	return nil
}

func (m *memoryStore) Release(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.keys, key)
	return nil
}
