package briefkasten

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// SQLDB is as much of a database as [SQLIdempotency] uses: a *sql.DB, a *sql.Conn or a *sql.Tx.
type SQLDB interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// SQLOptions configures [SQLIdempotency].
type SQLOptions struct {
	// Table is the table's name, as it goes into the statements. Default briefkasten_idempotency.
	Table string
}

// SQLStore is an [IdempotencyStore] in a SQL database.
type SQLStore struct {
	db    SQLDB
	table string
	now   func() time.Time
}

// SQLIdempotency is a store in a SQL database whose driver takes $1 placeholders and
// INSERT … ON CONFLICT … RETURNING: PostgreSQL and SQLite. It needs one table, which
// [SQLStore.CreateTable] makes:
//
//	CREATE TABLE briefkasten_idempotency (key TEXT PRIMARY KEY, state TEXT NOT NULL, until_ms BIGINT NOT NULL)
func SQLIdempotency(db SQLDB, options SQLOptions) *SQLStore {
	table := options.Table
	if table == "" {
		table = "briefkasten_idempotency"
	}
	return &SQLStore{db: db, table: table, now: time.Now}
}

// CreateTable makes the store's table when it is not there.
func (s *SQLStore) CreateTable(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS "+s.table+
		" (key TEXT PRIMARY KEY, state TEXT NOT NULL, until_ms BIGINT NOT NULL)")
	return err
}

// Claim takes the key, after it let go of the key when it ran out.
func (s *SQLStore) Claim(ctx context.Context, key string, ttl time.Duration) (Claim, time.Duration, error) {
	at := s.now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, "DELETE FROM "+s.table+" WHERE key = $1 AND until_ms <= $2", key, at); err != nil {
		return "", 0, err
	}
	var taken string
	err := s.db.QueryRowContext(ctx, "INSERT INTO "+s.table+" (key, state, until_ms) VALUES ($1, $2, $3) "+
		"ON CONFLICT (key) DO NOTHING RETURNING key", key, string(Running), at+ttl.Milliseconds()).Scan(&taken)
	if err == nil {
		return Claimed, ttl, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", 0, err
	}
	var state string
	var until int64
	if err := s.db.QueryRowContext(ctx, "SELECT state, until_ms FROM "+s.table+" WHERE key = $1", key).Scan(&state, &until); err != nil {
		return "", 0, err
	}
	claim := Running
	if state == string(Done) {
		claim = Done
	}
	return claim, time.Duration(max(0, until-at)) * time.Millisecond, nil
}

// Complete keeps the key done.
func (s *SQLStore) Complete(ctx context.Context, key string, ttl time.Duration) error {
	_, err := s.db.ExecContext(ctx, "INSERT INTO "+s.table+" (key, state, until_ms) VALUES ($1, $2, $3) "+
		"ON CONFLICT (key) DO UPDATE SET state = excluded.state, until_ms = excluded.until_ms",
		key, string(Done), s.now().UnixMilli()+ttl.Milliseconds())
	return err
}

// Release frees the key.
func (s *SQLStore) Release(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM "+s.table+" WHERE key = $1", key)
	return err
}
