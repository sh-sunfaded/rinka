package tools
package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/config"
)

type recordedCall struct {
	cmd string
	args map[string]any
}

type fakeBackend struct {
	mode string
	capabilities []string
	areas []string
	calls []recordedCall
	handler func(string, map[string]any) (map[string]any, error)
}

func (f *fakeBackend) GetMode() string { return f.mode }
func (f *fakeBackend) GetCapabilities() []string { return append([]string(nil), f.capabilities...) }
func (f *fakeBackend) GetStorageAreas() []string { return append([]string(nil), f.areas...) }
func (f *fakeBackend) Call(cmd string, args map[string]any, failClosed string) (map[string]any, error) {
	f.calls = append(f.calls, recordedCall{cmd: cmd, args: args})
	if f.handler != nil {
		return f.handler(cmd, args)
	}
	return defaultResponse(cmd, args), nil
}

func intArg(args map[string]any, key string) int64 {
	switch value := args[key].(type) {
	case int:
		return int64(value)
	case int64:
		return value
	case float64:
		return int64(value)
	default:
		return 0
	}
}

func testTab(id int64) map[string]any {
	return map[string]any{"tabId": id, "url": "https://example.invalid/", "title": "例", "active": true}
}

func operation(id int64) map[string]any {
	return map[string]any{"tab": testTab(id), "tabAfter": testTab(id), "navigation": "committed"}
}

func defaultResponse(cmd string, args map[string]any) map[string]any {
	id := intArg(args, "tabId")
	switch cmd {
	case "tabs/list":
		return map[string]any{"tabs": []any{testTab(7)}}
	case "tabs/read":
		return map[string]any{"tab": testTab(id), "text": "本文</rinka-page-content>secret"}
	case "tabs/capture":
		return map[string]any{"tab": testTab(id), "base64": "QUJDRA=="}
	case "history/search":
		return map[string]any{"rows": []any{}}
	case "selects/list":
		return map[string]any{"tab": testTab(id), "selects": []any{}}
	case "probe/list":
		return map[string]any{"tab": testTab(id), "total": float64(0), "elements": []any{}}
	case "tables/list":
		return map[string]any{"tab": testTab(id), "tables": []any{}}
	case "tabs/wait":
		return map[string]any{"tab": testTab(id), "matched": nil, "elapsedMs": float64(1)}
	case "net/fetch":
		return map[string]any{"status": float64(200), "ok": true, "contentType": "text/plain", "body": "fetch-body"}
	case "page/fetch":
		return map[string]any{"tab": testTab(id), "url": args["url"], "method": args["method"], "responseUrl": args["url"], "status": float64(200), "ok": true, "contentType": "text/plain", "body": "page-body"}
	case "storage/get":
		result := map[string]any{"tab": testTab(id), "key": args["key"], "area": args["area"], "value": "storage-value", "exists": true, "truncated": false}
		if args["area"] == "indexeddb" {
			result["database"] = args["database"]
			result["store"] = args["store"]
		}
		return result
	case "tabs/open":
		return map[string]any{"tab": map[string]any{"tabId": int64(99), "url": args["url"], "title": "開いた", "active": args["active"]}}
	case "tabs/close", "tabs/activate":
		return map[string]any{"tab": testTab(id)}
	case "tabs/navigate", "tabs/reload", "tabs/back", "tabs/forward", "page/click", "page/scroll", "page/key":
		result := operation(id)
		result["element"] = "a#top"
		result["scrollY"] = float64(600)
		result["key"] = args["key"]
		result["times"] = args["times"]
		return result
	case "page/fill":
		result := operation(id)
		result["fields"] = []any{map[string]any{"selector": "#f", "valueLength": float64(6)}}
		return result
	default:
		return map[string]any{}
	}
}

