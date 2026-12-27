package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/config"
	"github.com/sh-sunfaded/rinka/native-host/internal/tools"
)

type fakeBackend struct{}

func (fakeBackend) GetMode() string { return "read" }
func (fakeBackend) GetCapabilities() []string { return nil }
func (fakeBackend) GetStorageAreas() []string { return nil }
func (fakeBackend) Call(string, map[string]any, string) (map[string]any, error) {
	return map[string]any{"tabs": []any{}}, nil
}

func testDeps(t *testing.T) tools.Deps {
	t.Helper()
	home := t.TempDir()
	cfg, err := config.ValidateEnvironment(map[string]string{"RINKA_TOKEN": strings.Repeat("x", 40)}, home)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Port = 0
	return tools.Deps{Config: cfg, Audit: audit.New(cfg.AuditPath, func() string { return "2026-12-27T00:00:00.000Z" }), Backend: fakeBackend{}, Now: func() int64 { return 0 }}
}

func TestRPCInitializeListAndNotification(t *testing.T) {
	deps := testDeps(t)
	initialized, err := HandleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": float64(1), "method": "initialize"}, deps)
	if err != nil {
		t.Fatal(err)
	}
	result := initialized["result"].(map[string]any)
	if result["protocolVersion"] != SupportedProtocol {
		t.Fatalf("initialize=%v", initialized)
	}
	listed, err := HandleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": float64(2), "method": "tools/list"}, deps)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(listed["result"].(map[string]any)["tools"].([]tools.ToolDef)); got != 27 {
		t.Fatalf("tools=%d", got)
	}
	notification, err := HandleRPCMessage(map[string]any{"jsonrpc": "2.0", "method": "ping"}, deps)
	if err != nil || notification != nil {
		t.Fatalf("notification=%v err=%v", notification, err)
	}
}

func TestRPCErrorsAndToolErrorShape(t *testing.T) {
	deps := testDeps(t)
	missing, _ := HandleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": float64(1), "method": "unknown"}, deps)
	if missing["error"].(map[string]any)["code"] != float64(-32601) {
		t.Fatalf("missing method=%v", missing)
	}
	toolError, _ := HandleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": float64(2), "method": "tools/call", "params": map[string]any{"name": "read_tab", "arguments": map[string]any{}}}, deps)
	result := toolError["result"].(map[string]any)
	if result["isError"] != true {
		t.Fatalf("tool error=%v", toolError)
	}
}

func TestTokenAndOriginChecks(t *testing.T) {
	token := strings.Repeat("x", 40)
	if !TokenMatches(token, token) || TokenMatches("short", token) || TokenMatches("", token) {
		t.Fatal("token comparison mismatch")
	}
	for _, origin := range []string{"http://localhost:3000", "https://127.0.0.1", "https://chat.mistral.ai", "https://vibe.mistral.ai"} {
		if !OriginAllowed(origin) {
			t.Errorf("origin rejected: %s", origin)
		}
	}
	for _, origin := range []string{"https://example.com", "https://chat.mistral.ai.evil.example", "http://0.0.0.0"} {
		if OriginAllowed(origin) {
			t.Errorf("origin accepted: %s", origin)
		}
	}
}

func TestHTTPAuthenticationBodyLimitAndJSONErrors(t *testing.T) {
	deps := testDeps(t)
	handler := NewHandler(deps)
	token := deps.Config.Token
	request := func(method, path, body, origin, bearer string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		return res
	}
	if res := request("GET", "/mcp", "", "", token); res.Code != 404 {
		t.Fatalf("GET status=%d", res.Code)
	}
	if res := request("POST", "/mcp", "{}", "https://example.com", token); res.Code != 403 {
		t.Fatalf("origin status=%d", res.Code)
	}
	if res := request("POST", "/mcp", "{}", "", "wrong"); res.Code != 401 {
		t.Fatalf("token status=%d", res.Code)
	}
	ping := `{"jsonrpc":"2.0","id":1,"method":"ping"}`
	if res := request("POST", "/mcp", ping, "", token); res.Code != 200 {
		t.Fatalf("ping status=%d body=%s", res.Code, res.Body.String())
	}
	notification := `{"jsonrpc":"2.0","method":"ping"}`
	if res := request("POST", "/mcp", notification, "", token); res.Code != 202 {
		t.Fatalf("notification status=%d", res.Code)
	}
	if res := request("POST", "/mcp", "{", "", token); res.Code != 400 || !strings.Contains(res.Body.String(), "-32700") {
		t.Fatalf("parse status=%d body=%s", res.Code, res.Body.String())
	}
	large := `{"jsonrpc":"2.0","id":1,"method":"ping","padding":"` + strings.Repeat("x", 1024*1024) + `"}`
	if res := request("POST", "/mcp", large, "", token); res.Code != 413 {
		t.Fatalf("large body status=%d", res.Code)
	}
}

func TestHTTPResponseIsJSON(t *testing.T) {
	deps := testDeps(t)
	req := httptest.NewRequest("POST", "/mcp", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	req.Header.Set("Authorization", "Bearer "+deps.Config.Token)
	res := httptest.NewRecorder()
	NewHandler(deps).ServeHTTP(res, req)
	var body map[string]any
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if res.Header().Get("Cache-Control") != "no-store" || body["jsonrpc"] != "2.0" {
		t.Fatalf("headers=%v body=%v", res.Header(), body)
	}
}
