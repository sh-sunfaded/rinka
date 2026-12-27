package host

import (
	_ "embed"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// tools.json is the canonical tools/list catalogue (27 tools: 13 read, 13 write, run_macro).
//
//go:embed tools.json
var toolsJSON string

// Tools is the parsed catalogue in tools/list order.
var Tools = func() []any {
	v, err := jsonv.Parse(toolsJSON)
	if err != nil {
		panic("rinka: tools.json: " + err.Error())
	}
	return v.([]any)
}()

// ToolNames lists the tool names in catalogue order.
var ToolNames = func() []string {
	out := make([]string, 0, len(Tools))
	for _, t := range Tools {
		out = append(out, str(record(t).Get("name")))
	}
	return out
}()

// MacroMaxResponseBytes is the schema maximum for run_macro.maxResponseBytes.
const MacroMaxResponseBytes = 64 * 1024 * 1024

// WriteGuide is the host-side secondary mode guard message.
const WriteGuide = "書き込みツールはWRITE状態でのみ実行できます。Firefoxのrinkaアイコンをもう1回クリックしてWRITE（バッジW）にしてください"

// MacroAdminGuide is the local administration guard message.
const MacroAdminGuide = "macro_add/macro_deleteにはWRITE状態に加えてlocal administration guardが必要です。localでRINKA_MACRO_ADMIN=1を設定してhostを起動し直してください"

var (
	macroManagementTools = []string{"macro_list", "macro_show", "macro_add", "macro_delete"}
	macroAdminTools      = []string{"macro_add", "macro_delete"}
	writeTools           = []string{"open_tab", "close_tab", "activate_tab", "navigate_tab", "reload_tab", "go_back",
		"go_forward", "page_click", "page_fill", "page_scroll", "page_key", "macro_add", "macro_delete"}
)

// IsKnownTool reports a catalogue tool.
func IsKnownTool(name string) bool { return contains(ToolNames, name) }

// IsWriteTool reports a tool that requires WRITE mode.
func IsWriteTool(name string) bool { return contains(writeTools, name) }
