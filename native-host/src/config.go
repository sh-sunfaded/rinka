package main

import (
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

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

var knownEnvironment = map[string]bool{
	"RINKA_TOKEN": true, "RINKA_TOKEN_PATH": true, "RINKA_HOST": true, "RINKA_PORT": true,
	"RINKA_READ_MAX_BYTES": true, "RINKA_SLICE_CHARS": true, "RINKA_SCREENSHOT_MAX_BYTES": true,
	"RINKA_HISTORY_MAX_ROWS": true, "RINKA_AUDIT_PATH": true, "RINKA_MACROS_PATH": true,
	"RINKA_MACRO_ADMIN": true, "RINKA_WRITE_TIMEOUT_SECONDS": true, "RINKA_SUDO_FILL": true,
	"RINKA_SUDO_FILL_URLS": true, "RINKA_FILL_MAX_BYTES": true, "RINKA_MACRO_BUDGET_SECONDS": true,
	"RINKA_MACRO_MAX_RESPONSE_BYTES": true,
}

func environmentInt(name, raw string, exists bool, fallback, minimum, maximum int) (int, error) {
	if !exists || raw == "" {
		return fallback, nil
	}
	number, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) || number != math.Trunc(number) || number < float64(minimum) || number > float64(maximum) {
		return 0, fmt.Errorf("rinka: %s は %d〜%d の整数で指定してください", name, minimum, maximum)
	}
	return int(number), nil
}

func environmentBool(name, raw string, exists bool) (bool, error) {
	if !exists || raw == "" {
		return false, nil
	}
	switch strings.ToLower(raw) {
	case "1", "true", "yes":
		return true, nil
	case "0", "false", "no":
		return false, nil
	default:
		return false, fmt.Errorf("rinka: %s は true/false で指定してください", name)
	}
}

func loadToken(env map[string]string, homeDir string) (string, error) {
	if token, ok := env["RINKA_TOKEN"]; ok && token != "" {
		if utf16Length(token) < 32 {
			return "", fmt.Errorf("rinka: トークンが短すぎます（32字以上）")
		}
		return token, nil
	}
	path := filepath.Join(homeDir, ".config", "rinka", "token")
	if configured, ok := env["RINKA_TOKEN_PATH"]; ok {
		path = configured
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("rinka: トークンファイルがありません: %s", path)
	}
	if info.Mode().Perm()&0o177 != 0 {
		return "", fmt.Errorf("rinka: トークンファイルの権限が緩いです（0600にしてください）: %s", path)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("rinka: トークンファイルを読めません: %s", path)
	}
	token := strings.TrimSpace(string(content))
	if utf16Length(token) < 32 {
		return "", fmt.Errorf("rinka: トークンが短すぎます（32字以上）: %s", path)
	}
	return token, nil
}

func parseURLList(raw string, exists bool) ([]string, error) {
	if !exists || strings.TrimSpace(raw) == "" {
		return []string{}, nil
	}
	items := []string{}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		parsed, err := url.Parse(item)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return nil, fmt.Errorf("rinka: RINKA_SUDO_FILL_URLS は http/https のURLで指定してください")
		}
		items = append(items, item)
	}
	return items, nil
}

