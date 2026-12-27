package main

import (
	"errors"
	"sync"
	"testing"
	"time"
)

type recordedCall struct {
	cmd  string
	args map[string]any
}

type mockBackend struct {
	mu        sync.Mutex
	mode      string
	caps      []string
	areas     []string
	calls     []recordedCall
	responses map[string]map[string]any
	err       error
}

func newMockBackend() *mockBackend {
	return &mockBackend{mode: "read", responses: make(map[string]map[string]any)}
}

func (m *mockBackend) GetMode() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.mode
}

func (m *mockBackend) GetCapabilities() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.caps...)
}

func (m *mockBackend) GetStorageAreas() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.areas...)
}

func (m *mockBackend) Call(cmd string, args map[string]any, failClosed string) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, recordedCall{cmd: cmd, args: args})
	if m.err != nil {
		return nil, m.err
	}
	if response, ok := m.responses[cmd]; ok {
		return response, nil
	}
	return nil, errors.New(failClosed)
}

func (m *mockBackend) callCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.calls)
}

func TestAddonBackendRoundTripAndConsent(t *testing.T) {
	sent := make(chan map[string]any, 1)
	backend := newAddonBackend(func(message map[string]any) error {
		sent <- message
		return nil
	})
	backend.onMessage(map[string]any{
		"t":              "capabilities",
		"dataCollection": []any{"authenticationInfo", "authenticationInfo", "unknown"},
		"storageAreas":   []any{"local", "cookie"},
	})
	backend.onMessage(map[string]any{"t": "mode", "v": "write"})
	if backend.GetMode() != "write" || len(backend.GetCapabilities()) != 1 || len(backend.GetStorageAreas()) != 2 {
		t.Fatalf("consent normalization failed: mode=%s caps=%v areas=%v", backend.GetMode(), backend.GetCapabilities(), backend.GetStorageAreas())
	}

	result := make(chan map[string]any, 1)
	errCh := make(chan error, 1)
	go func() {
		value, err := backend.Call("tabs/list", map[string]any{}, "failed")
		if err != nil {
			errCh <- err
			return
		}
		result <- value
	}()

	var request map[string]any
	select {
	case request = <-sent:
	case <-time.After(2 * time.Second):
		t.Fatal("request was not sent")
	}
	id, ok := request["id"].(int)
	if !ok {
		t.Fatalf("request id has type %T", request["id"])
	}
	backend.onMessage(map[string]any{"t": "resp", "id": id, "ok": true, "result": map[string]any{"tabs": []any{}}})
	select {
	case value := <-result:
		if _, ok := value["tabs"]; !ok {
			t.Fatalf("unexpected result: %v", value)
		}
	case err := <-errCh:
		t.Fatal(err)
	case <-time.After(2 * time.Second):
		t.Fatal("response did not complete call")
	}
}

func TestBackendResponseValidationFailsClosed(t *testing.T) {
	mock := newMockBackend()
	mock.responses["tabs/list"] = map[string]any{"tabs": []any{map[string]any{"tabId": 1}}}
	if _, err := callBackend(mock, "tabs/list", map[string]any{}, "invalid tabs", nil); err == nil {
		t.Fatal("invalid tab response was accepted")
	}

	mock.responses["tabs/navigate"] = map[string]any{
		"tab":        map[string]any{"tabId": 7, "url": "https://before.example", "title": "before", "active": true},
		"tabAfter":   nil,
		"navigation": "committed",
	}
	if _, err := callBackend(mock, "tabs/navigate", map[string]any{"tabId": 7}, "invalid navigation", nil); err == nil {
		t.Fatal("committed navigation with null tabAfter was accepted")
	}
}
