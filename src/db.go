package main

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

func openDB(dataDir string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Join(dataDir, "photos"), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + filepath.Join(dataDir, "huntlog.db") +
		"?_pragma=foreign_keys(1)&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// migrate applies migrations/NNN_*.sql in order, recording the last applied
// number in PRAGMA user_version. A file starting with "-- foreign_keys: off"
// (a table rebuild) runs with foreign-key enforcement paused on its
// connection, and must leave no broken references behind.
func migrate(db *sql.DB) error {
	var current int
	if err := db.QueryRow("PRAGMA user_version").Scan(&current); err != nil {
		return err
	}
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		return err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, e := range entries {
		n, err := strconv.Atoi(strings.SplitN(e.Name(), "_", 2)[0])
		if err != nil || n <= current {
			continue
		}
		body, _ := migrationsFS.ReadFile("migrations/" + e.Name())
		if err := applyMigration(db, e.Name(), n, string(body)); err != nil {
			return err
		}
	}
	return nil
}

func applyMigration(db *sql.DB, name string, n int, body string) error {
	ctx := context.Background()
	conn, err := db.Conn(ctx) // PRAGMA foreign_keys is per connection
	if err != nil {
		return err
	}
	defer conn.Close()
	fkOff := strings.HasPrefix(body, "-- foreign_keys: off")
	if fkOff {
		if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys = OFF"); err != nil {
			return err
		}
		defer conn.ExecContext(ctx, "PRAGMA foreign_keys = ON")
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, body); err != nil {
		tx.Rollback()
		return fmt.Errorf("migration %s: %w", name, err)
	}
	if fkOff {
		var table string
		err := tx.QueryRowContext(ctx, "SELECT \"table\" FROM pragma_foreign_key_check LIMIT 1").Scan(&table)
		if err == nil {
			tx.Rollback()
			return fmt.Errorf("migration %s: broken foreign keys in %s; rolled back", name, table)
		} else if err != sql.ErrNoRows {
			tx.Rollback()
			return fmt.Errorf("migration %s: foreign key check: %w", name, err)
		}
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", n)); err != nil {
		tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	log.Printf("db: applied migration %s", name)
	return nil
}

func nowUTC() string { return time.Now().UTC().Format(time.RFC3339) }

type querier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// queryColumn returns a single-column query's values.
func queryColumn[T any](ctx context.Context, q querier, query string, args ...any) ([]T, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		var v T
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
