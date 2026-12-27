package host

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestConfigRules(t *testing.T) {
	home := t.TempDir()
	ok := func(kv ...string) *Config {
		t.Helper()
		c, err := ValidateEnvironment(NewEnv(append([]string{"RINKA_TOKEN", testToken}, kv...)...), home)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	bad := func(want string, kv ...string) {
		t.Helper()
		_, err := ValidateEnvironment(NewEnv(append([]string{"RINKA_TOKEN", testToken}, kv...)...), home)
		mustErr(t, err, want)
	}
	c := ok()
	if c.Host != "127.0.0.1" || c.Port != 8765 || c.WriteTimeoutSec != 1800 || c.MacroBudgetSec != 300 || c.SudoFill || len(c.SudoFillURLs) != 0 ||
		c.MacrosPath != filepath.Join(home, ".config/rinka/macros.json") || c.AuditPath != filepath.Join(home, ".config/rinka/audit.jsonl") {
		t.Fatalf("defaults %+v", c)
	}
	bad("RINKA_EVIL", "RINKA_EVIL", "1")
	bad("RINKA_NODE", "RINKA_NODE", "/usr/bin/node")
	bad("RINKA_PORT", "RINKA_PORT", "99999")
	if ok("RINKA_PORT", "0").Port != 0 {
		t.Fatal("port 0 is allowed")
	}
	bad("RINKA_HOST", "RINKA_HOST", "0.0.0.0")
	if ok("RINKA_HOST", "::1").Host != "::1" {
		t.Fatal()
	}
	bad("RINKA_SUDO_FILL_URLS", "RINKA_SUDO_FILL", "1")
	if c := ok("RINKA_SUDO_FILL", "1", "RINKA_SUDO_FILL_URLS", "https://example.com/,https://example.org/login"); !c.SudoFill || len(c.SudoFillURLs) != 2 {
		t.Fatal(c)
	}
	bad("http/https", "RINKA_SUDO_FILL_URLS", "ftp://x.example/")
	bad("不正なURL", "RINKA_SUDO_FILL_URLS", "not a url")
	bad("RINKA_SUDO_FILL", "RINKA_SUDO_FILL", "yes")
	bad("RINKA_MACRO_ADMIN", "RINKA_MACRO_ADMIN", "on")
	if !ok("RINKA_MACRO_ADMIN", "1").MacroAdmin {
		t.Fatal()
	}
	bad("RINKA_MACROS_PATH", "RINKA_MACROS_PATH", "relative.json")
}

func TestTokenFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "token")
	env := NewEnv("RINKA_TOKEN_PATH", path)
	_, err := LoadToken(env, dir)
	mustErr(t, err, "rinka-host token で生成")
	os.WriteFile(path, []byte(" "+testToken+"\n"), 0o600)
	if tok, err := LoadToken(env, dir); err != nil || tok != testToken {
		t.Fatal(tok, err)
	}
	os.Chmod(path, 0o644)
	_, err = LoadToken(env, dir)
	mustErr(t, err, "権限")
	os.Chmod(path, 0o600)
	os.WriteFile(path, []byte("short"), 0o600)
	_, err = LoadToken(env, dir)
	mustErr(t, err, "短すぎ")
	if _, err := LoadToken(NewEnv("RINKA_TOKEN", "short"), dir); err == nil || strings.Contains(err.Error(), "short") {
		t.Fatalf("short env token must be refused without echoing it: %v", err)
	}
}
