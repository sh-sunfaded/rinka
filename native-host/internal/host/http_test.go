package host

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

const testToken = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

// stubBackend answers list_tabs only; every other call fails.
type stubBackend struct{ mode string }

func stubErr() error { return fail("stub") }

func (s *stubBackend) GetMode() string           { return s.mode }
func (s *stubBackend) GetCapabilities() []string { return []string{} }
func (s *stubBackend) GetStorageAreas() []string { return []string{} }
func (s *stubBackend) ListTabs() (*Object, error) {
	return obj("tabs", []any{obj("tabId", 7.0, "url", "https://example.invalid/a", "title", "A", "active", true)}), nil
}
func (s *stubBackend) ReadTab(float64, *PageRequest) (*Object, error)      { return nil, stubErr() }
func (s *stubBackend) Screenshot(float64) (*Object, error)                 { return nil, stubErr() }
func (s *stubBackend) SearchHistory(string, float64) ([]any, error)        { return nil, stubErr() }
func (s *stubBackend) SelectOptions(float64, string) (*Object, error)      { return nil, stubErr() }
func (s *stubBackend) PageProbe(float64, string, float64) (*Object, error) { return nil, stubErr() }
func (s *stubBackend) TableRead(float64, string, float64) (*Object, error) { return nil, stubErr() }
func (s *stubBackend) WaitTab(float64, any, any, float64) (*Object, error) { return nil, stubErr() }
func (s *stubBackend) FetchURL(string, string, []any, *PageRequest) (*Object, error) {
	return nil, stubErr()
}
func (s *stubBackend) FetchPage(float64, string, string, *PageRequest) (*Object, error) {
	return nil, stubErr()
}
func (s *stubBackend) ReadStorage(float64, string, string, any, any, *PageRequest) (*Object, error) {
	return nil, stubErr()
}
func (s *stubBackend) OpenTab(string, bool) (*Object, error)        { return nil, stubErr() }
func (s *stubBackend) CloseTab(float64) (*Object, error)            { return nil, stubErr() }
func (s *stubBackend) ActivateTab(float64) (*Object, error)         { return nil, stubErr() }
func (s *stubBackend) NavigateTab(float64, string) (*Object, error) { return nil, stubErr() }
func (s *stubBackend) ReloadTab(float64, bool) (*Object, error)     { return nil, stubErr() }
func (s *stubBackend) GoTab(float64, string) (*Object, error)       { return nil, stubErr() }
func (s *stubBackend) PageClick(float64, *Object) (*Object, error)  { return nil, stubErr() }
func (s *stubBackend) PageFill(float64, []any, bool, []string) (*Object, error) {
	return nil, stubErr()
}
func (s *stubBackend) PageScroll(float64, string, float64) (*Object, error) { return nil, stubErr() }
func (s *stubBackend) PageKey(float64, string, float64) (*Object, error)    { return nil, stubErr() }

type nopAudit struct{}

func (nopAudit) Record(string, *Object, *AuditTag) {}

