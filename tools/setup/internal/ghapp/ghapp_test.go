package ghapp

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"html"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestManifestMatchesWhatTheServicesNeed(t *testing.T) {
	m := Manifest("riffle-test", "http://203.0.113.10/")
	check := map[string]any{
		"name":            "riffle-test",
		"url":             "http://203.0.113.10/app",
		"hook_attributes": map[string]any{"url": "http://203.0.113.10/webhook", "active": true},
		"redirect_url":    "http://127.0.0.1:8765/callback",
		"callback_urls":   []string{"http://203.0.113.10/app/auth/callback"},
		"setup_url":       "http://203.0.113.10/app/setup",
		"public":          false,
		"default_permissions": map[string]string{
			"pull_requests": "write", "contents": "read", "statuses": "read",
			"metadata": "read", "checks": "write", "members": "read",
		},
		"default_events": []string{"pull_request", "push", "check_suite"},
	}
	for k, want := range check {
		if !reflect.DeepEqual(m[k], want) {
			t.Errorf("%s = %#v, want %#v", k, m[k], want)
		}
	}
	if _, err := json.Marshal(m); err != nil {
		t.Fatal(err)
	}
}

func TestNewAppURLPersonalAndOrganisation(t *testing.T) {
	if got := newAppURL("", "s1"); got != "https://github.com/settings/apps/new?state=s1" {
		t.Error(got)
	}
	if got := newAppURL("acme", "s1"); got != "https://github.com/organizations/acme/settings/apps/new?state=s1" {
		t.Error(got)
	}
}

func TestFormPagePostsTheEscapedManifest(t *testing.T) {
	page := formPage(manifest(`a"b<c>`, "http://x", 9000), "", "st")
	for _, s := range []string{`method=post action="https://github.com/settings/apps/new?state=st"`, "document.getElementById('f').submit()"} {
		if !strings.Contains(page, s) {
			t.Errorf("page lacks %q", s)
		}
	}
	if strings.Contains(page, `a"b<c>`) || strings.Contains(page, `a\"b`) && strings.Contains(page, "<c>") {
		t.Error("name not escaped")
	}
}

func testKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func writePEM(t *testing.T, k *rsa.PrivateKey, pkcs8 bool) string {
	t.Helper()
	block := &pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)}
	if pkcs8 {
		b, err := x509.MarshalPKCS8PrivateKey(k)
		if err != nil {
			t.Fatal(err)
		}
		block = &pem.Block{Type: "PRIVATE KEY", Bytes: b}
	}
	p := filepath.Join(t.TempDir(), "k.pem")
	if err := os.WriteFile(p, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func withAPI(t *testing.T, h http.HandlerFunc) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	old := APIURL
	APIURL = srv.URL
	t.Cleanup(func() { APIURL = old })
}

func TestMakeJWTClaimsAndSignature(t *testing.T) {
	k := testKey(t)
	tok, err := makeJWT("7", k, time.Unix(1000, 0))
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(tok, ".")
	dec := func(s string) []byte {
		b, err := base64.RawURLEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	if string(dec(parts[0])) != `{"alg":"RS256","typ":"JWT"}` {
		t.Errorf("header %s", dec(parts[0]))
	}
	if string(dec(parts[1])) != `{"iat":940,"exp":1540,"iss":"7"}` {
		t.Errorf("claims %s", dec(parts[1]))
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&k.PublicKey, crypto.SHA256, sum[:], dec(parts[2])); err != nil {
		t.Errorf("signature: %v", err)
	}
}

func TestUpdateHookPatchesURLAndSecret(t *testing.T) {
	for _, pkcs8 := range []bool{false, true} {
		k := testKey(t)
		var got map[string]string
		var method, path, auth string
		withAPI(t, func(w http.ResponseWriter, r *http.Request) {
			method, path, auth = r.Method, r.URL.Path, r.Header.Get("Authorization")
			json.NewDecoder(r.Body).Decode(&got)
			io.WriteString(w, `{"url":"http://203.0.113.10/webhook"}`)
		})
		err := UpdateHook(context.Background(), "7", writePEM(t, k, pkcs8), "http://203.0.113.10/webhook", "s3cret")
		if err != nil {
			t.Fatalf("pkcs8=%v: %v", pkcs8, err)
		}
		if method != http.MethodPatch || path != "/app/hook/config" || !strings.HasPrefix(auth, "Bearer ") {
			t.Errorf("request %s %s %q", method, path, auth)
		}
		want := map[string]string{"url": "http://203.0.113.10/webhook", "content_type": "json", "secret": "s3cret", "insecure_ssl": "0"}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("body %v", got)
		}
	}
}