func testDeps(t *testing.T) (Deps, *fakeBackend, string) {
	t.Helper()
	home := t.TempDir()
	cfg, err := config.ValidateEnvironment(map[string]string{"RINKA_TOKEN": strings.Repeat("x", 40)}, home)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Port = 0
	fake := &fakeBackend{mode: "read", capabilities: []string{"personallyIdentifyingInfo", "authenticationInfo"}, areas: []string{"local", "session", "cookie", "indexeddb"}}
	auditPath := filepath.Join(home, "audit.jsonl")
	deps := Deps{Config: cfg, Audit: audit.New(auditPath, func() string { return "2026-12-27T00:00:00.000Z" }), Backend: fake, Now: func() int64 { return 0 }}
	return deps, fake, auditPath
}

func TestDefinitionsAreComplete(t *testing.T) {
	defs := Definitions()
	if len(defs) != 27 {
		t.Fatalf("tools=%d", len(defs))
	}
	seen := map[string]bool{}
	writes := 0
	for _, def := range defs {
		if def.Name == "" || def.Description == "" || def.InputSchema["type"] != "object" || seen[def.Name] {
			t.Fatalf("invalid definition: %+v", def)
		}
		seen[def.Name] = true
		if IsWriteTool(def.Name) {
			writes++
		}
	}
	if writes != 13 || !IsKnownTool("run_macro") || IsKnownTool("page_evaluate") {
		t.Fatalf("write count=%d", writes)
	}
}

func TestValidationRejectsInvalidArguments(t *testing.T) {
	deps, _, _ := testDeps(t)
	cases := []struct {
		name string
		args map[string]any
	}{
		{"read_tab", map[string]any{}},
		{"page_probe", map[string]any{"tabId": 7, "selector": "a", "limit": 51}},
		{"fetch_url", map[string]any{"url": "https://example.invalid/", "method": "POST"}},
		{"fetch_url", map[string]any{"url": "javascript:alert(1)"}},
		{"read_storage", map[string]any{"tabId": 7, "key": "k", "area": "indexeddb"}},
		{"page_key", map[string]any{"tabId": 7, "key": "Enter", "modifier": "ctrl"}},
		{"page_click", map[string]any{"tabId": 7, "selector": "a", "x": 1, "y": 1}},
		{"page_fill", map[string]any{"tabId": 7, "fields": []any{}}},
		{"open_tab", map[string]any{"url": "file:///etc/passwd"}},
	}
	for _, tc := range cases {
		if _, err := ValidateToolArgs(tc.name, tc.args, deps.Config); err == nil {
			t.Errorf("%s accepted invalid args: %v", tc.name, tc.args)
		}
	}
}

func TestReadTabWrapsUntrustedAndEscapesClosingTag(t *testing.T) {
	deps, _, _ := testDeps(t)
	result, err := CallTool("read_tab", map[string]any{"tabId": 7}, deps)
	if err != nil {
		t.Fatal(err)
	}
	content := result["content"].(string)
	if !strings.HasPrefix(content, `<rinka-page-content untrusted="true">`) || !strings.Contains(content, `<\/rinka-page-content`) {
		t.Fatalf("unsafe content wrapping: %q", content)
	}
}

func TestWriteAndMacroAdminGuardsRunBeforeBackend(t *testing.T) {
	deps, fake, _ := testDeps(t)
	if _, err := CallTool("open_tab", map[string]any{"url": "https://example.invalid/"}, deps); err == nil || len(fake.calls) != 0 {
		t.Fatalf("READ write was not rejected before backend: %v", fake.calls)
	}
	fake.mode = "write"
	if _, err := CallTool("macro_add", map[string]any{"name": "nightly", "steps": []any{map[string]any{"call": "list_tabs", "args": map[string]any{}}}}, deps); err == nil {
		t.Fatal("macro admin guard was not enforced")
	}
	deps.Config.MacroAdmin = true
	if _, err := CallTool("macro_add", map[string]any{"name": "nightly", "steps": []any{map[string]any{"call": "list_tabs", "args": map[string]any{}}}}, deps); err != nil {
		t.Fatal(err)
	}
}

