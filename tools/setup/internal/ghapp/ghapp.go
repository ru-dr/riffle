// Package ghapp creates the Riffle GitHub App with the App Manifest flow and points its webhook at the
// installation (port of infra/setup/github_app.py). Secrets are written to 0600 files and never printed.
package ghapp

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Overridable for tests.
var (
	APIURL      = "https://api.github.com"
	WebURL      = "https://github.com"
	Timeout     = 15 * time.Minute
	httpTimeout = 30 * time.Second
)

// What the services need (services/app/README.md, services/app-github/README.md, services/intake).
func permissions() map[string]string {
	return map[string]string{
		"pull_requests": "write", // write: the optional PR comment (app-github)
		"contents":      "read",
		"statuses":      "read",
		"metadata":      "read",
		"checks":        "write",
		"members":       "read", // organisation permission: the dashboard's settings admin check
	}
}

// installation and installation_repositories are delivered to every App without subscribing.
func events() []string { return []string{"pull_request", "push", "check_suite"} }

// Credentials are the created App's identifiers; the client secret and the key stay in files.
type Credentials struct{ ID, Slug, ClientID, ClientSecret, PEMPath string }

// CreateOptions configure Create. Port 0 picks a free port. OpenBrowser and Log may be nil.
type CreateOptions struct {
	Name, BaseURL, Owner string
	Port                 int
	OutDir               string
	OpenBrowser          func(url string) error
	Log                  io.Writer
}

// Manifest is the App manifest for an installation served at baseURL (scheme://host, no /app suffix),
// with the redirect on the default port 8765.
func Manifest(name, baseURL string) map[string]any { return manifest(name, baseURL, 8765) }

func manifest(name, baseURL string, port int) map[string]any {
	base := strings.TrimRight(baseURL, "/")
	app := base + "/app"
	return map[string]any{
		"name": name,
		"url":  app,
		"description": "Riffle orders your pull request review queue. For every PR it predicts whether it will land clean, " +
			"land after rework or go nowhere, and puts the ones most likely to land first. Self-hosted in your own cloud: " +
			"it posts a neutral check and never merges, approves or hides a pull request.",
		"hook_attributes":          map[string]any{"url": base + "/webhook", "active": true},
		"redirect_url":             fmt.Sprintf("http://127.0.0.1:%d/callback", port),
		"callback_urls":            []string{app + "/auth/callback"},
		"setup_url":                app + "/setup",
		"setup_on_update":          true,
		"request_oauth_on_install": false,
		"public":                   false,
		"default_permissions":      permissions(),
		"default_events":           events(),
	}
}

func newAppURL(owner, state string) string {
	path := "/settings/apps/new"
	if owner != "" {
		path = "/organizations/" + url.PathEscape(owner) + "/settings/apps/new"
	}
	return WebURL + path + "?state=" + url.QueryEscape(state)
}

func formPage(m map[string]any, owner, state string) string {
	data, _ := json.Marshal(m)
	return "<!doctype html><meta charset=utf-8><title>Create the Riffle GitHub App</title>" +
		"<body style='font-family:sans-serif;margin:3em'><p>Sending you to GitHub to create the App...</p>" +
		"<form id=f method=post action=\"" + html.EscapeString(newAppURL(owner, state)) + "\">" +
		"<input type=hidden name=manifest value=\"" + html.EscapeString(string(data)) + "\">" +
		"<button>Continue to GitHub</button></form><script>document.getElementById('f').submit()</script>"
}

type conversion struct {
	ID           json.Number `json:"id"`
	Slug         string      `json:"slug"`
	ClientID     string      `json:"client_id"`
	ClientSecret string      `json:"client_secret"`
	PEM          string      `json:"pem"`
	HTMLURL      string      `json:"html_url"`
}

// convert exchanges the one-time manifest code for the App's credentials. The response holds secrets,
// so errors never include its body.
func convert(ctx context.Context, code string) (conversion, error) {
	var c conversion
	u := APIURL + "/app-manifests/" + url.PathEscape(code) + "/conversions"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, nil)
	if err != nil {
		return c, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "riffle-setup")
	resp, err := (&http.Client{Timeout: httpTimeout}).Do(req)
	if err != nil {
		return c, fmt.Errorf("manifest conversion: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return c, fmt.Errorf("GitHub answered %d to the manifest conversion", resp.StatusCode)
	}
	d := json.NewDecoder(resp.Body)
	d.UseNumber()
	if err := d.Decode(&c); err != nil {
		return c, errors.New("manifest conversion: unreadable answer from GitHub")
	}
	if c.ID == "" || c.PEM == "" {
		return c, errors.New("manifest conversion: GitHub's answer has no App id or key")
	}
	return c, nil
}

