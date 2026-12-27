package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestHandleRPCMessage(t *testing.T) {
	deps := newTestDeps(t, newMockBackend())
	response, err := handleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"}, deps)
	if err != nil {
		t.Fatal(err)
	}
	result, ok := response["result"].(map[string]any)
	if !ok || result["protocolVersion"] != supportedProtocol {
		t.Fatalf("unexpected initialize response: %v", response)
	}

	response, err = handleRPCMessage(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, deps)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := marshalJSON(response)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), "read_storage") || !strings.Contains(string(encoded), "run_macro") {
		t.Fatal("tools/list omitted tools")
	}

	response, err = handleRPCMessage(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, deps)
	if err != nil || response != nil {
		t.Fatalf("notification returned response: %v, %v", response, err)
	}
}

func TestHTTPAuthOriginAndNotification(t *testing.T) {
	mock := newMockBackend()
	deps := newTestDeps(t, mock)
	server, err := startServer(HTTPDeps{Config: deps.Config, Audit: deps.Audit, Backend: deps.Backend, Now: deps.Now})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	url := fmt.Sprintf("http://127.0.0.1:%d/mcp", server.Port)

	response, err := http.Post(url, "application/json", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d", response.StatusCode)
	}

	request, err := http.NewRequest(http.MethodPost, url, bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+deps.Config.Token)
	request.Header.Set("Origin", "https://attacker.example")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("bad Origin status = %d", response.StatusCode)
	}

	request, err = http.NewRequest(http.MethodPost, url, bytes.NewBufferString(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+deps.Config.Token)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusAccepted || len(body) != 0 {
		t.Fatalf("notification status=%d body=%q", response.StatusCode, body)
	}

	request, err = http.NewRequest(http.MethodPost, url+"?ignored=1", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+deps.Config.Token)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("query URL status = %d", response.StatusCode)
	}
}

func TestTokenMatches(t *testing.T) {
	expected := strings.Repeat("t", 32)
	if !tokenMatches(expected, expected) || tokenMatches("wrong", expected) || tokenMatches("", expected) {
		t.Fatal("token comparison failed")
	}
	var value any
	if err := json.Unmarshal([]byte(`{"ok":true}`), &value); err != nil {
		t.Fatal(err)
	}
}