func TestUpdateHookReportsGitHubsError(t *testing.T) {
	withAPI(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"message":"A JSON web token could not be decoded"}`)
	})
	err := UpdateHook(context.Background(), "7", writePEM(t, testKey(t), false), "http://h/webhook", "s3cret")
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "could not be decoded") {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "s3cret") {
		t.Fatal("secret in error")
	}
}

func TestUpdateHookBadKey(t *testing.T) {
	p := filepath.Join(t.TempDir(), "k.pem")
	os.WriteFile(p, []byte("nope"), 0o600)
	if err := UpdateHook(context.Background(), "7", p, "u", "s"); err == nil {
		t.Fatal("want error")
	}
}

const pemText = "-----BEGIN RSA PRIVATE KEY-----\nxyz\n-----END RSA PRIVATE KEY-----\n"

func conversionServer(t *testing.T, gotCode *string) {
	withAPI(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/conversions") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		*gotCode = strings.TrimSuffix(strings.TrimPrefix(r.URL.EscapedPath(), "/app-manifests/"), "/conversions")
		json.NewEncoder(w).Encode(map[string]any{
			"id": 42, "slug": "riffle-test", "client_id": "Iv23li0000", "client_secret": "cs-secret",
			"webhook_secret": "wh-secret", "pem": pemText, "html_url": "https://github.com/apps/riffle-test",
		})
	})
}

func TestCreateRunsTheManifestFlow(t *testing.T) {
	var code string
	conversionServer(t, &code)
	out := filepath.Join(t.TempDir(), "out")
	var log strings.Builder
	statuses := make(chan int, 2)
	open := func(start string) error {
		go func() {
			resp, err := http.Get(start)
			if err != nil {
				t.Error(err)
				return
			}
			page, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			m := regexp.MustCompile(`action="([^"]+)"`).FindStringSubmatch(string(page))
			if m == nil {
				t.Error("no form action")
				return
			}
			action, _ := url.Parse(html.UnescapeString(m[1]))
			if action.Path != "/organizations/acme/settings/apps/new" {
				t.Errorf("action %s", action)
			}
			state := action.Query().Get("state")
			for _, st := range []string{"wrong", state} {
				resp, err := http.Get(start + "callback?code=abc%2F123&state=" + url.QueryEscape(st))
				if err != nil {
					t.Error(err)
					return
				}
				resp.Body.Close()
				statuses <- resp.StatusCode
			}
		}()
		return nil
	}
	creds, err := Create(context.Background(), CreateOptions{Name: "riffle-test", BaseURL: "http://h", Owner: "acme", OutDir: out, OpenBrowser: open, Log: &log})
	if err != nil {
		t.Fatal(err)
	}
	if s := <-statuses; s != http.StatusBadRequest {
		t.Errorf("wrong state answered %d", s)
	}
	if code != "abc%2F123" {
		t.Errorf("code sent as %q", code)
	}
	pemPath := filepath.Join(out, "github-app.pem")
	if creds != (Credentials{ID: "42", Slug: "riffle-test", ClientID: "Iv23li0000", ClientSecret: "cs-secret", PEMPath: pemPath}) {
		t.Errorf("creds %+v", creds)
	}
	envPath := filepath.Join(out, "github-app.env")
	for _, p := range []string{envPath, pemPath} {
		fi, err := os.Stat(p)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", p, fi.Mode(), err)
		}
	}
	env, _ := os.ReadFile(envPath)
	lines := map[string]string{}
	for _, l := range strings.Split(strings.TrimSpace(string(env)), "\n") {
		k, v, _ := strings.Cut(l, "=")
		lines[k] = v
	}
	if lines["GITHUB_APP_ID"] != "'42'" || lines["GITHUB_CLIENT_SECRET"] != "'cs-secret'" || lines["GITHUB_APP_PRIVATE_KEY_FILE"] != "'"+pemPath+"'" {
		t.Errorf("env %v", lines)
	}
	if strings.Contains(string(env), "wh-secret") {
		t.Error("webhook secret kept")
	}
	if b, _ := os.ReadFile(pemPath); string(b) != pemText {
		t.Error("pem content")
	}
	if strings.Contains(log.String(), "cs-secret") || strings.Contains(log.String(), "xyz") {
		t.Error("secret logged")
	}
}

func TestCreatePortBusy(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	_, err = Create(context.Background(), CreateOptions{Name: "n", BaseURL: "http://h", Port: port, OutDir: t.TempDir()})
	if err == nil || !strings.Contains(err.Error(), "MANIFEST_PORT") {
		t.Fatalf("err = %v", err)
	}
}

func TestCreateTimesOut(t *testing.T) {
	old := Timeout
	Timeout = 50 * time.Millisecond
	defer func() { Timeout = old }()
	_, err := Create(context.Background(), CreateOptions{Name: "n", BaseURL: "http://h", OutDir: t.TempDir()})
	if err == nil || !strings.Contains(err.Error(), "no answer from GitHub") {
		t.Fatalf("err = %v", err)
	}
}
