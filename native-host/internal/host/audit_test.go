package host

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixedClock() string { return "2026-11-22T00:00:00.000Z" }

func TestAuditWritesArgsNotContent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sub", "audit.jsonl")
	a := NewAudit(path, fixedClock, nil)
	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("audit file must be created 0600: %v %v", st, err)
	}
	a.Record("read_tab", obj("tabId", 7.0), nil)
	a.Record("open_tab", obj("url", "https://x.example/p"), &AuditTag{Write: true, URL: "https://x.example/p"})
	a.Record("page_fill", obj("tabId", 7.0, "valueLengths", []any{5.0, 30.0}), &AuditTag{Write: true, URL: "https://x.example/"})
	a.Record("evil", obj("fields", []any{obj("selector", "a", "value", "leak")}, "n", nil), nil)
	a.Record("macro_add", obj("name", "m"), &AuditTag{Write: true})
	a.Record("long", obj("q", strings.Repeat("あ", 250)), &AuditTag{URL: "https://x.example/" + strings.Repeat("p", 300)})
	b, _ := os.ReadFile(path)
	lines := strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
	want := []string{
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"read_tab","args":{"tabId":7}}`,
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"open_tab","args":{"url":"https://x.example/p"},"write":1,"url":"https://x.example/p"}`,
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"page_fill","args":{"tabId":7,"valueLengths":[5,30]},"write":1,"url":"https://x.example/"}`,
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"evil","args":{"n":null}}`,
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"macro_add","args":{"name":"m"},"write":1}`,
		`{"ts":"2026-11-22T00:00:00.000Z","tool":"long","args":{"q":"` + strings.Repeat("あ", 200) + `…"},"url":"https://x.example/` + strings.Repeat("p", 200-len("https://x.example/")) + `…"}`,
	}
	if len(lines) != len(want) {
		t.Fatalf("lines %q", lines)
	}
	for i := range want {
		if lines[i] != want[i] {
			t.Errorf("line %d:\n got  %s\n want %s", i, lines[i], want[i])
		}
	}
	if strings.Contains(string(b), "leak") || strings.Contains(string(b), "selector") {
		t.Fatal("object array leaked into the audit log")
	}
}

func TestAuditRotatesAt64KiB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	a := NewAudit(path, fixedClock, nil)
	big := strings.Repeat("k", 120)
	for i := 0; i < 700; i++ {
		a.Record("search_history", obj("query", big, "limit", 20.0), nil)
	}
	old, err := os.Stat(path + ".1")
	if err != nil {
		t.Fatal("old log must move to .1")
	}
	if old.Size() < 64*1024 {
		t.Fatalf(".1 size %d", old.Size())
	}
	cur, _ := os.Stat(path)
	if cur.Size() >= 64*1024 || cur.Mode().Perm() != 0o600 {
		t.Fatalf("current log %d %v", cur.Size(), cur.Mode())
	}
}

func TestAuditFailureDoesNotStopHost(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "file")
	os.WriteFile(blocker, nil, 0o600)
	var log strings.Builder
	a := NewAudit(filepath.Join(blocker, "audit.jsonl"), fixedClock, &log)
	a.Record("read_tab", obj("tabId", 1.0, "secret", "SECRET-VALUE"), nil)
	if !strings.Contains(log.String(), "監査ログ") || strings.Contains(log.String(), "SECRET-VALUE") {
		t.Fatalf("stderr %q", log.String())
	}
}
