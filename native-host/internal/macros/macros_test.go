package macros

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fillSteps(value string) []any {
	return []any{map[string]any{
		"call": "page_fill",
		"args": map[string]any{"fields": []any{map[string]any{"selector": "#password", "value": value}}},
	}}
}

func TestAddListShowMaskAndDelete(t *testing.T) {
	path := filepath.Join(t.TempDir(), "macros.json")
	summary, err := Add(path, "nightly", fillSteps("secret"))
	if err != nil {
		t.Fatal(err)
	}
	if summary.Name != "nightly" || summary.StepCount != 1 || summary.Mode != "0600" {
		t.Fatalf("summary=%+v", summary)
	}
	list, err := List(path)
	if err != nil || len(list) != 1 {
		t.Fatalf("list=%+v err=%v", list, err)
	}
	masked, err := Show(path, "nightly", false)
	if err != nil {
		t.Fatal(err)
	}
	fields := masked.Steps[0].Args["fields"].([]any)
	field := fields[0].(map[string]any)
	if field["value"] != Mask {
		t.Fatalf("value was not masked: %#v", field)
	}
	revealed, err := Show(path, "nightly", true)
	if err != nil {
		t.Fatal(err)
	}
	fields = revealed.Steps[0].Args["fields"].([]any)
	if fields[0].(map[string]any)["value"] != "secret" {
		t.Fatal("local reveal did not preserve the stored value")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%o", info.Mode().Perm())
	}
	if err := Delete(path, "nightly"); err != nil {
		t.Fatal(err)
	}
	list, err = List(path)
	if err != nil || len(list) != 0 {
		t.Fatalf("list after delete=%+v err=%v", list, err)
	}
}

func TestDuplicateAndInvalidStoreAreRejected(t *testing.T) {
	path := filepath.Join(t.TempDir(), "macros.json")
	raw := `{"version":1,"macros":[{"name":"same","steps":[{"call":"list_tabs","args":{}}]},{"name":"same","steps":[{"call":"list_tabs","args":{}}]}]}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := List(path); err == nil {
		t.Fatal("duplicate macro names were accepted")
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := List(path); err == nil {
		t.Fatal("loose macro file mode was accepted")
	}
}

func TestSymlinkIsRejected(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.json")
	path := filepath.Join(dir, "macros.json")
	if err := os.WriteFile(target, []byte(`{"version":1,"macros":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if _, err := List(path); err == nil {
		t.Fatal("symlink macro path was accepted")
	}
}

func TestValidateName(t *testing.T) {
	for _, name := range []string{"a", "nightly-1", "a_b"} {
		if _, err := ValidateName(name); err != nil {
			t.Fatalf("valid name %q: %v", name, err)
		}
	}
	for _, name := range []string{"", "1abc", "Aabc", "../x", strings.Repeat("a", 65)} {
		if _, err := ValidateName(name); err == nil {
			t.Fatalf("invalid name %q was accepted", name)
		}
	}
}

func TestCLIUsesStdinAndMasksShow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "macros.json")
	input := `{"steps":[{"call":"page_fill","args":{"fields":[{"selector":"#f","value":"secret"}]}}]}`
	if _, err := CLI([]string{"add", "nightly", "-"}, path, strings.NewReader(input)); err != nil {
		t.Fatal(err)
	}
	out, err := CLI([]string{"show", "nightly"}, path, strings.NewReader(""))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "secret") || !strings.Contains(out, Mask) {
		t.Fatalf("CLI show leaked or omitted mask: %s", out)
	}
	out, err = CLI([]string{"delete", "nightly"}, path, strings.NewReader(""))
	if err != nil || !strings.Contains(out, "nightly") {
		t.Fatalf("delete output=%q err=%v", out, err)
	}
}
