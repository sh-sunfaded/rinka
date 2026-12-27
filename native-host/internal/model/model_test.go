package model

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestRequireAddonPage(t *testing.T) {
	req := PageRequest{Offset: 2, Limit: 3, Explicit: true}
	next := int64(5)
	page := AddonPage{Offset: 2, Total: 10, Truncated: true, NextOffset: &next}
	raw := map[string]any{"offset": float64(2), "total": float64(10), "truncated": true, "nextOffset": float64(5)}
	got, err := RequireAddonPage(raw, req, "cde")
	if err != nil {
		t.Fatal(err)
	}
	if got.Offset != page.Offset || got.Total != page.Total || got.Truncated != page.Truncated || got.NextOffset == nil || page.NextOffset == nil || *got.NextOffset != *page.NextOffset {
		t.Fatalf("page=%+v want=%+v", got, page)
	}
	if _, err := RequireAddonPage(raw, PageRequest{Offset: 1, Limit: 3}, "cde"); err == nil {
		t.Fatal("mismatched offset was accepted")
	}
	if _, err := RequireAddonPage(raw, req, "cd"); err == nil {
		t.Fatal("mismatched code-point window was accepted")
	}
}

func TestOperationNavigationGuard(t *testing.T) {
	tab := map[string]any{"tabId": float64(7), "url": "https://example.invalid/", "title": "例", "active": true}
	valid := map[string]any{"tab": tab, "tabAfter": tab, "navigation": "committed"}
	if _, ok := Operation(valid, 7); !ok {
		t.Fatal("valid operation was rejected")
	}
	if _, ok := Operation(valid, 8); ok {
		t.Fatal("mismatched tabId was accepted")
	}
	invalid := map[string]any{"tab": tab, "tabAfter": nil, "navigation": "committed"}
	if _, ok := Operation(invalid, 7); ok {
		t.Fatal("nil tabAfter with committed state was accepted")
	}
}

func TestMacroStepShape(t *testing.T) {
	var step MacroStep
	if err := json.Unmarshal([]byte(`{"call":"read_tab","args":{"offset":1}}`), &step); err != nil {
		t.Fatal(err)
	}
	if step.Call != "read_tab" || step.Args["offset"] != float64(1) {
		t.Fatalf("unexpected step: %+v", step)
	}
	for _, raw := range []string{`{"call":"read_tab"}`, `{"call":"","args":{}}`, `{"call":"read_tab","args":[]}`} {
		if err := json.Unmarshal([]byte(raw), &step); err == nil {
			t.Fatalf("invalid step was accepted: %s", raw)
		}
	}
}

func TestMarshalDoesNotEscapeHTML(t *testing.T) {
	got, err := Marshal(map[string]any{"html": "<tag>"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "<tag>") || strings.Contains(string(got), `\u003c`) {
		t.Fatalf("unexpected JSON: %s", got)
	}
}

func TestStringLengthUsesUTF16CodeUnits(t *testing.T) {
	if got := StringLength("A😀B"); got != 4 {
		t.Fatalf("length=%d", got)
	}
	if !utf8.ValidString("A😀B") {
		t.Fatal("invalid test string")
	}
}
