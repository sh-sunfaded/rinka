// Package tools validates and executes the 27 MCP tools.
package tools

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/backend"
	"github.com/sh-sunfaded/rinka/native-host/internal/capability"
	"github.com/sh-sunfaded/rinka/native-host/internal/config"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

const (
	MacroMaxResponseBytes = 64 * 1024 * 1024
	writeGuide            = "書き込みツールはWRITE状態でのみ実行できます。Firefoxのrinkaアイコンをもう1回クリックしてWRITE（バッジW）にしてください"
	macroAdminGuide       = "macro_add/macro_deleteにはWRITE状態に加えてlocal administration guardが必要です。localでRINKA_MACRO_ADMIN=1を設定してhostを起動し直してください"
)

type ToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type Deps struct {
	Config  config.Config
	Audit   *audit.Audit
	Backend backend.Backend
	Now     func() int64
}

type ValidatedTool struct {
	Name string
	Args map[string]any
	Page model.PageRequest
}

//go:embed definitions.json
var definitionsJSON []byte

var (
	definitionsOnce sync.Once
	definitions     []ToolDef
	knownTools      = map[string]bool{}
	writeTools      = map[string]bool{
		"open_tab": true, "close_tab": true, "activate_tab": true,
		"navigate_tab": true, "reload_tab": true, "go_back": true, "go_forward": true,
		"page_click": true, "page_fill": true, "page_scroll": true, "page_key": true,
		"macro_add": true, "macro_delete": true,
	}
	macroManagementTools = map[string]bool{"macro_list": true, "macro_show": true, "macro_add": true, "macro_delete": true}
	macroAdminTools      = map[string]bool{"macro_add": true, "macro_delete": true}
)

func loadDefinitions() {
	if err := json.Unmarshal(definitionsJSON, &definitions); err != nil {
		panic("invalid embedded tool definitions: " + err.Error())
	}
	for _, definition := range definitions {
		knownTools[definition.Name] = true
	}
}

func Definitions() []ToolDef {
	definitionsOnce.Do(loadDefinitions)
	return append([]ToolDef(nil), definitions...)
}

func IsKnownTool(name string) bool {
	definitionsOnce.Do(loadDefinitions)
	return knownTools[name]
}

func IsWriteTool(name string) bool { return writeTools[name] }

func requireWriteMode(deps Deps) error {
	if deps.Backend == nil || deps.Backend.GetMode() != "write" {
		return fmt.Errorf("%s", writeGuide)
	}
	return nil
}

func requireMacroAdmin(deps Deps) error {
	if !deps.Config.MacroAdmin {
		return fmt.Errorf("%s", macroAdminGuide)
	}
	return nil
}

func requireToolCapabilities(name string, args map[string]any, deps Deps) error {
	if deps.Backend == nil {
		return fmt.Errorf("rinka: backendがありません")
	}
	switch name {
	case "read_storage":
		area, _ := args["area"].(string)
		return capability.RequireStorageArea(deps.Backend, area)
	case "fetch_page":
		return capability.RequireCapability(deps.Backend, "authenticationInfo")
	case "fetch_url":
		headers, _ := args["headers"].([]any)
		for _, raw := range headers {
			header, ok := model.IsRecord(raw)
			if !ok {
				continue
			}
			headerName, _ := header["name"].(string)
			if strings.EqualFold(headerName, "authorization") {
				return capability.RequireCapability(deps.Backend, "authenticationInfo")
			}
		}
	case "page_fill":
		if err := capability.RequireCapability(deps.Backend, "personallyIdentifyingInfo"); err != nil {
			return err
		}
		if deps.Config.SudoFill {
			return capability.RequireCapability(deps.Backend, "authenticationInfo")
		}
	}
	return nil
}

func CallTool(name string, rawArgs any, deps Deps) (map[string]any, error) {
	args, ok := model.IsRecord(rawArgs)
	if !ok {
		args = map[string]any{}
	}
	if name == "run_macro" {
		return runMacro(args, deps)
	}
	if !IsKnownTool(name) {
		return nil, fmt.Errorf("未知のツールです: %s", name)
	}
	if IsWriteTool(name) {
		if err := requireWriteMode(deps); err != nil {
			return nil, err
		}
		if macroAdminTools[name] {
			if err := requireMacroAdmin(deps); err != nil {
				return nil, err
			}
		}
	}
	validated, err := ValidateToolArgs(name, args, deps.Config)
	if err != nil {
		return nil, err
	}
	if err := requireToolCapabilities(name, validated.Args, deps); err != nil {
		return nil, err
	}
	return execTool(validated, deps)
}

func TruncateBytes(value string, max int64) string {
	if max <= 0 {
		return ""
	}
	if int64(len(value)) <= max {
		return value
	}
	cut := value[:int(max)]
	for len(cut) > 0 && !utf8.ValidString(cut) {
		cut = cut[:len(cut)-1]
	}
	return cut
}
