package tools

import (
	"errors"
	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/backend"
	"github.com/sh-sunfaded/rinka/native-host/internal/config"
)

type ToolDef struct {
	Name string `json:"name"`
	Description string `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}
type Deps struct {
	Config config.Config
	Audit *audit.Audit
	Backend backend.Backend
	Now func() int64
}
type ValidatedTool struct{}
func Definitions() []ToolDef { return nil }
func IsKnownTool(string) bool { return false }
func IsWriteTool(string) bool { return false }
func ValidateToolArgs(string, any, config.Config) (ValidatedTool, error) { return ValidatedTool{}, errors.New("not implemented") }
func CallTool(string, any, Deps) (map[string]any, error) { return nil, errors.New("not implemented") }
func TruncateBytes(value string, max int64) string { return value }
