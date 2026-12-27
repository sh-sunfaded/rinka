package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const secret = "a4-mock-bearer-secret-0123456789abcdef"

type seen struct{ method, url, auth, origin, ctype, body string }

type mock struct {
	*httptest.Server
	mu   sync.Mutex
	seen []seen
}

func startMock(t *testing.T, version, redirect string) *mock {
	m := &mock{}
	m.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		m.mu.Lock()
		m.seen = append(m.seen, seen{r.Method, r.RequestURI, r.Header.Get("Authorization"), r.Header.Get("Origin"), r.Header.Get("Content-Type"), string(b)})
		m.mu.Unlock()
		switch {
		case r.RequestURI == "/slow":
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		case r.RequestURI == "/redirect":
			w.Header().Set("Location", redirect)
			w.WriteHeader(302)
			return
		}
		if s := regexp.MustCompile(`^/status/(\d+)$`).FindStringSubmatch(r.RequestURI); s != nil {
			n, _ := strconv.Atoi(s[1])
			w.WriteHeader(n)
			io.WriteString(w, `{"error":"mock status","secret":"`+secret+`"}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+secret {
			w.WriteHeader(401)
			return
		}
		var rpc struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
		}
		json.Unmarshal(b, &rpc)
		switch rpc.Method {
		case "ping":
			io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
		case "initialize":
			io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"rinka","version":"`+version+`"}}}`)
		case "tools/list":
			io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[`+strings.TrimSuffix(strings.Repeat(`{"name":"t","description":"mock"},`, 27), ",")+`]}}`)
		}
	}))
	t.Cleanup(m.Close)
	return m
}

func (m *mock) port() string { return m.URL[strings.LastIndex(m.URL, ":")+1:] }

func (m *mock) requests() []seen {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]seen{}, m.seen...)
}

// fakeTools wraps the real network but records/fakes tailscale and certificate lookups.
type fakeTools struct {
	RealNetwork
	log      []string
	rewrite  map[string]string
	notAfter time.Time
}

func (f *fakeTools) Post(url string, h [][2]string, body string, d time.Duration) (int, []byte, int) {
	if to, ok := f.rewrite[url]; ok {
		url = to
	}
	return f.RealNetwork.Post(url, h, body, d)
}
func (f *fakeTools) Tailscale() (string, bool) {
	f.log = append(f.log, "tailscale funnel status")
	return "mock funnel status\n", true
}
func (f *fakeTools) CertNotAfter(host string) (time.Time, bool) {
	f.log = append(f.log, "cert "+host)
	return f.notAfter, true
}
func (f *fakeTools) Now() time.Time { return time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC) }

func run(t *testing.T, net Network, env map[string]string, args ...string) (int, string) {
	t.Helper()
	var out strings.Builder
	e := &Env{
		Args:    args,
		Getenv:  func(k string) (string, bool) { v, ok := env[k]; return v, ok },
		Stdin:   strings.NewReader(""),
		Stdout:  &out,
		Stderr:  &out,
		RunHost: func() int { out.WriteString("HOST"); return 0 },
		Net:     net,
	}
	return Main(e), out.String()
}

func baseEnv(t *testing.T, port string) map[string]string {
	return map[string]string{"HOME": t.TempDir(), "RINKA_HOST": "127.0.0.1", "RINKA_PORT": port, "RINKA_TOKEN": secret}
}

func requireTerms(t *testing.T, text string, terms ...string) {
	t.Helper()
	for _, term := range terms {
		if !strings.Contains(text, term) {
			t.Fatalf("missing %q in\n%s", term, text)
		}
	}
	if strings.Contains(text, secret) {
		t.Fatalf("secret leaked:\n%s", text)
	}
}

func TestCheckSendsFixedRequest(t *testing.T) {
	m := startMock(t, "0", "")
	code, out := run(t, RealNetwork{}, baseEnv(t, m.port()), "check", m.URL+"/mcp")
	if code != 0 {
		t.Fatal(out)
	}
	requireTerms(t, out, "200", "host・トークン・Origin")
	got := m.requests()
	if len(got) != 1 || got[0] != (seen{"POST", "/mcp", "Bearer " + secret, "https://chat.mistral.ai", "application/json", `{"jsonrpc":"2.0","id":1,"method":"ping"}`}) {
		t.Fatalf("%+v", got)
	}
}

func TestCheckClassifiesStatusRedirectTimeout(t *testing.T) {
	target := startMock(t, "0", "")
	m := startMock(t, "0", target.URL+"/mcp")
	env := baseEnv(t, m.port())
	for status, term := range map[int]string{401: "トークン", 403: "Origin/上流経路", 404: "POST /mcp", 500: "想定外"} {
		code, out := run(t, RealNetwork{}, env, "check", m.URL+"/status/"+strconv.Itoa(status))
		if code == 0 {
			t.Fatalf("HTTP %d accepted", status)
		}
		requireTerms(t, out, term)
	}
	code, out := run(t, RealNetwork{}, env, "check", m.URL+"/redirect")
	if code == 0 || len(target.requests()) != 0 {
		t.Fatalf("redirect followed: %s", out)
	}
	requireTerms(t, out, "想定外の応答 302")
	if testing.Short() {
		return
	}
	code, out = run(t, RealNetwork{}, env, "check", m.URL+"/slow")
	if code == 0 {
		t.Fatal(out)
	}
	requireTerms(t, out, "host/上流経路落ち", "curl終了コード 28")
	code, out = run(t, RealNetwork{}, baseEnv(t, "1"), "check")
	if code != 1 {
		t.Fatal(out)
	}
	requireTerms(t, out, "http://127.0.0.1:1/mcp へ接続できません（curl終了コード 7）")
}

func TestCheckTokenFile(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir(), "RINKA_PORT": "1"}
	code, out := run(t, RealNetwork{}, env, "check")
	if code != 1 || !strings.Contains(out, "トークンファイルがありません（"+env["HOME"]+"/.config/rinka/token）。rinka-host token で生成してください") {
		t.Fatal(code, out)
	}
}

func TestDiagnoseGeneric(t *testing.T) {
	m := startMock(t, secret, "")
	env := baseEnv(t, m.port())
	code, out := run(t, RealNetwork{}, env, "diagnose", m.URL+"/mcp")
	if code != 0 {
		t.Fatal(out)
	}
	requireTerms(t, out, "L1 host到達: OK", "L2 トークン: OK", "L3 handshake: OK", "L3 tools/list: 27", "L4 上流経路", "L5 Vibe Work側登録")
	if strings.Contains(out, "funnel") {
		t.Fatal(out)
	}
	reqs := m.requests()
	if len(reqs) != 5 {
		t.Fatalf("%d requests", len(reqs))
	}
	for _, r := range reqs {
		if r.auth != "Bearer "+secret && r.auth != "Bearer diagnose-dummy" {
			t.Fatal(r.auth)
		}
	}
	code, out = run(t, RealNetwork{}, env, "diagnose")
	if code != 0 {
		t.Fatal(out)
	}
	requireTerms(t, out, "L4 上流経路: SKIP", "L5 Vibe Work側登録")

	f := &fakeTools{rewrite: map[string]string{"https://example.ts.net/mcp": m.URL + "/mcp"}}
	code, out = run(t, f, env, "diagnose", "https://example.ts.net/mcp")
	if code != 0 || len(f.log) != 0 {
		t.Fatalf("generic diagnose touched tailscale: %v\n%s", f.log, out)
	}

	code, out = run(t, RealNetwork{}, baseEnv(t, "1"), "diagnose")
	if code != 1 {
		t.Fatal(out)
	}
	requireTerms(t, out, "L1 host到達: FAIL")
}

func TestDiagnoseTailscale(t *testing.T) {
	m := startMock(t, "0", "")
	f := &fakeTools{rewrite: map[string]string{"https://example.ts.net/mcp": m.URL + "/mcp"}, notAfter: time.Date(2027, 12, 31, 23, 59, 59, 0, time.UTC)}
	code, out := run(t, f, baseEnv(t, m.port()), "diagnose", "--tailscale", "https://example.ts.net/mcp")
	if code != 0 {
		t.Fatal(out)
	}
	requireTerms(t, out, "L4 Tailscale: https://example.ts.net/mcp → HTTP 200", "  tailscale funnel status:\n    mock funnel status\n",
		"L4 Tailscale証明書: example.ts.net の残り約 395 日")
	if strings.Join(f.log, ";") != "tailscale funnel status;cert example.ts.net" {
		t.Fatal(f.log)
	}
}

func TestDiagnosticURLRules(t *testing.T) {
	env := baseEnv(t, "1")
	for _, c := range []struct {
		args []string
		term string
	}{
		{[]string{"check", "https://user:pass@127.0.0.1:1/mcp"}, "userinfo"},
		{[]string{"check", "file:///etc/passwd"}, "HTTP(S)"},
		{[]string{"diagnose", "http://127.0.0.1:1/mcp", "--tailscale"}, "使い方"},
		{[]string{"check", "a", "b"}, "使い方"},
		{[]string{"check", "http://example.com/mcp"}, "HTTPS"},
		{[]string{"check", "https://127.0.0.1:1/mcp?token=" + secret}, "query"},
		{[]string{"check", "https://h/m p"}, "空白"},
		{[]string{"check", "https://h:0/mcp"}, "1〜65535"},
		{[]string{"check", "https://h:123456/mcp"}, "1〜65535"},
		{[]string{"check", "https://[::1/mcp"}, "bracket"},
		{[]string{"check", "https:///mcp"}, "hostが空"},
	} {
		code, out := run(t, RealNetwork{}, env, c.args...)
		if code != 64 {
			t.Fatalf("%v: exit %d", c.args, code)
		}
		requireTerms(t, out, c.term)
	}
	if msg := validateDiagnosticURL("http://[::1]:8765/mcp"); msg != "" {
		t.Fatal(msg)
	}
}

func TestTokenAndDispatch(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"HOME": home}
	code, out := run(t, nil, env, "token")
	path := filepath.Join(home, ".config/rinka/token")
	if code != 0 || out != "rinka: トークンを "+path+" に生成しました（0600）\n" {
		t.Fatal(code, out)
	}
	b, _ := os.ReadFile(path)
	st, _ := os.Stat(path)
	if len(b) != 45 || b[44] != '\n' || st.Mode().Perm() != 0o600 {
		t.Fatalf("%q %v", b, st.Mode())
	}
	// Firefox passes the manifest path and extension id: that starts the host.
	if code, out := run(t, nil, env, "/path/rinka.json", "{05d1c7e7-a96a-4750-9202-388d104b2ab6}"); code != 0 || out != "HOST" {
		t.Fatal(out)
	}
	if code, out := run(t, nil, env); code != 0 || out != "HOST" {
		t.Fatal(out)
	}
	code, out = run(t, nil, map[string]string{"HOME": home}, "macro", "list")
	if code != 0 || out != "[]\n" {
		t.Fatal(code, out)
	}
	code, out = run(t, nil, map[string]string{"HOME": home, "RINKA_MACROS_PATH": "rel.json"}, "macro", "list")
	if code != 1 || out != "rinka: macro 保存先は絶対pathにしてください\n" {
		t.Fatal(code, out)
	}
	code, out = run(t, nil, map[string]string{}, "macro", "list")
	if code != 1 || out != "rinka: HOMEが未設定です\n" {
		t.Fatal(code, out)
	}
}
