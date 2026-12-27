package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"sync"
)

//go:embed tool-definitions.json
var toolDefinitionsJSON []byte

type ToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

var (
	toolDefinitionsOnce sync.Once
	toolDefinitions     []ToolDef
	toolDefinitionsErr  error
	toolNames           map[string]bool
)

const macroMaxResponseBytes = 64 * 1024 * 1024

const writeGuide = "書き込みツールはWRITE状態でのみ実行できます。Firefoxのrinkaアイコンをもう1回クリックしてWRITE（バッジW）にしてください"
const macroAdminGuide = "macro_add/macro_deleteにはWRITE状態に加えてlocal administration guardが必要です。localでRINKA_MACRO_ADMIN=1を設定してhostを起動し直してください"

var writeTools = map[string]bool{
	"open_tab": true, "close_tab": true, "activate_tab": true, "navigate_tab": true,
	"reload_tab": true, "go_back": true, "go_forward": true, "page_click": true,
	"page_fill": true, "page_scroll": true, "page_key": true, "macro_add": true, "macro_delete": true,
}

var macroManagementTools = map[string]bool{"macro_list": true, "macro_show": true, "macro_add": true, "macro_delete": true}
var macroAdminTools = map[string]bool{"macro_add": true, "macro_delete": true}

func loadToolDefinitions() ([]ToolDef, error) {
	toolDefinitionsOnce.Do(func() {
		if err := json.Unmarshal(toolDefinitionsJSON, &toolDefinitions); err != nil {
			toolDefinitionsErr = fmt.Errorf("rinka:工具定義を解釈できません: %w", err)
			return
		}
		toolNames = make(map[string]bool, len(toolDefinitions))
		for _, definition := range toolDefinitions {
			toolNames[definition.Name] = true
		}
	})
	return toolDefinitions, toolDefinitionsErr
}

func isKnownTool(name string) bool {
	_, err := loadToolDefinitions()
	return err == nil && toolNames[name]
}

func isWriteTool(name string) bool {
	return writeTools[name]
}
