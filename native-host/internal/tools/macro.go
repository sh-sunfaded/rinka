package tools

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/macros"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

var macroLabelPattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,15}$`)

var macroTabTools = map[string]bool{
	"read_tab": true, "screenshot": true, "select_options": true, "read_storage": true,
	"page_probe": true, "table_read": true, "wait_tab": true, "fetch_page": true,
	"close_tab": true, "activate_tab": true, "navigate_tab": true, "reload_tab": true,
	"go_back": true, "go_forward": true, "page_click": true, "page_fill": true,
	"page_scroll": true, "page_key": true,
}

var macroExpectTools = map[string]bool{
	"read_tab": true, "select_options": true, "navigate_tab": true, "reload_tab": true,
	"go_back": true, "go_forward": true, "page_click": true, "page_fill": true,
	"page_scroll": true, "page_key": true,
}

var macroTransitionTools = map[string]bool{
	"navigate_tab": true, "reload_tab": true, "go_back": true, "go_forward": true,
	"page_click": true, "page_fill": true, "page_scroll": true, "page_key": true,
}

func isMacroStepTool(name string) bool {
	return IsKnownTool(name) && name != "run_macro" && !macroManagementTools[name]
}

func validateExpect(call string, expect map[string]any) error {
	if !macroExpectTools[call] {
		return fmt.Errorf("expect はこの工具では指定できません（実測: %s）", call)
	}
	if len(expect) == 0 {
		return fmt.Errorf("expect には urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount のいずれかを指定してください")
	}
	for key, value := range expect {
		allowed := call == "read_tab" && (key == "urlContains" || key == "text") ||
			call == "select_options" && (key == "selectedValues" || key == "selectedTexts" || key == "optionCount") ||
			call == "page_fill" && key == "valueLengths" ||
			macroTransitionTools[call] && key == "urlContains"
		if !allowed {
			return fmt.Errorf("expect の語彙が %s では使えません（実測: %s）", call, key)
		}
		switch key {
		case "valueLengths":
			items, ok := value.([]any)
			if !ok || len(items) < 1 || len(items) > 20 {
				return fmt.Errorf("valueLengths は0以上の整数の配列（1〜20件）で指定してください")
			}
			for _, item := range items {
				number, valid := model.Int64(item)
				if !valid || number < 0 {
					return fmt.Errorf("valueLengths は0以上の整数の配列（1〜20件）で指定してください")
				}
			}
		case "selectedValues", "selectedTexts":
			items, ok := value.([]any)
			if !ok || len(items) > 400 {
				return fmt.Errorf("%s は0〜400件・各2000字以下の文字列配列で指定してください", key)
			}
			for _, item := range items {
				text, ok := item.(string)
				if !ok || model.StringLength(text) > 2000 {
					return fmt.Errorf("%s は0〜400件・各2000字以下の文字列配列で指定してください", key)
				}
			}
		case "optionCount":
			number, ok := model.Int64(value)
			if !ok || number < 0 {
				return fmt.Errorf("optionCount は0以上の安全な整数で指定してください")
			}
		default:
			text, ok := value.(string)
			if !ok || model.StringLength(text) < 1 || model.StringLength(text) > 2000 {
				return fmt.Errorf("%s は1〜2000字の文字列で指定してください", key)
			}
		}
	}
	return nil
}

func parseMacro(rawSteps any, deps Deps) ([]model.MacroStep, error) {
	steps, err := macros.Steps(rawSteps)
	if err != nil {
		return nil, err
	}
	boundEver := map[string]bool{}
	live := map[string]bool{}
	for index, step := range steps {
		where := fmt.Sprintf("steps[%d]", index)
		if !isMacroStepTool(step.Call) {
			return nil, fmt.Errorf("%s の call は既存22工具のみ指定できます（実測: %s）", where, step.Call)
		}
		if _, exists := step.Args["tabId"]; exists {
			return nil, fmt.Errorf("%s の args に tabId は指定できません（tab ラベルで参照してください）", where)
		}
		if step.Call == "open_tab" {
			if !step.TabSet {
				return nil, fmt.Errorf("%s の open_tab には tab（これから束縛する新規ラベル）が必要です", where)
			}
			if !macroLabelPattern.MatchString(step.Tab) {
				return nil, fmt.Errorf("%s の tab ラベルは英字で始まる1〜16字の英数字/アンダースコアにしてください", where)
			}
			if boundEver[step.Tab] {
				return nil, fmt.Errorf("%s の tab ラベル %s は既に使われています（再利用不可）", where, step.Tab)
			}
			boundEver[step.Tab] = true
			live[step.Tab] = true
		} else if macroTabTools[step.Call] {
			if !step.TabSet {
				return nil, fmt.Errorf("%s の %s には tab（参照ラベル）が必要です", where, step.Call)
			}
			if !live[step.Tab] {
				return nil, fmt.Errorf("%s は未束縛またはclose済みのラベルを参照しています: %s", where, step.Tab)
			}
			if step.Call == "close_tab" {
				delete(live, step.Tab)
			}
		} else if step.TabSet {
			return nil, fmt.Errorf("%s の %s は tab を取りません", where, step.Call)
		}
		if step.ExpectSet {
			if err := validateExpect(step.Call, step.Expect); err != nil {
				return nil, fmt.Errorf("%s: %w", where, err)
			}
		}
		args := copyArgs(step.Args)
		if macroTabTools[step.Call] {
			args["tabId"] = 0
		}
		if _, err := ValidateToolArgs(step.Call, args, deps.Config); err != nil {
			return nil, fmt.Errorf("%s: %w", where, err)
		}
	}
	return steps, nil
}

func exactStringArray(value any, expected []any) bool {
	items, ok := value.([]any)
	if !ok || len(items) != len(expected) {
		return false
	}
	for index, item := range items {
		text, ok := item.(string)
		expectedText, expectedOK := expected[index].(string)
		if !ok || !expectedOK || text != expectedText {
			return false
		}
	}
	return true
}

func transitionExpectMet(expect map[string]any, result map[string]any) bool {
	expected, exists := expect["urlContains"]
	if !exists {
		return true
	}
	expectedText, ok := expected.(string)
	if !ok || result["navigation"] != "committed" {
		return false
	}
	after, ok := model.TabInfoFrom(result["tabAfter"])
	return ok && strings.Contains(after.URL, expectedText)
}

func expectMet(call string, expect map[string]any, result map[string]any) bool {
	switch call {
	case "read_tab":
		tab, tabOK := model.TabInfoFrom(result["tab"])
		content, contentOK := result["content"].(string)
		if !tabOK || !contentOK {
			return false
		}
		if expected, exists := expect["urlContains"]; exists {
			text, ok := expected.(string)
			if !ok || !strings.Contains(tab.URL, text) {
				return false
			}
		}
		if expected, exists := expect["text"]; exists {
			text, ok := expected.(string)
			if !ok || !strings.Contains(content, text) {
				return false
			}
		}
		return true
	case "select_options":
		if result["selectionTruncated"] != false {
			return false
		}
		if _, ok := result["selectedValues"].([]any); !ok {
			return false
		}
		if _, ok := result["selectedTexts"].([]any); !ok {
			return false
		}
		if _, ok := model.Number(result["optionCount"]); !ok {
			return false
		}
		if expected, exists := expect["selectedValues"]; exists {
			items, ok := expected.([]any)
			if !ok || !exactStringArray(result["selectedValues"], items) {
				return false
			}
		}
		if expected, exists := expect["selectedTexts"]; exists {
			items, ok := expected.([]any)
			if !ok || !exactStringArray(result["selectedTexts"], items) {
				return false
			}
		}
		if expected, exists := expect["optionCount"]; exists {
			expectedNumber, expectedOK := model.Number(expected)
			actualNumber, actualOK := model.Number(result["optionCount"])
			if !expectedOK || !actualOK || expectedNumber != actualNumber {
				return false
			}
		}
		return true
	case "page_fill":
		if expected, exists := expect["valueLengths"]; exists {
			expectedItems, ok := expected.([]any)
			fields, fieldsOK := result["fields"].([]any)
			if !ok || !fieldsOK || len(fields) != len(expectedItems) {
				return false
			}
			for index, field := range fields {
				record, recordOK := model.IsRecord(field)
				expectedLength, expectedOK := model.Int64(expectedItems[index])
				actualLength, actualOK := model.Int64(record["valueLength"])
				if !recordOK || !model.IsFillFieldResult(field) || !expectedOK || !actualOK || expectedLength != actualLength {
					return false
				}
			}
		}
		return transitionExpectMet(expect, result)
	default:
		if macroTransitionTools[call] {
			return transitionExpectMet(expect, result)
		}
		return false
	}
}

func responseBytes(value any) int64 {
	encoded, err := model.Marshal(value)
	if err != nil {
		return int64(^uint64(0) >> 1)
	}
	return int64(len(encoded))
}

func macroTruncation(completed, omitted, total int, cap int64, tabsOmitted bool) map[string]any {
	result := map[string]any{
		"truncated": true, "completedSteps": completed, "omittedSteps": omitted,
		"totalSteps": total, "maxResponseBytes": cap,
	}
	if tabsOmitted {
		result["tabsOmitted"] = true
	}
	return result
}

func parseMacroResponseCap(raw any, exists bool, environmentCap *int64) (*int64, error) {
	if !exists {
		return environmentCap, nil
	}
	value, ok := model.Int64(raw)
	if !ok || value < 1 || value > MacroMaxResponseBytes {
		return nil, fmt.Errorf("run_macro: maxResponseBytes は1〜%dの整数で指定してください", MacroMaxResponseBytes)
	}
	if environmentCap != nil && value > *environmentCap {
		return nil, fmt.Errorf("run_macro: maxResponseBytes は環境cap %d 以下で指定してください（実測: %d）", *environmentCap, value)
	}
	return &value, nil
}

func assertMacroResponseFeasible(dryRun bool, stepCount int, cap *int64) error {
	if cap == nil {
		return nil
	}
	shell := func(base map[string]any, tabsOmitted bool) map[string]any {
		for key, value := range macroTruncation(stepCount, stepCount, stepCount, *cap, tabsOmitted) {
			base[key] = value
		}
		base["steps"] = []any{}
		return base
	}
	shells := []map[string]any{shell(map[string]any{"dryRun": true, "ok": true}, false)}
	if !dryRun {
		shells = []map[string]any{
			shell(map[string]any{"dryRun": false, "ok": true}, true),
			shell(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "budgetExceeded", "failedStep": stepCount}, true),
		}
	}
	required := int64(0)
	for _, value := range shells {
		if size := responseBytes(value); size > required {
			required = size
		}
	}
	if required > *cap {
		return fmt.Errorf("run_macro: maxResponseBytes が小さすぎます（truncation metadataだけでも%dバイト必要です）", required)
	}
	return nil
}

func limitMacroResponse(result map[string]any, cap *int64) (map[string]any, error) {
	if cap == nil || responseBytes(result) <= *cap {
		return result, nil
	}
	steps, ok := result["steps"].([]any)
	if !ok {
		return nil, fmt.Errorf("rinka: fail-closed（run_macro応答のstepsが配列ではありません）")
	}
	total := len(steps)
	_, hadTabs := result["tabs"]
	base := copyArgs(result)
	delete(base, "tabs")
	for completed := total; completed >= 0; completed-- {
		candidate := copyArgs(base)
		candidate["steps"] = steps[:completed]
		for key, value := range macroTruncation(completed, total-completed, total, *cap, hadTabs) {
			candidate[key] = value
		}
		if responseBytes(candidate) <= *cap {
			return candidate, nil
		}
	}
	return nil, fmt.Errorf("rinka: fail-closed（run_macro応答を上限内へ省略できません）")
}

func nowMillis(deps Deps) int64 {
	if deps.Now != nil {
		return deps.Now()
	}
	return time.Now().UnixMilli()
}

func runMacro(args map[string]any, deps Deps) (map[string]any, error) {
	if err := requireExactArgs("run_macro", args, []string{"name", "macro", "dryRun", "steps", "maxResponseBytes"}, []string{}); err != nil {
		return nil, err
	}
	_, hasSteps := args["steps"]
	_, hasMacro := args["macro"]
	if hasSteps == hasMacro {
		return nil, fmt.Errorf("run_macro: steps と macro はどちらか一方だけを指定してください")
	}
	macroName := ""
	if rawName, exists := args["name"]; exists {
		name, ok := rawName.(string)
		if !ok || model.StringLength(name) < 1 || model.StringLength(name) > 200 {
			return nil, fmt.Errorf("name は1〜200字の文字列で指定してください")
		}
		macroName = name
	}
	dryRun := true
	if rawDryRun, exists := args["dryRun"]; exists {
		value, ok := rawDryRun.(bool)
		if !ok {
			return nil, fmt.Errorf("dryRun は true/false で指定してください（既定true=静的検査のみ）")
		}
		dryRun = value
	}
	var rawSteps any
	if hasMacro {
		saved, err := macros.Load(deps.Config.MacrosPath, args["macro"])
		if err != nil {
			return nil, err
		}
		rawSteps = saved.Steps
		macroName = saved.Name
	} else {
		rawSteps = args["steps"]
	}
	steps, err := parseMacro(rawSteps, deps)
	if err != nil {
		return nil, err
	}
	rawCap, capExists := args["maxResponseBytes"]
	cap, err := parseMacroResponseCap(rawCap, capExists, deps.Config.MacroMaxResponseBytes)
	if err != nil {
		return nil, err
	}
	if err := assertMacroResponseFeasible(dryRun, len(steps), cap); err != nil {
		return nil, err
	}
	dryRunAudit := 0
	if dryRun {
		dryRunAudit = 1
	}
	recordAudit(deps, "run_macro", map[string]any{"name": macroName, "steps": len(steps), "dryRun": dryRunAudit})
	if dryRun {
		report := make([]any, 0, len(steps))
		for _, step := range steps {
			var tab any
			if step.TabSet {
				tab = step.Tab
			}
			report = append(report, map[string]any{"call": step.Call, "tab": tab, "ok": true})
		}
		return limitMacroResponse(map[string]any{"dryRun": true, "ok": true, "steps": report}, cap)
	}

	startedAt := nowMillis(deps)
	budgetMs := deps.Config.MacroBudgetSec * 1000
	labels := map[string]int64{}
	report := []any{}
	for _, step := range steps {
		if nowMillis(deps)-startedAt > budgetMs {
			return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "budgetExceeded", "failedStep": len(report), "steps": report}, cap)
		}
		execArgs := copyArgs(step.Args)
		if step.TabSet && step.Call != "open_tab" {
			tabID, exists := labels[step.Tab]
			if !exists {
				return nil, fmt.Errorf("rinka: fail-closed（ラベル %s の実行時解決に失敗しました）", step.Tab)
			}
			execArgs["tabId"] = tabID
		}
		result, callErr := CallTool(step.Call, execArgs, deps)
		if callErr != nil {
			report = append(report, map[string]any{"call": step.Call, "ok": false, "error": callErr.Error()})
			return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "stepFailed", "failedStep": len(report) - 1, "steps": report}, cap)
		}
		if step.Call == "open_tab" && step.TabSet {
			tab, ok := model.TabInfoFrom(result["tab"])
			if !ok {
				return nil, fmt.Errorf("rinka: fail-closed（open_tab の応答形が不正です）")
			}
			labels[step.Tab] = tab.TabID
		}
		if step.Call == "close_tab" && step.TabSet {
			delete(labels, step.Tab)
		}
		entry := map[string]any{"call": step.Call, "ok": true, "result": result}
		if step.ExpectSet {
			met := expectMet(step.Call, step.Expect, result)
			entry["ok"] = met
			entry["expectMet"] = met
			report = append(report, entry)
			if !met {
				return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "expectUnmet", "failedStep": len(report) - 1, "steps": report}, cap)
			}
		} else {
			report = append(report, entry)
		}
	}
	finalTabs, err := CallTool("list_tabs", map[string]any{}, deps)
	if err != nil {
		return nil, err
	}
	return limitMacroResponse(map[string]any{"dryRun": false, "ok": true, "steps": report, "tabs": finalTabs["tabs"]}, cap)
}