func validateEnvironment(env map[string]string, homeDir string) (Config, error) {
	for key := range env {
		if strings.HasPrefix(key, "RINKA_") && !knownEnvironment[key] {
			return Config{}, fmt.Errorf("rinka: 未知の環境変数です: %s", key)
		}
	}
	host := "127.0.0.1"
	if configured, ok := env["RINKA_HOST"]; ok {
		host = configured
	}
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return Config{}, fmt.Errorf("rinka: RINKA_HOST は localhost 系のみです")
	}
	port, err := environmentInt("RINKA_PORT", env["RINKA_PORT"], env["RINKA_PORT"] != "", 8765, 0, 65535)
	if err != nil {
		return Config{}, err
	}
	readMax, err := environmentInt("RINKA_READ_MAX_BYTES", env["RINKA_READ_MAX_BYTES"], env["RINKA_READ_MAX_BYTES"] != "", 65536, 1, 10*1024*1024)
	if err != nil {
		return Config{}, err
	}
	sliceChars, err := environmentInt("RINKA_SLICE_CHARS", env["RINKA_SLICE_CHARS"], env["RINKA_SLICE_CHARS"] != "", 100000, 1, 1000000)
	if err != nil {
		return Config{}, err
	}
	screenshotMax, err := environmentInt("RINKA_SCREENSHOT_MAX_BYTES", env["RINKA_SCREENSHOT_MAX_BYTES"], env["RINKA_SCREENSHOT_MAX_BYTES"] != "", 4*1024*1024, 1, 64*1024*1024)
	if err != nil {
		return Config{}, err
	}
	historyMax, err := environmentInt("RINKA_HISTORY_MAX_ROWS", env["RINKA_HISTORY_MAX_ROWS"], env["RINKA_HISTORY_MAX_ROWS"] != "", 20, 1, 1000)
	if err != nil {
		return Config{}, err
	}
	writeTimeout, err := environmentInt("RINKA_WRITE_TIMEOUT_SECONDS", env["RINKA_WRITE_TIMEOUT_SECONDS"], env["RINKA_WRITE_TIMEOUT_SECONDS"] != "", 1800, 1, 86400)
	if err != nil {
		return Config{}, err
	}
	fillMax, err := environmentInt("RINKA_FILL_MAX_BYTES", env["RINKA_FILL_MAX_BYTES"], env["RINKA_FILL_MAX_BYTES"] != "", 4096, 1, 65536)
	if err != nil {
		return Config{}, err
	}
	macroBudget, err := environmentInt("RINKA_MACRO_BUDGET_SECONDS", env["RINKA_MACRO_BUDGET_SECONDS"], env["RINKA_MACRO_BUDGET_SECONDS"] != "", 300, 1, 86400)
	if err != nil {
		return Config{}, err
	}
	macroAdmin, err := environmentBool("RINKA_MACRO_ADMIN", env["RINKA_MACRO_ADMIN"], env["RINKA_MACRO_ADMIN"] != "")
	if err != nil {
		return Config{}, err
	}
	sudoFill, err := environmentBool("RINKA_SUDO_FILL", env["RINKA_SUDO_FILL"], env["RINKA_SUDO_FILL"] != "")
	if err != nil {
		return Config{}, err
	}
	sudoURLs, err := parseURLList(env["RINKA_SUDO_FILL_URLS"], env["RINKA_SUDO_FILL_URLS"] != "")
	if err != nil {
		return Config{}, err
	}
	if sudoFill && len(sudoURLs) == 0 {
		return Config{}, fmt.Errorf("rinka: RINKA_SUDO_FILL=1 のときは RINKA_SUDO_FILL_URLS に許可URLを列挙してください")
	}
	var macroCap *int
	if raw := env["RINKA_MACRO_MAX_RESPONSE_BYTES"]; raw != "" {
		value, err := environmentInt("RINKA_MACRO_MAX_RESPONSE_BYTES", raw, true, 0, 1, 64*1024*1024)
		if err != nil {
			return Config{}, err
		}
		macroCap = &value
	}
	token, err := loadToken(env, homeDir)
	if err != nil {
		return Config{}, err
	}
	auditPath := filepath.Join(homeDir, ".config", "rinka", "audit.jsonl")
	if configured, ok := env["RINKA_AUDIT_PATH"]; ok {
		auditPath = configured
	}
	macrosPath := filepath.Join(homeDir, ".config", "rinka", "macros.json")
	if configured, ok := env["RINKA_MACROS_PATH"]; ok {
		macrosPath = configured
	}
	if !filepath.IsAbs(macrosPath) {
		return Config{}, fmt.Errorf("rinka: RINKA_MACROS_PATH は絶対pathで指定してください")
	}
	return Config{
		Host: host, Port: port, Token: token, ReadMaxBytes: readMax, SliceChars: sliceChars,
		ScreenshotMaxBytes: screenshotMax, HistoryMaxRows: historyMax, AuditPath: auditPath,
		MacrosPath: macrosPath, MacroAdmin: macroAdmin, WriteTimeoutSec: writeTimeout,
		SudoFill: sudoFill, SudoFillURLs: sudoURLs, FillMaxBytes: fillMax,
		MacroBudgetSec: macroBudget, MacroMaxResponseBytes: macroCap,
	}, nil
}
