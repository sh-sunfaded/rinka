// Package config validates process environment and token files.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf16"
)

type Config struct {
	Host                 string
	Port                 int
	Token                string
	ReadMaxBytes         int64
	SliceChars           int64
	ScreenshotMaxBytes   int64
	HistoryMaxRows       int64
	AuditPath            string
	MacrosPath           string
	MacroAdmin           bool
	WriteTimeoutSec      int64
	SudoFill             bool
	SudoFillURLs         []string
	FillMaxBytes         int64
	MacroBudgetSec       int64
	MacroMaxResponseBytes *int64
}

var knownVars = map[string]bool{
	"RINKA_TOKEN": true, "RINKA_TOKEN_PATH": true, "RINKA_HOST": true, "RINKA_PORT": true,
	"RINKA_READ_MAX_BYTES": true, "RINKA_SLICE_CHARS": true, "RINKA_SCREENSHOT_MAX_BYTES": true,
	"RINKA_HISTORY_MAX_ROWS": true, "RINKA_AUDIT_PATH": true, "RINKA_MACROS_PATH": true,
	"RINKA_MACRO_ADMIN": true, "RINKA_WRITE_TIMEOUT_SECONDS": true, "RINKA_SUDO_FILL": true,
	"RINKA_SUDO_FILL_URLS": true, "RINKA_FILL_MAX_BYTES": true, "RINKA_MACRO_BUDGET_SECONDS": true,
	"RINKA_MACRO_MAX_RESPONSE_BYTES": true,
}

func tokenLengthValid(token string) bool { return len(utf16.Encode([]rune(token))) >= 32 }

func LoadToken(env map[string]string, homeDir string) (string, error) {
	if token := env["RINKA_TOKEN"]; token != "" {
		if !tokenLengthValid(token) {
			return "", errors.New("rinka: トークンが短すぎます（32字以上）")
		}
		return token, nil
	}
	path, pathSet := env["RINKA_TOKEN_PATH"]
	if !pathSet {
		path = filepath.Join(homeDir, ".config", "rinka", "token")
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("rinka: トークンファイルを読めません: %w", err)
	}
	if info.Mode().Perm()&0o177 != 0 {
		return "", fmt.Errorf("rinka: トークンファイルの権限が緩いです（0600にしてください）: %s", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("rinka: トークンファイルを読めません: %w", err)
	}
	token := strings.TrimSpace(string(data))
	if !tokenLengthValid(token) {
		return "", fmt.Errorf("rinka: トークンが短すぎます（32字以上）: %s", path)
	}
	return token, nil
}

func intRange(name, raw string, fallback, minimum, maximum int64) (int64, error) {
	if raw == "" {
		return fallback, nil
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || math.Trunc(value) != value || value < float64(minimum) || value > float64(maximum) {
		return 0, fmt.Errorf("rinka: %s は %d〜%d の整数で指定してください", name, minimum, maximum)
	}
	return int64(value), nil
}

func optionalIntRange(name, raw string, minimum, maximum int64) (*int64, error) {
	if raw == "" {
		return nil, nil
	}
	value, err := intRange(name, raw, minimum, minimum, maximum)
	if err != nil {
		return nil, err
	}
	return &value, nil
}

func boolStrict(name, raw string) (bool, error) {
	switch strings.ToLower(raw) {
	case "", "0", "false", "no":
		return false, nil
	case "1", "true", "yes":
		return true, nil
	default:
		return false, fmt.Errorf("rinka: %s は true/false で指定してください", name)
	}
}

func parseURLList(name, raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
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
			return nil, fmt.Errorf("rinka: %s は http/https のURLで指定してください: %s", name, item)
		}
		items = append(items, item)
	}
	return items, nil
}

