package briefkasten

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func openSQLite(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}

func sqlAt(t *testing.T, db SQLDB, clock *fakeClock, options SQLOptions) *SQLStore {
	t.Helper()
	store := SQLIdempotency(db, options)
	store.now = clock.now
	return store
}

func TestTheSQLStore(t *testing.T) {
	ctx := context.Background()
	clock := newFakeClock()
	store := sqlAt(t, openSQLite(t), clock, SQLOptions{})
	if store.table != "briefkasten_idempotency" {
		t.Fatal(store.table)
	}
	if err := store.CreateTable(ctx); err != nil {
		t.Fatal(err)
	}
	claim, remaining, err := store.Claim(ctx, "evt_1", time.Minute)
	if claim != Claimed || remaining != time.Minute || err != nil {
		t.Fatal(claim, remaining, err)
	}
	clock.advance(20 * time.Second)
	if claim, remaining, _ := store.Claim(ctx, "evt_1", time.Minute); claim != Running || remaining != 40*time.Second {
		t.Fatal(claim, remaining)
	}
	if err := store.Complete(ctx, "evt_1", time.Hour); err != nil {
		t.Fatal(err)
	}
	if claim, remaining, _ := store.Claim(ctx, "evt_1", time.Minute); claim != Done || remaining != time.Hour {
		t.Fatal(claim, remaining)
	}
	// A key that ran out is taken again.
	clock.advance(time.Hour)
	if claim, _, _ := store.Claim(ctx, "evt_1", time.Minute); claim != Claimed {
		t.Fatal(claim)
	}
	if err := store.Release(ctx, "evt_1"); err != nil {
		t.Fatal(err)
	}
	if claim, _, _ := store.Claim(ctx, "evt_1", time.Minute); claim != Claimed {
		t.Fatal(claim)
	}
}

func TestIdempotentOverSQL(t *testing.T) {
	ctx := context.Background()
	store := SQLIdempotency(openSQLite(t), SQLOptions{Table: "jobs"})
	if err := store.CreateTable(ctx); err != nil {
		t.Fatal(err)
	}
	runs := 0
	for range 2 {
		if _, _, err := Idempotent(ctx, "evt_1", IdempotencyStore(store), func(context.Context) (int, error) { runs++; return 0, nil }, IdempotentOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	if runs != 1 {
		t.Fatal(runs)
	}
}

// failingDB fails the statements that contain a text.
type failingDB struct {
	*sql.DB
	on string
}

func (f failingDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	if strings.Contains(query, f.on) {
		return nil, errors.New("failed: " + f.on)
	}
	return f.DB.ExecContext(ctx, query, args...)
}

func (f failingDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	if strings.Contains(query, f.on) {
		return f.DB.QueryRowContext(ctx, "SELECT no_such_column FROM no_such_table")
	}
	return f.DB.QueryRowContext(ctx, query, args...)
}

func TestTheSQLStoresFailures(t *testing.T) {
	ctx := context.Background()
	db := openSQLite(t)
	if err := SQLIdempotency(db, SQLOptions{}).CreateTable(ctx); err != nil {
		t.Fatal(err)
	}
	for _, on := range []string{"DELETE", "INSERT"} {
		if _, _, err := SQLIdempotency(failingDB{db, on}, SQLOptions{}).Claim(ctx, "k", time.Minute); err == nil {
			t.Errorf("%s did not fail", on)
		}
	}
	held := SQLIdempotency(db, SQLOptions{})
	_, _, _ = held.Claim(ctx, "k", time.Minute)
	if _, _, err := SQLIdempotency(failingDB{db, "SELECT"}, SQLOptions{}).Claim(ctx, "k", time.Minute); err == nil {
		t.Error("SELECT did not fail")
	}
	if err := SQLIdempotency(failingDB{db, "INSERT"}, SQLOptions{}).Complete(ctx, "k", time.Minute); err == nil {
		t.Error("Complete did not fail")
	}
	if err := SQLIdempotency(failingDB{db, "DELETE"}, SQLOptions{}).Release(ctx, "k"); err == nil {
		t.Error("Release did not fail")
	}
}