func testDeps(t *testing.T) *ToolDeps {
	c, err := ValidateEnvironment(NewEnv("RINKA_TOKEN", testToken), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return &ToolDeps{Config: c, Audit: nopAudit{}, Backend: &stubBackend{mode: "read"}, Now: func() float64 { return 0 }}
}

func post(t *testing.T, url string, headers map[string]string, body string) (int, http.Header, string) {
	t.Helper()
	req, _ := http.NewRequest("POST", url, strings.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, string(b)
}

func TestTokenMatches(t *testing.T) {
	tok := testToken
	other := strings.Repeat("y", 40)
	short := "xy"
	empty := ""
	for _, c := range []struct {
		in   *string
		want bool
	}{{&tok, true}, {&other, false}, {&short, false}, {&empty, false}, {nil, false}} {
		if TokenMatches(c.in, testToken) != c.want {
			t.Errorf("TokenMatches(%v) != %v", c.in, c.want)
		}
	}
}

func TestHTTPSurface(t *testing.T) {
	srv := httptest.NewServer(Handler(testDeps(t)))
	defer srv.Close()
	base := srv.URL + "/mcp"
	auth := map[string]string{"Authorization": "Bearer " + testToken, "Content-Type": "application/json"}
	with := func(k, v string) map[string]string {
		m := map[string]string{}
		for a, b := range auth {
			m[a] = b
		}
		m[k] = v
		return m
	}
	ping := `{"jsonrpc":"2.0","id":1,"method":"ping"}`

	if s, h, body := post(t, base, map[string]string{"Content-Type": "application/json"}, "{}"); s != 401 ||
		body != `{"error":"rinka: Bearer トークンが不正です"}` || h.Get("Content-Type") != "application/json" || h.Get("Cache-Control") != "no-store" {
		t.Fatalf("no bearer: %d %v %s", s, h, body)
	}
	if s, _, _ := post(t, base, with("Authorization", "Bearer "+testToken+"x"), ping); s != 401 {
		t.Fatal("wrong token must be 401")
	}
	if s, _, _ := post(t, base, with("Authorization", "Bearer  "+testToken+" "), ping); s != 200 {
		t.Fatal("bearer value is trimmed")
	}
	req, _ := http.NewRequest("GET", base, nil)
	if resp, _ := http.DefaultClient.Do(req); resp.StatusCode != 404 {
		t.Fatal("GET must be 404")
	}
	if s, _, body := post(t, srv.URL+"/mcp?x=1", auth, ping); s != 404 || !strings.Contains(body, "POST /mcp") {
		t.Fatal("only the exact /mcp path is served")
	}
	for origin, want := range map[string]int{
		"https://evil.example": 403, "http://localhost:1234": 200, "HTTP://LOCALHOST": 200, "http://[::1]:9": 200,
		"https://127.0.0.1": 200, "https://chat.mistral.ai": 200, "https://vibe.mistral.ai": 200,
		"https://chat.mistral.ai.evil.example": 403, "http://chat.mistral.ai": 403, "https://chat.mistral.ai:8443": 403,
		"https://evil.example/chat.mistral.ai": 403, "http://localhost:12a": 403, "null": 403,
	} {
		if s, _, _ := post(t, base, with("Origin", origin), ping); s != want {
			t.Errorf("Origin %q: %d, want %d", origin, s, want)
		}
	}
	if s, _, body := post(t, base, auth, "{oops"); s != 400 ||
		body != `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"rinka: JSONパース失敗（Parse error）"}}` {
		t.Fatalf("broken json: %d %s", s, body)
	}
	if s, _, body := post(t, base, auth, strings.Repeat(" ", bodyMax+1)); s != 413 || !strings.Contains(body, "大きすぎます") {
		t.Fatalf("body over 1MiB: %d %s", s, body)
	}
	if s, _, _ := post(t, base, auth, ping+strings.Repeat(" ", bodyMax-len(ping))); s != 200 {
		t.Fatalf("body of exactly 1MiB: %d", s)
	}
	s, h, body := post(t, base, auth, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
	if s != 200 || h.Get("Mcp-Session-Id") != "" ||
		body != `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"rinka","version":"0.5.0"}}}` {
		t.Fatalf("initialize: %d %s", s, body)
	}
	s, _, body = post(t, base, auth, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}`)
	want := `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\"tabs\":[{\"tabId\":7,\"url\":\"https://example.invalid/a\",\"title\":\"A\",\"active\":true}]}"}],"structuredContent":{"tabs":[{"tabId":7,"url":"https://example.invalid/a","title":"A","active":true}]},"isError":false}}`
	if s != 200 || body != want {
		t.Fatalf("tools/call: %d %s", s, body)
	}
	if s, _, body := post(t, base, auth, `{"jsonrpc":"2.0","method":"notifications/initialized"}`); s != 202 || body != "" {
		t.Fatalf("notification: %d %q", s, body)
	}
	s, _, body = post(t, base, auth, `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)
	v, _ := jsonv.Parse(body)
	if s != 200 || len(record(record(v).Get("result")).Get("tools").([]any)) != 27 {
		t.Fatalf("tools/list: %d", s)
	}
}

func TestToolCatalogue(t *testing.T) {
	if len(Tools) != 27 || len(writeTools) != 13 {
		t.Fatalf("%d tools, %d write tools", len(Tools), len(writeTools))
	}
	reads := 0
	for _, n := range ToolNames {
		if n != "run_macro" && !IsWriteTool(n) {
			reads++
		}
	}
	if reads != 13 {
		t.Fatalf("%d read tools", reads)
	}
}
