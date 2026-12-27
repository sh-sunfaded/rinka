package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateEnvironmentDefaults(t *testing.T) {
	home := t.TempDir()
	token := strings.Repeat("t", 32)
	cfg, err := validateEnvironment(map[string]string{"RINKA_TOKEN": token}, home)
	if err != nil {
		t.Fatalf("validateEnvironment returned error: %v", err)
	}
	if cfg.Host != "127.0.0.1" || cfg.Port != 8765 || cfg.Token != token {
		t.Fatalf("unexpected basic config: %+v", cfg)
	}
	if cfg.ReadMaxBytes != 65536 || cfg.SliceChars != 100000 || cfg.HistoryMaxRows != 20 {
		t.Fatalf("unexpected limits: %+v", cfg)
	}
	if cfg.WriteTimeoutSec != 1800 || cfg.MacroBudgetSec != 300 || cfg.MacroAdmin || cfg.SudoFill {
		t.Fatalf("unexpected guards: %+v", cfg)
	}
	if cfg.MacrosPath != filepath.Join(home, ".config", "rinka", "macros.json") {
		t.Fatalf("unexpected macros path: %s", cfg.MacrosPath)
	}
}

func TestValidateEnvironmentRejectsUnknownAndShortToken(t *testing.T) {
	home := t.TempDir()
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN": strings.Repeat("t", 32), "RINKA_UNKNOWN": "1"}, home); err == nil {
		t.Fatal("unknown RINKA variable was accepted")
	}
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN": "short"}, home); err == nil {
		t.Fatal("short token was accepted")
	}
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN": strings.Repeat("t", 32), "RINKA_HOST": "0.0.0.0"}, home); err == nil {
		t.Fatal("non-loopback host was accepted")
	}
}

func TestTokenFileMustBe0600(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "token")
	if err := os.WriteFile(path, []byte(strings.Repeat("t", 32)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN_PATH": path}, home); err != nil {
		t.Fatalf("0600 token file rejected: %v", err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN_PATH": path}, home); err == nil {
		t.Fatal("0644 token file was accepted")
	}
	if err := os.Chmod(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := validateEnvironment(map[string]string{"RINKA_TOKEN_PATH": path}, home); err == nil {
		t.Fatal("0700 token file was accepted")
	}
}

func TestNativeFrameRoundTripAndLimit(t *testing.T) {
	body := []byte(`{"t":"ready","port":8765}`)
	frame, err := encodeNativeFrame(body)
	if err != nil {
		t.Fatal(err)
	}
	reader := newNativeReader()
	if frames, err := reader.push(frame[:3]); err != nil || len(frames) != 0 {
		t.Fatalf("partial frame: frames=%d err=%v", len(frames), err)
	}
	frames, err := reader.push(frame[3:])
	if err != nil || len(frames) != 1 || string(frames[0]) != string(body) {
		t.Fatalf("round trip failed: frames=%q err=%v", frames, err)
	}
	oversized := make([]byte, 4)
	binary.LittleEndian.PutUint32(oversized, nativeFrameMax+1)
	if _, err := reader.push(oversized); err == nil {
		t.Fatal("oversized frame was accepted")
	}
}

func TestToolDefinitionsPreserved(t *testing.T) {
	defs, err := loadToolDefinitions()
	if err != nil {
		t.Fatal(err)
	}
	if len(defs) != 27 {
		t.Fatalf("got %d tools, want 27", len(defs))
	}
	for _, name := range []string{"list_tabs", "read_tab", "fetch_page", "read_storage", "page_key", "run_macro"} {
		if !isKnownTool(name) {
			t.Errorf("known tool %q is missing", name)
		}
	}
	if !isWriteTool("page_fill") || !isWriteTool("macro_add") || isWriteTool("read_tab") {
		t.Fatal("write-tool classification changed")
	}
}
