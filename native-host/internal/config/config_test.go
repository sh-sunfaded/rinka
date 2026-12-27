package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testToken = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

func TestValidateEnvironmentDefaults(t *testing.T) {
	cfg, err := ValidateEnvironment(map[string]string{"RINKA_TOKEN": testToken}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Host != "127.0.0.1" || cfg.Port != 8765 || cfg.ReadMaxBytes != 65536 || cfg.SliceChars != 100000 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	if cfg.WriteTimeoutSec != 1800 || cfg.MacroBudgetSec != 300 || cfg.MacroMaxResponseBytes != nil {
		t.Fatalf("unexpected macro defaults: %+v", cfg)
	}
}

func TestLoadTokenFileAndPermissions(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "token")
	if err := os.WriteFile(path, []byte(testToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := LoadToken(map[string]string{"RINKA_TOKEN_PATH": path}, dir)
	if err != nil || got != testToken {
		t.Fatalf("token=%q err=%v", got, err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadToken(map[string]string{"RINKA_TOKEN_PATH": path}, dir); err == nil {
		t.Fatal("group-readable token was accepted")
	}
	if _, err := LoadToken(map[string]string{"RINKA_TOKEN": "short"}, dir); err == nil {
		t.Fatal("short environment token was accepted")
	}
}

func TestEnvironmentRejectsUnknownHostAndPort(t *testing.T) {
	cases := []map[string]string{
		{"RINKA_TOKEN": testToken, "RINKA_EVIL": "1"},
		{"RINKA_TOKEN": testToken, "RINKA_HOST": "0.0.0.0"},
		{"RINKA_TOKEN": testToken, "RINKA_PORT": "99999"},
		{"RINKA_TOKEN": testToken, "RINKA_MACROS_PATH": "relative/macros.json"},
	}
	for _, env := range cases {
		if _, err := ValidateEnvironment(env, t.TempDir()); err == nil {
			t.Fatalf("invalid environment was accepted: %v", env)
		}
	}
}

func TestStrictOptionalSettings(t *testing.T) {
	if _, err := ValidateEnvironment(map[string]string{"RINKA_TOKEN": testToken, "RINKA_SUDO_FILL": "1"}, t.TempDir()); err == nil {
		t.Fatal("sudo fill without URL allowlist was accepted")
	}
	cfg, err := ValidateEnvironment(map[string]string{
		"RINKA_TOKEN": testToken,
		"RINKA_SUDO_FILL": "yes",
		"RINKA_SUDO_FILL_URLS": "https://example.com/,http://example.org/login",
		"RINKA_MACRO_MAX_RESPONSE_BYTES": "1024",
	}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.SudoFill || len(cfg.SudoFillURLs) != 2 || cfg.MacroMaxResponseBytes == nil || *cfg.MacroMaxResponseBytes != 1024 {
		t.Fatalf("optional settings not preserved: %+v", cfg)
	}
	for _, env := range []map[string]string{
		{"RINKA_TOKEN": testToken, "RINKA_SUDO_FILL": "maybe"},
		{"RINKA_TOKEN": testToken, "RINKA_SUDO_FILL_URLS": "ftp://example.com/"},
		{"RINKA_TOKEN": testToken, "RINKA_MACRO_MAX_RESPONSE_BYTES": "0"},
		{"RINKA_TOKEN": testToken, "RINKA_WRITE_TIMEOUT_SECONDS": "0"},
	} {
		if _, err := ValidateEnvironment(env, t.TempDir()); err == nil {
			t.Fatalf("invalid optional setting was accepted: %v", env)
		}
	}
}

func TestTokenEnvironmentTakesPrecedence(t *testing.T) {
	other := strings.Repeat("y", 40)
	got, err := LoadToken(map[string]string{"RINKA_TOKEN": other, "RINKA_TOKEN_PATH": "/missing"}, t.TempDir())
	if err != nil || got != other {
		t.Fatalf("token=%q err=%v", got, err)
	}
}

func TestWriteTokenCreatesPrivateFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config", "token")
	if err := WriteToken(path); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.TrimSpace(string(data))) < 32 || info.Mode().Perm() != 0o600 {
		t.Fatalf("token length=%d mode=%o", len(strings.TrimSpace(string(data))), info.Mode().Perm())
	}
}