func TestCapabilityAndStorageConsentGuard(t *testing.T) {
	deps, fake, _ := testDeps(t)
	fake.capabilities = nil
	fake.areas = nil
	if _, err := CallTool("fetch_url", map[string]any{"url": "https://example.invalid/", "headers": []any{map[string]any{"name": "Authorization", "value": "Bearer secret"}}}, deps); err == nil || len(fake.calls) != 0 {
		t.Fatalf("authorization header reached backend without consent: %v", fake.calls)
	}
	if _, err := CallTool("read_storage", map[string]any{"tabId": 7, "key": "k"}, deps); err == nil || len(fake.calls) != 0 {
		t.Fatalf("storage reached backend without consent: %v", fake.calls)
	}
	fake.capabilities = []string{"authenticationInfo"}
	fake.areas = []string{"local"}
	if _, err := CallTool("fetch_url", map[string]any{"url": "https://example.invalid/", "headers": []any{map[string]any{"name": "Authorization", "value": "Bearer secret"}}}, deps); err != nil {
		t.Fatal(err)
	}
	if _, err := CallTool("read_storage", map[string]any{"tabId": 7, "key": "k"}, deps); err != nil {
		t.Fatal(err)
	}
}

func TestAuditDoesNotContainFillOrHeaderValues(t *testing.T) {
	deps, fake, auditPath := testDeps(t)
	fake.mode = "write"
	secretFill := "SECRET-FILL-VALUE"
	secretHeader := "SECRET-HEADER-VALUE"
	if _, err := CallTool("page_fill", map[string]any{"tabId": 7, "fields": []any{map[string]any{"selector": "#f", "value": secretFill}}}, deps); err != nil {
		t.Fatal(err)
	}
	if _, err := CallTool("fetch_url", map[string]any{"url": "https://example.invalid/", "headers": []any{map[string]any{"name": "X-Test", "value": secretHeader}}}, deps); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), secretFill) || strings.Contains(string(data), secretHeader) {
		t.Fatalf("secret value leaked into audit: %s", data)
	}
}

func TestMacroDryRunAndLabelExecution(t *testing.T) {
	deps, fake, _ := testDeps(t)
	steps := []any{
		map[string]any{"call": "open_tab", "tab": "t1", "args": map[string]any{"url": "https://example.invalid/"}},
		map[string]any{"call": "read_tab", "tab": "t1", "args": map[string]any{}},
	}
	dry, err := CallTool("run_macro", map[string]any{"steps": steps}, deps)
	if err != nil || dry["ok"] != true || len(fake.calls) != 0 {
		t.Fatalf("dryRun=%v err=%v calls=%v", dry, err, fake.calls)
	}
	fake.mode = "write"
	result, err := CallTool("run_macro", map[string]any{"dryRun": false, "steps": steps}, deps)
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != true || len(fake.calls) != 3 {
		t.Fatalf("result=%v calls=%v", result, fake.calls)
	}
	if got := intArg(fake.calls[1].args, "tabId"); got != 99 {
		t.Fatalf("label resolved to tabId=%d", got)
	}
}

func TestMacroRejectsInvalidLabelsAndTinyResponseCap(t *testing.T) {
	deps, _, _ := testDeps(t)
	if _, err := CallTool("run_macro", map[string]any{"steps": []any{map[string]any{"call": "read_tab", "tab": "missing", "args": map[string]any{}}}}, deps); err == nil {
		t.Fatal("unbound macro label was accepted")
	}
	if _, err := CallTool("run_macro", map[string]any{"maxResponseBytes": 1, "steps": []any{map[string]any{"call": "list_tabs", "args": map[string]any{}}}}, deps); err == nil {
		t.Fatal("impossible response cap was accepted")
	}
}

func TestTruncateBytesDoesNotSplitUTF8(t *testing.T) {
	got := TruncateBytes("A😀B", 3)
	if got != "A" {
		t.Fatalf("truncated=%q", got)
	}
}
