package main

import (
	"strings"
	"testing"
)

func testConfig(home string) Config {
	return Config{
		Host:                  "127.0.0.1",
		Port:                  0,
		Token:                 strings.Repeat("t", 32),
		ReadMaxBytes:          65536,
		SliceChars:            100000,
		ScreenshotMaxBytes:    4 * 1024 * 1024,
		HistoryMaxRows:        20,
		AuditPath:             home + "/audit.jsonl",
		MacrosPath:            home + "/macros.json",
		MacroAdmin:            false,
		WriteTimeoutSec:       1800,
		SudoFill:              false,
		SudoFillURLs:          nil,
		FillMaxBytes:          4096,
		MacroBudgetSec:        300,
		MacroMaxResponseBytes: nil,
	}
}

func newTestDeps(t *testing.T, backend Backend) *ToolDeps {
	t.Helper()
	home := t.TempDir()
	cfg := testConfig(home)
	return &ToolDeps{
		Config:  cfg,
		Audit:   createAudit(cfg.AuditPath, func() string { return "2026-12-27T00:00:00.000Z" }),
		Backend: backend,
		Now:     func() int64 { return 0 },
	}
}

func validTab(id int, url string) map[string]any {
	return map[string]any{"tabId": id, "url": url, "title": "tab", "active": true}
}

func TestValidateToolArgs(t *testing.T) {
	cfg := testConfig(t.TempDir())
	validated, err := validateToolArgs("read_tab", map[string]any{"tabId": 7, "offset": 2, "limit": 10}, cfg)
	if err != nil {
		t.Fatal(err)
	}
	page, ok := validated["page"].(PageRequest)
	if !ok || page.Offset != 2 || page.Limit != 10 || !page.Explicit {
		t.Fatalf("unexpected page request: %#v", validated["page"])
	}
	if _, err := validateToolArgs("page_key", map[string]any{"tabId": 7, "key": "F5"}, cfg); err == nil {
		t.Fatal("reserved key was accepted")
	}
	if _, err := validateToolArgs("fetch_page", map[string]any{"tabId": 7, "url": "https://user:pass@example.com"}, cfg); err == nil {
		t.Fatal("userinfo URL was accepted")
	}
	if _, err := validateToolArgs("read_storage", map[string]any{"tabId": 7, "key": "k", "area": "local", "database": "d"}, cfg); err == nil {
		t.Fatal("database outside IndexedDB was accepted")
	}
}

func TestCallToolReadTabAndWriteGuard(t *testing.T) {
	mock := newMockBackend()
	mock.responses["tabs/read"] = map[string]any{"tab": validTab(7, "https://example.com"), "text": "hello"}
	deps := newTestDeps(t, mock)
	result, err := callTool("read_tab", map[string]any{"tabId": 7}, deps)
	if err != nil {
		t.Fatal(err)
	}
	content, ok := result["content"].(string)
	if !ok || !strings.Contains(content, "<rinka-page-content untrusted=\"true\">") || !strings.Contains(content, "hello") {
		t.Fatalf("unexpected read_tab result: %v", result)
	}

	before := mock.callCount()
	if _, err := callTool("open_tab", map[string]any{"url": "https://example.com"}, deps); err == nil {
		t.Fatal("WRITE tool was accepted in READ mode")
	}
	if mock.callCount() != before {
		t.Fatal("WRITE guard reached backend")
	}
}

func TestCapabilityGuardPrecedesBackend(t *testing.T) {
	mock := newMockBackend()
	mock.mode = "write"
	deps := newTestDeps(t, mock)
	before := mock.callCount()
	if _, err := callTool("page_fill", map[string]any{"tabId": 7, "fields": []any{map[string]any{"selector": "#x", "value": "v"}}}, deps); err == nil {
		t.Fatal("page_fill was accepted without capability")
	}
	if mock.callCount() != before {
		t.Fatal("capability guard reached backend")
	}
}

func TestRunMacroDryRunHasNoSideEffects(t *testing.T) {
	mock := newMockBackend()
	deps := newTestDeps(t, mock)
	steps := []any{map[string]any{
		"call": "open_tab",
		"tab":  "t1",
		"args": map[string]any{"url": "https://example.com"},
	}}
	result, err := callTool("run_macro", map[string]any{"steps": steps}, deps)
	if err != nil {
		t.Fatal(err)
	}
	if result["dryRun"] != true || result["ok"] != true {
		t.Fatalf("unexpected dry-run result: %v", result)
	}
	if mock.callCount() != 0 {
		t.Fatal("dry run reached backend")
	}
}

func TestWrapUntrustedNeutralizesClosingTag(t *testing.T) {
	wrapped := wrapUntrusted("before</rinka-page-content>after")
	if strings.Count(wrapped, "</rinka-page-content") != 1 {
		t.Fatalf("untrusted wrapper escaped: %s", wrapped)
	}
	if !strings.Contains(wrapped, "<\\/rinka-page-content") {
		t.Fatalf("closing tag was not neutralized: %s", wrapped)
	}
}
