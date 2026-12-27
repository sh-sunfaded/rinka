package main

import (
	"os"
	"strings"
	"testing"
)

func TestMacroStoreRoundTripMaskAndDelete(t *testing.T) {
	path := t.TempDir() + "/macros.json"
	steps := []any{map[string]any{
		"call": "page_fill",
		"tab":  "t1",
		"args": map[string]any{"fields": []any{map[string]any{"selector": "#password", "value": "secret"}}},
	}}
	summary, err := addMacro(path, "demo", steps)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Name != "demo" || summary.StepCount != 1 || summary.Mode != "0600" {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("macro file mode is %o", info.Mode().Perm())
	}

	masked, err := showMacro(path, "demo", false)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := marshalJSON(masked)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "secret") || !strings.Contains(string(encoded), "***") {
		t.Fatalf("masking failed: %s", encoded)
	}
	loaded, err := loadMacro(path, "demo")
	if err != nil {
		t.Fatal(err)
	}
	plain, err := marshalJSON(loaded)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(plain), "secret") {
		t.Fatal("raw loader unexpectedly masked macro")
	}
	if _, err := listMacros(path); err != nil {
		t.Fatal(err)
	}
	if err := deleteMacro(path, "demo"); err != nil {
		t.Fatal(err)
	}
	if _, err := loadMacro(path, "demo"); err == nil {
		t.Fatal("deleted macro was loaded")
	}
}

func TestMacroNameAndSymlinkRefusal(t *testing.T) {
	if _, err := validateMacroName("Bad Name"); err == nil {
		t.Fatal("invalid macro name was accepted")
	}
	root := t.TempDir()
	target := root + "/target"
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := root + "/link"
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := listMacros(link + "/macros.json"); err == nil {
		t.Fatal("symlinked macro directory was accepted")
	}
}
