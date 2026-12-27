package audit

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixedClock() string { return "2026-12-27T00:00:00.000Z" }

func TestRecordKeepsOnlySafeArguments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	var stderr bytes.Buffer
	a := New(path, fixedClock, &stderr)
	a.Record("read_tab", map[string]any{
		"tabId": 7,
		"text": "page body must not be recorded",
		"nested": map[string]any{"secret": true},
		"valueLengths": []any{3, 4},
	})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var entry map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(data), &entry); err != nil {
		t.Fatal(err)
	}
	args := entry["args"].(map[string]any)
	if args["tabId"] != float64(7) || args["text"] != nil || args["nested"] != nil {
		t.Fatalf("unsafe audit args: %#v", args)
	}
	if entry["ts"] != fixedClock() || entry["tool"] != "read_tab" {
		t.Fatalf("unexpected entry: %#v", entry)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%o", info.Mode().Perm())
	}
}

func TestRecordClipsStringsAndWriteURL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	a := New(path, fixedClock)
	a.Record("open_tab", map[string]any{"url": strings.Repeat("x", 201)}, WriteTag{Write: true, URL: "https://example.invalid/"})
	data, _ := os.ReadFile(path)
	var entry map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(data), &entry); err != nil {
		t.Fatal(err)
	}
	args := entry["args"].(map[string]any)
	if got := args["url"].(string); len([]rune(got)) != 201 || !strings.HasSuffix(got, "…") {
		t.Fatalf("unclipped value length=%d", len([]rune(got)))
	}
	if entry["write"] != float64(1) || entry["url"] != "https://example.invalid/" {
		t.Fatalf("write tag missing: %#v", entry)
	}
}

func TestRotationSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	if err := os.WriteFile(path, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	New(path, fixedClock).Record("list_tabs", map[string]any{})
	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatalf("rotation file missing: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(data, []byte(`"tool":"list_tabs"`)) {
		t.Fatalf("new audit entry missing: %q", data)
	}
}