func writePrivate(path, text string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(text); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

// writeOutputs writes outDir/github-app.pem and outDir/github-app.env (KEY='value'), both 0600.
// The webhook secret GitHub returns is not kept: Terraform's secret replaces it in the webhook step.
func writeOutputs(c conversion, outDir string) (Credentials, error) {
	abs, err := filepath.Abs(outDir)
	if err != nil {
		return Credentials{}, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return Credentials{}, err
	}
	pemPath := filepath.Join(abs, "github-app.pem")
	values := [][2]string{
		{"GITHUB_APP_ID", c.ID.String()},
		{"GITHUB_APP_SLUG", c.Slug},
		{"GITHUB_CLIENT_ID", c.ClientID},
		{"GITHUB_CLIENT_SECRET", c.ClientSecret},
		{"GITHUB_APP_PRIVATE_KEY_FILE", pemPath},
		{"GITHUB_APP_HTML_URL", c.HTMLURL},
	}
	var env strings.Builder
	for _, kv := range values {
		if strings.ContainsAny(kv[1], "'\n") {
			return Credentials{}, errors.New("unexpected character in " + kv[0])
		}
		fmt.Fprintf(&env, "%s='%s'\n", kv[0], kv[1])
	}
	if err := writePrivate(pemPath, c.PEM); err != nil {
		return Credentials{}, err
	}
	if err := writePrivate(filepath.Join(abs, "github-app.env"), env.String()); err != nil {
		return Credentials{}, err
	}
	return Credentials{ID: c.ID.String(), Slug: c.Slug, ClientID: c.ClientID, ClientSecret: c.ClientSecret, PEMPath: pemPath}, nil
}

func randomState() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

type result struct {
	creds Credentials
	err   error
}

// Create runs the App Manifest flow: it serves a page on 127.0.0.1:<port> that posts the manifest to
// GitHub, receives the one-time code on /callback, converts it and writes the credentials to OutDir.
// It gives up after 15 minutes or when ctx ends.
func Create(ctx context.Context, o CreateOptions) (Credentials, error) {
	logw := o.Log
	if logw == nil {
		logw = io.Discard
	}
	state, err := randomState()
	if err != nil {
		return Credentials{}, err
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", o.Port))
	if err != nil {
		return Credentials{}, fmt.Errorf("cannot listen on 127.0.0.1:%d (%v); choose another MANIFEST_PORT", o.Port, err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	m := manifest(o.Name, o.BaseURL, port)

	done := make(chan result, 1)
	var once sync.Once
	finish := func(r result) { once.Do(func() { done <- r }) }

	send := func(w http.ResponseWriter, status int, body string) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(status)
		io.WriteString(w, body)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			send(w, http.StatusOK, formPage(m, o.Owner, state))
		case "/callback":
			q := r.URL.Query()
			code := q.Get("code")
			if q.Get("state") != state || code == "" {
				send(w, http.StatusBadRequest, "Unexpected callback (state mismatch). Return to the terminal.")
				return
			}
			c, err := convert(r.Context(), code)
			var creds Credentials
			if err == nil {
				creds, err = writeOutputs(c, o.OutDir)
			}
			if err != nil {
				finish(result{err: fmt.Errorf("creating the App failed: %w", err)})
				send(w, http.StatusInternalServerError, "Creating the App failed. Return to the terminal.")
				return
			}
			finish(result{creds: creds})
			send(w, http.StatusOK, "<p style='font-family:sans-serif'>The App is created. Return to the terminal.</p>")
		default:
			send(w, http.StatusNotFound, "not found")
		}
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(sctx)
	}()

	start := fmt.Sprintf("http://127.0.0.1:%d/", port)
	fmt.Fprintf(logw, "Open %s in a browser signed in to GitHub, then confirm on GitHub.\n", start)
	if o.OpenBrowser != nil {
		if err := o.OpenBrowser(start); err != nil {
			fmt.Fprintf(logw, "could not open a browser (%v); open the address above yourself\n", err)
		}
	}

	timer := time.NewTimer(Timeout)
	defer timer.Stop()
	select {
	case r := <-done:
		if r.err == nil {
			fmt.Fprintf(logw, "App credentials written to %s\n", filepath.Join(filepath.Dir(r.creds.PEMPath), "github-app.env"))
		}
		return r.creds, r.err
	case <-timer.C:
		return Credentials{}, fmt.Errorf("no answer from GitHub within %d minutes", int(Timeout.Minutes()))
	case <-ctx.Done():
		return Credentials{}, ctx.Err()
	}
}

func b64url(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func loadKey(pemPath string) (*rsa.PrivateKey, error) {
	data, err := os.ReadFile(pemPath)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("%s: no PEM block", pemPath)
	}
	if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return k, nil
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("%s: not an RSA private key (PKCS1 or PKCS8)", pemPath)
	}
	rk, ok := k.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("%s: not an RSA private key", pemPath)
	}
	return rk, nil
}

// makeJWT is an App JWT (RS256, valid 9 minutes, issued a minute in the past for clock drift).
func makeJWT(appID string, key *rsa.PrivateKey, now time.Time) (string, error) {
	header := b64url([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(struct {
		IAT int64  `json:"iat"`
		EXP int64  `json:"exp"`
		ISS string `json:"iss"`
	}{now.Unix() - 60, now.Unix() + 540, appID})
	if err != nil {
		return "", err
	}
	signing := header + "." + b64url(claims)
	sum := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return signing + "." + b64url(sig), nil
}

// UpdateHook points the App's webhook at url with secret (PATCH /app/hook/config), signed in as the App.
func UpdateHook(ctx context.Context, appID, pemPath, hookURL, secret string) error {
	key, err := loadKey(pemPath)
	if err != nil {
		return err
	}
	token, err := makeJWT(appID, key, time.Now())
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{"url": hookURL, "content_type": "json", "secret": secret, "insecure_ssl": "0"})
	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, APIURL+"/app/hook/config", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "riffle-setup")
	resp, err := (&http.Client{Timeout: httpTimeout}).Do(req)
	if err != nil {
		return fmt.Errorf("PATCH /app/hook/config: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 == 2 {
		return nil
	}
	// The body names the problem; it never contains the secret.
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	msg := strings.TrimSpace(string(raw))
	var e struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Message != "" {
		msg = e.Message
	}
	if len(msg) > 300 {
		msg = msg[:300]
	}
	return fmt.Errorf("GitHub answered %d to PATCH /app/hook/config: %s", resp.StatusCode, msg)
}