func ValidateEnvironment(env map[string]string, homeDir string) (Config, error) {
	for key := range env {
		if strings.HasPrefix(key, "RINKA_") && !knownVars[key] {
			return Config{}, fmt.Errorf("rinka: 未知の環境変数です: %s", key)
		}
	}
	host, hostSet := env["RINKA_HOST"]
	if !hostSet {
		host = "127.0.0.1"
	}
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return Config{}, fmt.Errorf("rinka: RINKA_HOST は localhost 系のみです: %s", host)
	}
	port, err := intRange("RINKA_PORT", env["RINKA_PORT"], 8765, 0, 65535)
	if err != nil {
		return Config{}, err
	}
	readMax, err := intRange("RINKA_READ_MAX_BYTES", env["RINKA_READ_MAX_BYTES"], 65536, 1, 10*1024*1024)
	if err != nil {
		return Config{}, err
	}
	sliceChars, err := intRange("RINKA_SLICE_CHARS", env["RINKA_SLICE_CHARS"], 100000, 1, 1000000)
	if err != nil {
		return Config{}, err
	}
	screenshotMax, err := intRange("RINKA_SCREENSHOT_MAX_BYTES", env["RINKA_SCREENSHOT_MAX_BYTES"], 4*1024*1024, 1, 64*1024*1024)
	if err != nil {
		return Config{}, err
	}
	historyMax, err := intRange("RINKA_HISTORY_MAX_ROWS", env["RINKA_HISTORY_MAX_ROWS"], 20, 1, 1000)
	if err != nil {
		return Config{}, err
	}
	macroAdmin, err := boolStrict("RINKA_MACRO_ADMIN", env["RINKA_MACRO_ADMIN"])
	if err != nil {
		return Config{}, err
	}
	writeTimeout, err := intRange("RINKA_WRITE_TIMEOUT_SECONDS", env["RINKA_WRITE_TIMEOUT_SECONDS"], 1800, 1, 86400)
	if err != nil {
		return Config{}, err
	}
	sudoFill, err := boolStrict("RINKA_SUDO_FILL", env["RINKA_SUDO_FILL"])
	if err != nil {
		return Config{}, err
	}
	sudoURLs, err := parseURLList("RINKA_SUDO_FILL_URLS", env["RINKA_SUDO_FILL_URLS"])
	if err != nil {
		return Config{}, err
	}
	if sudoFill && len(sudoURLs) == 0 {
		return Config{}, errors.New("rinka: RINKA_SUDO_FILL 有効時は RINKA_SUDO_FILL_URLS が必須です")
	}
	fillMax, err := intRange("RINKA_FILL_MAX_BYTES", env["RINKA_FILL_MAX_BYTES"], 4096, 1, 65536)
	if err != nil {
		return Config{}, err
	}
	macroBudget, err := intRange("RINKA_MACRO_BUDGET_SECONDS", env["RINKA_MACRO_BUDGET_SECONDS"], 300, 1, 86400)
	if err != nil {
		return Config{}, err
	}
	macroCap, err := optionalIntRange("RINKA_MACRO_MAX_RESPONSE_BYTES", env["RINKA_MACRO_MAX_RESPONSE_BYTES"], 1, 64*1024*1024)
	if err != nil {
		return Config{}, err
	}
	macrosPath, macrosPathSet := env["RINKA_MACROS_PATH"]
	if !macrosPathSet {
		macrosPath = filepath.Join(homeDir, ".config", "rinka", "macros.json")
	}
	if !filepath.IsAbs(macrosPath) {
		return Config{}, errors.New("rinka: RINKA_MACROS_PATH は絶対pathで指定してください")
	}
	auditPath, auditPathSet := env["RINKA_AUDIT_PATH"]
	if !auditPathSet {
		auditPath = filepath.Join(homeDir, ".config", "rinka", "audit.jsonl")
	}
	token, err := LoadToken(env, homeDir)
	if err != nil {
		return Config{}, err
	}
	return Config{
		Host: host, Port: int(port), Token: token, ReadMaxBytes: readMax, SliceChars: sliceChars,
		ScreenshotMaxBytes: screenshotMax, HistoryMaxRows: historyMax, AuditPath: auditPath,
		MacrosPath: macrosPath, MacroAdmin: macroAdmin, WriteTimeoutSec: writeTimeout,
		SudoFill: sudoFill, SudoFillURLs: sudoURLs, FillMaxBytes: fillMax,
		MacroBudgetSec: macroBudget, MacroMaxResponseBytes: macroCap,
	}, nil
}

func WriteToken(path string) error {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := file.Chmod(0o600); err != nil {
		return err
	}
	_, err = file.WriteString(hex.EncodeToString(secret) + "\n")
	return err
}
