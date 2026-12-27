package config

import "errors"

type Config struct {
	Host string
	Port int
	Token string
	ReadMaxBytes int64
	SliceChars int64
	ScreenshotMaxBytes int64
	HistoryMaxRows int64
	AuditPath string
	MacrosPath string
	MacroAdmin bool
	WriteTimeoutSec int64
	SudoFill bool
	SudoFillURLs []string
	FillMaxBytes int64
	MacroBudgetSec int64
	MacroMaxResponseBytes *int64
}

func LoadToken(map[string]string, string) (string, error) { return "", errors.New("not implemented") }
func ValidateEnvironment(map[string]string, string) (Config, error) { return Config{}, errors.New("not implemented") }
func WriteToken(string) error { return errors.New("not implemented") }
