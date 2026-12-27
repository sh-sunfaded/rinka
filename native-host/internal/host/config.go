package host

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// Config is the validated environment (same fields and order as the TS Config).
type Config struct {
	Host                  string
	Port                  int
	Token                 string
	ReadMaxBytes          int
	SliceChars            int
	ScreenshotMaxBytes    int
	HistoryMaxRows        int
	AuditPath             string
	MacrosPath            string
	MacroAdmin            bool
	WriteTimeoutSec       int
	SudoFill              bool
	SudoFillURLs          []string
	FillMaxBytes          int
	MacroBudgetSec        int
	MacroMaxResponseBytes *int
}

// Object renders the config as the TS validateEnvironment return value.
func (c *Config) Object() *Object {
	urls := make([]any, len(c.SudoFillURLs))
	for i, u := range c.SudoFillURLs {
		urls[i] = u
	}
	var maxResp any
	if c.MacroMaxResponseBytes != nil {
		maxResp = float64(*c.MacroMaxResponseBytes)
	}
	return obj("host", c.Host, "port", float64(c.Port), "token", c.Token, "readMaxBytes", float64(c.ReadMaxBytes),
		"sliceChars", float64(c.SliceChars), "screenshotMaxBytes", float64(c.ScreenshotMaxBytes),
		"historyMaxRows", float64(c.HistoryMaxRows), "auditPath", c.AuditPath, "macrosPath", c.MacrosPath,
		"macroAdmin", c.MacroAdmin, "writeTimeoutSec", float64(c.WriteTimeoutSec), "sudoFill", c.SudoFill,
		"sudoFillUrls", urls, "fillMaxBytes", float64(c.FillMaxBytes), "macroBudgetSec", float64(c.MacroBudgetSec),
		"macroMaxResponseBytes", maxResp)
}

// KnownVars are the only RINKA_* variables the host accepts.
var KnownVars = []string{
	"RINKA_TOKEN", "RINKA_TOKEN_PATH", "RINKA_HOST", "RINKA_PORT", "RINKA_READ_MAX_BYTES", "RINKA_SLICE_CHARS",
	"RINKA_SCREENSHOT_MAX_BYTES", "RINKA_HISTORY_MAX_ROWS", "RINKA_AUDIT_PATH", "RINKA_MACROS_PATH",
	"RINKA_MACRO_ADMIN", "RINKA_WRITE_TIMEOUT_SECONDS", "RINKA_SUDO_FILL", "RINKA_SUDO_FILL_URLS",
	"RINKA_FILL_MAX_BYTES", "RINKA_MACRO_BUDGET_SECONDS", "RINKA_MACRO_MAX_RESPONSE_BYTES",
}

const minTokenLen = 32

// Env is an ordered environment; a missing key is JS undefined.
type Env struct {
	keys []string
	vals map[string]string
}

// NewEnv builds an Env from alternating key/value strings.
func NewEnv(kv ...string) Env {
	e := Env{vals: map[string]string{}}
	for i := 0; i+1 < len(kv); i += 2 {
		e.Set(kv[i], kv[i+1])
	}
	return e
}

// Set adds or replaces a variable, keeping first position.
func (e *Env) Set(k, v string) {
	if e.vals == nil {
		e.vals = map[string]string{}
	}
	if _, ok := e.vals[k]; !ok {
		e.keys = append(e.keys, k)
	}
	e.vals[k] = v
}

// EnvFromOS reads os.Environ in order.
func EnvFromOS() Env {
	e := NewEnv()
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			e.Set(k, v)
		}
	}
	return e
}

func (e Env) get(k string) (string, bool) { v, ok := e.vals[k]; return v, ok }

func intRange(name string, env Env, def, lo, hi int) (int, error) {
	raw, ok := env.get(name)
	if !ok || raw == "" {
		return def, nil
	}
	n := jsNumber(raw)
	if !jsonv.IsInteger(n) || n < float64(lo) || n > float64(hi) {
		return 0, fail("rinka: " + name + " は " + strconv.Itoa(lo) + "〜" + strconv.Itoa(hi) + " の整数で指定してください（実測: " + raw + "）")
	}
	return int(n), nil
}

func boolStrict(name string, env Env) (bool, error) {
	raw, ok := env.get(name)
	if !ok || raw == "" {
		return false, nil
	}
	switch jsonv.ToLower(raw) {
	case "1", "true", "yes":
		return true, nil
	case "0", "false", "no":
		return false, nil
	}
	return false, fail("rinka: " + name + " は true/false で指定してください（実測: " + raw + "）")
}

func parseURLList(name string, env Env) ([]string, error) {
	raw, ok := env.get(name)
	if !ok || jsTrim(raw) == "" {
		return []string{}, nil
	}
	items := []string{}
	for _, s := range strings.Split(raw, ",") {
		if t := jsTrim(s); t != "" {
			items = append(items, t)
		}
	}
	for _, it := range items {
		u, ok := parseURL(it)
		if !ok {
			return nil, fail("rinka: " + name + " に不正なURLがあります: " + it)
		}
		if u.Protocol != "http:" && u.Protocol != "https:" {
			return nil, fail("rinka: " + name + " は http/https のURLで指定してください（実測: " + it + "）")
		}
	}
	return items, nil
}

