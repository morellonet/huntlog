// Command huntlog is a self-hosted, offline-first hunting log web app
// (API + embedded PWA) backed by SQLite and photo files under DATA_DIR.
//
//	huntlog [serve]                 run the web server (default)
//	huntlog healthcheck             exit 0 if the local server answers /healthz
//	huntlog seed [--years N] [--replace]   load sample data (is_sample = 1)
//	huntlog purge-samples [--yes]   delete all sample data
//	huntlog version
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // the runtime image may lack zoneinfo
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

type config struct {
	Listen          string
	DataDir         string
	UsersFile       string
	AuditLogFile    string
	BaseURL         string
	SessionKey      []byte
	GoogleID        string
	GoogleSecret    string
	AppleID         string
	AppleTeamID     string
	AppleKeyID      string
	ApplePrivateKey *ecdsa.PrivateKey
	PropertyName    string
	PropertyLat     float64
	PropertyLon     float64
	ValidationLabel string
	Loc             *time.Location
	SecureCookies   bool
}

func loadAppleKey(path, inline string) (*ecdsa.PrivateKey, error) {
	var raw []byte
	switch {
	case path != "":
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("APPLE_PRIVATE_KEY_FILE: %w", err)
		}
		raw = b
	case inline != "":
		s := strings.TrimSpace(inline)
		if strings.Contains(s, "-----BEGIN") {
			raw = []byte(strings.ReplaceAll(s, `\n`, "\n"))
		} else {
			b, err := base64.StdEncoding.DecodeString(s)
			if err != nil {
				return nil, fmt.Errorf("APPLE_PRIVATE_KEY: %w", err)
			}
			raw = b
		}
	default:
		return nil, nil
	}
	blk, _ := pem.Decode(raw)
	if blk == nil {
		return nil, fmt.Errorf("apple private key: invalid PEM")
	}
	var parsed any
	var err error
	if parsed, err = x509.ParsePKCS8PrivateKey(blk.Bytes); err != nil {
		parsed, err = x509.ParseECPrivateKey(blk.Bytes)
		if err != nil {
			return nil, fmt.Errorf("apple private key: %w", err)
		}
	}
	ec, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || ec.Curve != elliptic.P256() {
		return nil, fmt.Errorf("apple private key: must be a P-256 ECDSA key")
	}
	return ec, nil
}

func loadConfig() (*config, error) {
	c := &config{
		Listen:          env("LISTEN", ":8080"),
		DataDir:         env("DATA_DIR", "/data"),
		UsersFile:       env("USERS_FILE", "/config/users.txt"),
		AuditLogFile:    os.Getenv("AUDIT_LOG_FILE"),
		BaseURL:         strings.TrimRight(env("BASE_URL", "http://localhost:8080"), "/"),
		GoogleID:     os.Getenv("GOOGLE_CLIENT_ID"),
		GoogleSecret: os.Getenv("GOOGLE_CLIENT_SECRET"),
		AppleID:      os.Getenv("APPLE_CLIENT_ID"),
		AppleTeamID:  os.Getenv("APPLE_TEAM_ID"),
		AppleKeyID:   os.Getenv("APPLE_KEY_ID"),
		PropertyName:    env("PROPERTY_NAME", "My Property"),
		ValidationLabel: env("VALIDATION_LABEL", "Harvest validation"),
	}
	var err error
	if c.ApplePrivateKey, err = loadAppleKey(os.Getenv("APPLE_PRIVATE_KEY_FILE"), os.Getenv("APPLE_PRIVATE_KEY")); err != nil {
		return nil, err
	}
	if c.PropertyLat, err = strconv.ParseFloat(env("PROPERTY_LAT", "39.8283"), 64); err != nil {
		return nil, fmt.Errorf("PROPERTY_LAT: %w", err)
	}
	if c.PropertyLon, err = strconv.ParseFloat(env("PROPERTY_LON", "-98.5795"), 64); err != nil {
		return nil, fmt.Errorf("PROPERTY_LON: %w", err)
	}
	if c.Loc, err = time.LoadLocation(env("TZ", "UTC")); err != nil {
		return nil, fmt.Errorf("TZ: %w", err)
	}
	key := os.Getenv("SESSION_KEY")
	if len(key) < 32 {
		return nil, fmt.Errorf("SESSION_KEY must be set to at least 32 characters (openssl rand -hex 32)")
	}
	c.SessionKey = []byte(key)
	c.SecureCookies = strings.HasPrefix(c.BaseURL, "https://")
	return c, nil
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func main() {
	log.SetFlags(0)
	cmd, args := "serve", []string{}
	if len(os.Args) > 1 {
		cmd, args = os.Args[1], os.Args[2:]
	}
	switch cmd {
	case "version":
		fmt.Println(version)
		return
	case "healthcheck":
		os.Exit(healthcheck())
	}

	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	switch cmd {
	case "serve":
		err = serve(cfg)
	case "seed":
		err = runSeed(cfg, args)
	case "purge-samples":
		err = runPurgeSamples(cfg, args)
	default:
		err = fmt.Errorf("unknown command %q (serve, healthcheck, seed, purge-samples, version)", cmd)
	}
	if err != nil {
		log.Fatal(err)
	}
}

func healthcheck() int {
	addr := env("LISTEN", ":8080")
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://"+addr+"/healthz", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		fmt.Fprintln(os.Stderr, "status", resp.StatusCode)
		return 1
	}
	return 0
}