// LoadToken reads RINKA_TOKEN, else the 0600 token file.
func LoadToken(env Env, homeDir string) (string, error) {
	if t, ok := env.get("RINKA_TOKEN"); ok && t != "" {
		if jsonv.UTF16Len(t) < minTokenLen {
			return "", fail("rinka: トークンが短すぎます（" + strconv.Itoa(minTokenLen) + "字以上）")
		}
		return t, nil
	}
	path, ok := env.get("RINKA_TOKEN_PATH")
	if !ok {
		path = filepath.Join(homeDir, ".config", "rinka", "token")
	}
	st, err := os.Stat(path)
	if err != nil {
		if isNotExist(err) {
			return "", fail("rinka: トークンファイルがありません（" + path + "）。rinka-host token で生成するか、RINKA_TOKEN 環境変数を渡してください")
		}
		return "", nodeFsError(err, "stat", path)
	}
	if st.Mode().Perm()&0o177 != 0 {
		return "", fail("rinka: トークンファイルの権限が緩いです（0600にしてください）: " + path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", nodeFsError(err, "open", path)
	}
	token := jsTrim(jsonv.DecodeUTF8(raw))
	if jsonv.UTF16Len(token) < minTokenLen {
		return "", fail("rinka: トークンが短すぎます（" + strconv.Itoa(minTokenLen) + "字以上）: " + path)
	}
	return token, nil
}

// ValidateEnvironment enforces the host's startup rules.
func ValidateEnvironment(env Env, homeDir string) (*Config, error) {
	for _, k := range env.keys {
		if strings.HasPrefix(k, "RINKA_") && !contains(KnownVars, k) {
			return nil, fail("rinka: 未知の環境変数です: " + k + "（既知は $(" + strings.Join(KnownVars, ", ") + ")）")
		}
	}
	c := &Config{}
	c.Host = "127.0.0.1"
	if h, ok := env.get("RINKA_HOST"); ok {
		c.Host = h
	}
	if c.Host != "127.0.0.1" && c.Host != "localhost" && c.Host != "::1" {
		return nil, fail("rinka: RINKA_HOST は localhost 系のみです（実測: " + c.Host + "）")
	}
	c.Port = 8765
	if raw, ok := env.get("RINKA_PORT"); ok && raw != "" {
		n := jsNumber(raw)
		if !jsonv.IsInteger(n) || (n != 0 && (n < 1 || n > 65535)) {
			return nil, fail("rinka: RINKA_PORT は 0〜65535 の整数で指定してください（実測: " + raw + "）")
		}
		c.Port = int(n)
	}
	var err error
	ints := []struct {
		dst         *int
		name        string
		def, lo, hi int
	}{
		{&c.ReadMaxBytes, "RINKA_READ_MAX_BYTES", 65536, 1, 10 * 1024 * 1024},
		{&c.SliceChars, "RINKA_SLICE_CHARS", 100000, 1, 1000000},
		{&c.ScreenshotMaxBytes, "RINKA_SCREENSHOT_MAX_BYTES", 4 * 1024 * 1024, 1, 64 * 1024 * 1024},
		{&c.HistoryMaxRows, "RINKA_HISTORY_MAX_ROWS", 20, 1, 1000},
	}
	for _, it := range ints {
		if *it.dst, err = intRange(it.name, env, it.def, it.lo, it.hi); err != nil {
			return nil, err
		}
	}
	c.AuditPath = filepath.Join(homeDir, ".config", "rinka", "audit.jsonl")
	if p, ok := env.get("RINKA_AUDIT_PATH"); ok {
		c.AuditPath = p
	}
	c.MacrosPath = filepath.Join(homeDir, ".config", "rinka", "macros.json")
	if p, ok := env.get("RINKA_MACROS_PATH"); ok {
		c.MacrosPath = p
	}
	if !filepath.IsAbs(c.MacrosPath) {
		return nil, fail("rinka: RINKA_MACROS_PATH は絶対pathで指定してください（実測: " + c.MacrosPath + "）")
	}
	if c.MacroAdmin, err = boolStrict("RINKA_MACRO_ADMIN", env); err != nil {
		return nil, err
	}
	if c.WriteTimeoutSec, err = intRange("RINKA_WRITE_TIMEOUT_SECONDS", env, 1800, 1, 86400); err != nil {
		return nil, err
	}
	if c.SudoFill, err = boolStrict("RINKA_SUDO_FILL", env); err != nil {
		return nil, err
	}
	if c.SudoFillURLs, err = parseURLList("RINKA_SUDO_FILL_URLS", env); err != nil {
		return nil, err
	}
	if c.SudoFill && len(c.SudoFillURLs) == 0 {
		return nil, fail("rinka: RINKA_SUDO_FILL=1 のときは RINKA_SUDO_FILL_URLS に許可URLを列挙してください（空のallowlistでの全URL許可は廃止・起動拒否）")
	}
	if c.FillMaxBytes, err = intRange("RINKA_FILL_MAX_BYTES", env, 4096, 1, 65536); err != nil {
		return nil, err
	}
	if c.MacroBudgetSec, err = intRange("RINKA_MACRO_BUDGET_SECONDS", env, 300, 1, 86400); err != nil {
		return nil, err
	}
	if raw, ok := env.get("RINKA_MACRO_MAX_RESPONSE_BYTES"); ok && raw != "" {
		v, err := intRange("RINKA_MACRO_MAX_RESPONSE_BYTES", env, 1, 1, 64*1024*1024)
		if err != nil {
			return nil, err
		}
		c.MacroMaxResponseBytes = &v
	}
	if c.Token, err = LoadToken(env, homeDir); err != nil {
		return nil, err
	}
	return c, nil
}
