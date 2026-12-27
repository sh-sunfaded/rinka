package main

import (
	"fmt"
	"regexp"
	"strings"
)

type ToolDeps struct {
	Config  Config
	Audit   *Audit
	Backend Backend
	Now     func() int64
}

func validatedInt(validated map[string]any, key string) int {
	value, _ := asInt(validated[key])
	return value
}

func validatedString(validated map[string]any, key string) string {
	value, _ := asString(validated[key])
	return value
}

func validatedPage(validated map[string]any) PageRequest {
	page, _ := validated["page"].(PageRequest)
	return page
}

func validatedRecord(validated map[string]any, key string) map[string]any {
	value, _ := asRecord(validated[key])
	return value
}

func arrayValues(value any) ([]any, bool) {
	switch items := value.(type) {
	case []any:
		return items, true
	case []map[string]any:
		out := make([]any, 0, len(items))
		for _, item := range items {
			out = append(out, item)
		}
		return out, true
	default:
		return nil, false
	}
}

func requireWriteMode(deps *ToolDeps) error {
	if deps.Backend.GetMode() != "write" {
		return fmt.Errorf("%s", writeGuide)
	}
	return nil
}

func requireMacroAdmin(deps *ToolDeps) error {
	if !deps.Config.MacroAdmin {
		return fmt.Errorf("%s", macroAdminGuide)
	}
	return nil
}

func tabFromResult(result map[string]any) map[string]any {
	tab, _ := asRecord(result["tab"])
	return tab
}

func execTool(validated map[string]any, deps *ToolDeps) (map[string]any, error) {
	name := validatedString(validated, "tool")
	id := validatedInt(validated, "tabId")
	switch name {
	case "list_tabs":
		deps.Audit.record("list_tabs", map[string]any{}, nil)
		return callBackend(deps.Backend, "tabs/list", map[string]any{}, "rinka: fail-closed（タブ一覧を取得できません）", nil)
	case "read_tab":
		deps.Audit.record("read_tab", map[string]any{"tabId": id}, nil)
		page := validatedPage(validated)
		result, err := callBackend(deps.Backend, "tabs/read", pagingFields(map[string]any{"tabId": id}, &page), "rinka: fail-closed（本文を取得できません）", &page)
		if err != nil {
			return nil, err
		}
		text := validatedString(result, "text")
		prefix := ""
		if stringEquals(result["via"], "fetch") {
			prefix = "[fetch経由: scriptingが拒否されたため拡張fetchで取得]\n"
		}
		var addonPage map[string]any
		if value, ok := asRecord(result["page"]); ok {
			addonPage = value
		}
		paged := pageWindowText(text, addonPage, page)
		budget := deps.Config.ReadMaxBytes - len([]byte(prefix))
		body := truncateBytes(paged.WindowText, budget)
		content := truncateBytes(prefix+body, deps.Config.ReadMaxBytes)
		out := map[string]any{"tab": result["tab"], "content": wrapUntrusted(content)}
		return mergeRecords(out, pageMetadata(paged, body, page)), nil
	case "screenshot":
		deps.Audit.record("screenshot", map[string]any{"tabId": id}, nil)
		result, err := callBackend(deps.Backend, "tabs/capture", map[string]any{"tabId": id}, "rinka: fail-closed（スクリーンショットを取得できません）", nil)
		if err != nil {
			return nil, err
		}
		encoded := validatedString(result, "base64")
		if len([]byte(encoded)) > deps.Config.ScreenshotMaxBytes {
			return nil, fmt.Errorf("スクリーンショットが上限を超えています。上限を上げるかページを縮小してください")
		}
		return map[string]any{"tab": result["tab"], "pngBase64": encoded}, nil
	case "search_history":
		query := validatedString(validated, "query")
		limit := validatedInt(validated, "limit")
		deps.Audit.record("search_history", map[string]any{"query": query, "limit": limit}, nil)
		if limit > deps.Config.HistoryMaxRows {
			limit = deps.Config.HistoryMaxRows
		}
		result, err := callBackend(deps.Backend, "history/search", map[string]any{"query": query, "limit": limit}, "rinka: fail-closed（履歴を検索できません）", nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"rows": result["rows"]}, nil
	case "select_options":
		selector := validatedString(validated, "selector")
		deps.Audit.record("select_options", map[string]any{"tabId": id, "selector": selector}, nil)
		result, err := callBackend(deps.Backend, "selects/list", map[string]any{"tabId": id, "selector": selector}, "rinka: fail-closed（select一覧を取得できません）", nil)
		if err != nil {
			return nil, err
		}
		selects, _ := arrayValues(result["selects"])
		content, err := jsonContent("select一覧", selects, deps.Config.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		selectedValues := []any{}
		selectedTexts := []any{}
		optionCount := 0
		selectionTruncated := len(selects) >= 8
		for _, rawSelect := range selects {
			selectInfo, _ := asRecord(rawSelect)
			count, _ := asInt(selectInfo["optionCount"])
			optionCount += count
			options, _ := arrayValues(selectInfo["options"])
			if count > len(options) {
				selectionTruncated = true
			}
			for _, rawOption := range options {
				option, _ := asRecord(rawOption)
				selected, _ := asBool(option["selected"])
				value := validatedString(option, "value")
				text := validatedString(option, "text")
				if isSelectStringCut(value) || isSelectStringCut(text) {
					selectionTruncated = true
				}
				if selected {
					selectedValues = append(selectedValues, value)
					selectedTexts = append(selectedTexts, text)
				}
			}
		}
		aggregates := map[string]any{"selectedValues": selectedValues, "selectedTexts": selectedTexts, "optionCount": optionCount, "selectionTruncated": selectionTruncated}
		contentJSON, _ := marshalJSON(selects)
		aggregateJSON, _ := marshalJSON(aggregates)
		if len(contentJSON)+len(aggregateJSON) > deps.Config.ReadMaxBytes {
			return nil, fmt.Errorf("select一覧と集約が上限を超えています。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください")
		}
		out := map[string]any{"tab": result["tab"], "content": content}
		return mergeRecords(out, aggregates), nil
	case "page_probe":
		selector := validatedString(validated, "selector")
		limit := validatedInt(validated, "limit")
		deps.Audit.record("page_probe", map[string]any{"tabId": id, "selector": selector, "limit": limit}, nil)
		result, err := callBackend(deps.Backend, "probe/list", map[string]any{"tabId": id, "selector": selector, "limit": limit}, "rinka: fail-closed（要素一覧を取得できません）", nil)
		if err != nil {
			return nil, err
		}
		content, err := jsonContent("要素一覧", map[string]any{"total": result["total"], "elements": result["elements"]}, deps.Config.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tab": result["tab"], "content": content}, nil
	case "table_read":
		selector := validatedString(validated, "selector")
		limit := validatedInt(validated, "limit")
		deps.Audit.record("table_read", map[string]any{"tabId": id, "selector": selector, "limit": limit}, nil)
		result, err := callBackend(deps.Backend, "tables/list", map[string]any{"tabId": id, "selector": selector, "limit": limit}, "rinka: fail-closed（表一覧を取得できません）", nil)
		if err != nil {
			return nil, err
		}
		content, err := jsonContent("表一覧", result["tables"], deps.Config.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tab": result["tab"], "content": content}, nil
	case "wait_tab":
		urlContains := validated["urlContains"]
		textContains := validated["textContains"]
		timeout := validatedInt(validated, "timeoutSec")
		deps.Audit.record("wait_tab", map[string]any{"tabId": id, "urlContains": urlContains, "textContains": textContains, "timeoutSec": timeout}, nil)
		result, err := callBackend(deps.Backend, "tabs/wait", map[string]any{"tabId": id, "urlContains": urlContains, "textContains": textContains, "timeoutSec": timeout}, "rinka: fail-closed（条件待ちに失敗しました）", nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tab": result["tab"], "matched": result["matched"], "elapsedMs": result["elapsedMs"]}, nil
	case "fetch_url":
		requestURL := validatedString(validated, "url")
		method := validatedString(validated, "method")
		headers, _ := validated["headers"].([]map[string]any)
		headerNames := []string{}
		headerLengths := []int{}
		for _, header := range headers {
			headerNames = append(headerNames, validatedString(header, "name"))
			headerLengths = append(headerLengths, len([]byte(validatedString(header, "value"))))
		}
		deps.Audit.record("fetch_url", map[string]any{"url": requestURL, "method": method, "headerNames": headerNames, "headerValueLengths": headerLengths}, nil)
		page := validatedPage(validated)
		result, err := callBackend(deps.Backend, "net/fetch", pagingFields(map[string]any{"url": requestURL, "method": method, "headers": headers}, &page), "rinka: fail-closed（URLを取得できません）", &page)
		if err != nil {
			return nil, err
		}
		var addonPage map[string]any
		if value, ok := asRecord(result["page"]); ok {
			addonPage = value
		}
		paged := pageWindowText(validatedString(result, "body"), addonPage, page)
		body := truncateBytes(paged.WindowText, deps.Config.ReadMaxBytes)
		out := map[string]any{"url": requestURL, "status": result["status"], "ok": result["ok"], "contentType": result["contentType"], "body": wrapUntrusted(body)}
		return mergeRecords(out, pageMetadata(paged, body, page)), nil
	case "fetch_page":
		requestURL := validatedString(validated, "url")
		method := validatedString(validated, "method")
		deps.Audit.record("fetch_page", map[string]any{"tabId": id, "url": requestURL, "method": method}, nil)
		page := validatedPage(validated)
		result, err := callBackend(deps.Backend, "page/fetch", pagingFields(map[string]any{"tabId": id, "url": requestURL, "method": method}, &page), "rinka: fail-closed（ページからURLを取得できません）", &page)
		if err != nil {
			return nil, err
		}
		var addonPage map[string]any
		if value, ok := asRecord(result["page"]); ok {
			addonPage = value
		}
		paged := pageWindowText(validatedString(result, "body"), addonPage, page)
		body := truncateBytes(paged.WindowText, deps.Config.ReadMaxBytes)
		out := map[string]any{"tab": result["tab"], "url": result["url"], "method": result["method"], "responseUrl": result["responseUrl"], "status": result["status"], "ok": result["ok"], "contentType": result["contentType"], "body": wrapUntrusted(body)}
		return mergeRecords(out, pageMetadata(paged, body, page)), nil
	case "read_storage":
		key := validatedString(validated, "key")
		area := validatedString(validated, "area")
		auditArgs := map[string]any{"tabId": id, "key": key, "area": area}
		backendArgs := map[string]any{"tabId": id, "key": key, "area": area}
		if area == "indexeddb" {
			auditArgs["database"] = validated["database"]
			auditArgs["store"] = validated["store"]
			backendArgs["database"] = validated["database"]
			backendArgs["store"] = validated["store"]
		}
		deps.Audit.record("read_storage", auditArgs, nil)
		page := validatedPage(validated)
		result, err := callBackend(deps.Backend, "storage/get", pagingFields(backendArgs, &page), "rinka: fail-closed（storageを取得できません）", &page)
		if err != nil {
			return nil, err
		}
		rawValue := result["value"]
		text := ""
		if value, ok := asString(rawValue); ok {
			text = value
		}
		var addonPage map[string]any
		if value, ok := asRecord(result["page"]); ok {
			addonPage = value
		}
		paged := pageWindowText(text, addonPage, page)
		value := truncateBytes(paged.WindowText, deps.Config.ReadMaxBytes)
		metadata := pageMetadata(paged, value, page)
		pagingTruncated, _ := asBool(metadata["truncated"])
		backendTruncated, _ := asBool(result["truncated"])
		exists, _ := asBool(result["exists"])
		out := map[string]any{"tab": result["tab"], "key": key, "exists": exists, "truncated": backendTruncated || pagingTruncated}
		if page.Explicit || pagingTruncated {
			next := metadata["nextOffset"]
			if next == nil {
				next = nil
			}
			out["nextOffset"] = next
		}
		if exists {
			out["value"] = wrapUntrusted(value)
		} else {
			out["value"] = nil
		}
		return out, nil
	case "macro_list":
		deps.Audit.record("macro_list", map[string]any{}, nil)
		macros, err := listMacros(deps.Config.MacrosPath)
		if err != nil {
			return nil, err
		}
		return map[string]any{"macros": macros}, nil
	case "macro_show":
		macroName := validatedString(validated, "name")
		deps.Audit.record("macro_show", map[string]any{"name": macroName}, nil)
		macro, err := showMacro(deps.Config.MacrosPath, macroName, false)
		if err != nil {
			return nil, err
		}
		return map[string]any{"macro": macro}, nil
	case "open_tab":
		requestURL := validatedString(validated, "url")
		active, _ := asBool(validated["active"])
		result, err := callBackend(deps.Backend, "tabs/open", map[string]any{"url": requestURL, "active": active}, "rinka: fail-closed（タブを開けません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record("open_tab", map[string]any{"url": requestURL}, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return map[string]any{"tab": result["tab"]}, nil
	case "close_tab", "activate_tab":
		cmd := "tabs/close"
		if name == "activate_tab" {
			cmd = "tabs/activate"
		}
		result, err := callBackend(deps.Backend, cmd, map[string]any{"tabId": id}, "rinka: fail-closed（タブを操作できません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record(name, map[string]any{"tabId": id}, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return map[string]any{"tab": result["tab"]}, nil
	case "navigate_tab", "reload_tab", "go_back", "go_forward":
		cmd := "tabs/navigate"
		args := map[string]any{"tabId": id}
		auditArgs := map[string]any{"tabId": id}
		if name == "navigate_tab" {
			args["url"] = validated["url"]
			auditArgs["url"] = validated["url"]
		} else if name == "reload_tab" {
			cmd = "tabs/reload"
			args["bypassCache"] = validated["bypassCache"]
			auditArgs["bypassCache"] = validated["bypassCache"]
		} else if name == "go_back" {
			cmd = "tabs/back"
		} else {
			cmd = "tabs/forward"
		}
		result, err := callBackend(deps.Backend, cmd, args, "rinka: fail-closed（タブを操作できません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record(name, auditArgs, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return result, nil
	case "page_click":
		target := validatedRecord(validated, "target")
		args := mergeRecords(map[string]any{"tabId": id}, target)
		result, err := callBackend(deps.Backend, "page/click", args, "rinka: fail-closed（クリックできません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record("page_click", args, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return result, nil
	case "page_fill":
		fields, _ := validated["fields"].([]map[string]any)
		args := map[string]any{"tabId": id, "fields": fields, "sudoFill": deps.Config.SudoFill, "sudoFillUrls": deps.Config.SudoFillURLs}
		result, err := callBackend(deps.Backend, "page/fill", args, "rinka: fail-closed（フォームに入力できません）", nil)
		if err != nil {
			return nil, err
		}
		lengths := []int{}
		for _, field := range fields {
			lengths = append(lengths, len([]byte(validatedString(field, "value"))))
		}
		tab := tabFromResult(result)
		deps.Audit.record("page_fill", map[string]any{"tabId": id, "fieldCount": len(fields), "valueLengths": lengths}, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return result, nil
	case "page_scroll":
		direction := validatedString(validated, "direction")
		amount := validatedInt(validated, "amount")
		result, err := callBackend(deps.Backend, "page/scroll", map[string]any{"tabId": id, "direction": direction, "amount": amount}, "rinka: fail-closed（スクロールできません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record("page_scroll", map[string]any{"tabId": id, "direction": direction, "amount": amount}, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return result, nil
	case "page_key":
		key := validatedString(validated, "key")
		times := validatedInt(validated, "times")
		result, err := callBackend(deps.Backend, "page/key", map[string]any{"tabId": id, "key": key, "times": times}, "rinka: fail-closed（キーを合成できません）", nil)
		if err != nil {
			return nil, err
		}
		tab := tabFromResult(result)
		deps.Audit.record("page_key", map[string]any{"tabId": id, "key": key, "times": times}, &AuditWriteTag{Write: true, URL: validatedString(tab, "url")})
		return mergeRecords(result, map[string]any{"key": key, "times": times}), nil
	case "macro_add":
		summary, err := addMacro(deps.Config.MacrosPath, validated["name"], validated["steps"])
		if err != nil {
			return nil, err
		}
		deps.Audit.record("macro_add", map[string]any{"name": summary.Name, "stepCount": summary.StepCount}, &AuditWriteTag{Write: true})
		return map[string]any{"name": summary.Name, "stepCount": summary.StepCount, "mode": summary.Mode}, nil
	case "macro_delete":
		macroName := validatedString(validated, "name")
		if err := deleteMacro(deps.Config.MacrosPath, macroName); err != nil {
			return nil, err
		}
		deps.Audit.record("macro_delete", map[string]any{"name": macroName}, &AuditWriteTag{Write: true})
		return map[string]any{"deleted": macroName}, nil
	default:
		return nil, fmt.Errorf("未知のツールです: %s", name)
	}
}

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

func macroStepToolAllowed(call string) bool {
	return isKnownTool(call) && call != "run_macro" && !macroManagementTools[call]
}

func validateExpectKeys(call string, expect map[string]any) error {
	if !macroExpectTools[call] {
		return fmt.Errorf("expect はこの工具では指定できません（実測: %s）", call)
	}
	if len(expect) == 0 {
		return fmt.Errorf("expect には urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount のいずれかを指定してください")
	}
	for key, value := range expect {
		allowed := (call == "read_tab" && (key == "urlContains" || key == "text")) ||
			(call == "select_options" && (key == "selectedValues" || key == "selectedTexts" || key == "optionCount")) ||
			(call == "page_fill" && key == "valueLengths") || (macroTransitionTools[call] && key == "urlContains")
		if !allowed {
			return fmt.Errorf("expect の語彙が不正です（実測: %s）", key)
		}
		switch key {
		case "valueLengths":
			items, ok := arrayValues(value)
			if !ok || len(items) < 1 || len(items) > 20 {
				return fmt.Errorf("valueLengths は0以上の整数の配列（1〜20件）で指定してください")
			}
			for _, item := range items {
				number, ok := asInt(item)
				if !ok || number < 0 {
					return fmt.Errorf("valueLengths は0以上の整数の配列（1〜20件）で指定してください")
				}
			}
		case "selectedValues", "selectedTexts":
			items, ok := arrayValues(value)
			if !ok || len(items) > 400 {
				return fmt.Errorf("%s は0〜400件・各2000字以下の文字列配列で指定してください", key)
			}
			for _, item := range items {
				text, ok := asString(item)
				if !ok || utf16Length(text) > 2000 {
					return fmt.Errorf("%s は0〜400件・各2000字以下の文字列配列で指定してください", key)
				}
			}
		case "optionCount":
			number, ok := asInt(value)
			if !ok || number < 0 {
				return fmt.Errorf("optionCount は0以上の安全な整数で指定してください")
			}
		default:
			text, ok := asString(value)
			if !ok || utf16Length(text) < 1 || utf16Length(text) > 2000 {
				return fmt.Errorf("%s は1〜2000字の文字列で指定してください", key)
			}
		}
	}
	return nil
}

func parseMacro(raw any, config Config) ([]map[string]any, error) {
	items, ok := arrayValues(raw)
	if !ok || len(items) < 1 || len(items) > macroMaxSteps {
		return nil, fmt.Errorf("steps は1〜%d件の配列で指定してください", macroMaxSteps)
	}
	steps := []map[string]any{}
	boundEver := map[string]bool{}
	live := map[string]bool{}
	for index, item := range items {
		step, ok := asRecord(item)
		where := fmt.Sprintf("steps[%d]", index)
		if !ok {
			return nil, fmt.Errorf("%s の形が不正です（{call, args, tab?, expect?} で指定してください）", where)
		}
		call, callOK := asString(step["call"])
		args, argsOK := asRecord(step["args"])
		if !callOK || call == "" || !argsOK {
			return nil, fmt.Errorf("%s の形が不正です（{call, args, tab?, expect?} で指定してください）", where)
		}
		if tab, exists := step["tab"]; exists {
			if _, ok := asString(tab); !ok {
				return nil, fmt.Errorf("%s の形が不正です", where)
			}
		}
		if expect, exists := step["expect"]; exists {
			if _, ok := asRecord(expect); !ok {
				return nil, fmt.Errorf("%s の形が不正です", where)
			}
		}
		if !macroStepToolAllowed(call) {
			return nil, fmt.Errorf("%s の call は既存22工具のみ指定できます（実測: %s）", where, call)
		}
		if _, exists := args["tabId"]; exists {
			return nil, fmt.Errorf("%s の args に tabId は指定できません（tab ラベルで参照してください）", where)
		}
		label, hasLabel := asString(step["tab"])
		if call == "open_tab" {
			if !hasLabel {
				return nil, fmt.Errorf("%s の open_tab には tab（これから束縛する新規ラベル）が必要です", where)
			}
			if !macroLabelPattern.MatchString(label) {
				return nil, fmt.Errorf("%s の tab ラベルは英字で始まる1〜16字の英数字/アンダースコアにしてください", where)
			}
			if boundEver[label] {
				return nil, fmt.Errorf("%s の tab ラベル %s は既に使われています（再利用不可）", where, label)
			}
			boundEver[label], live[label] = true, true
		} else if macroTabTools[call] {
			if !hasLabel {
				return nil, fmt.Errorf("%s の %s には tab（参照ラベル）が必要です", where, call)
			}
			if !live[label] {
				return nil, fmt.Errorf("%s は未束縛またはclose済みのラベルを参照しています: %s", where, label)
			}
			if call == "close_tab" {
				delete(live, label)
			}
		} else if _, exists := step["tab"]; exists {
			return nil, fmt.Errorf("%s の %s は tab を取りません", where, call)
		}
		if rawExpect, exists := step["expect"]; exists {
			expect, _ := asRecord(rawExpect)
			if err := validateExpectKeys(call, expect); err != nil {
				return nil, err
			}
		}
		validationArgs := mergeRecords(map[string]any{}, args)
		if macroTabTools[call] {
			validationArgs["tabId"] = 0
		}
		if _, err := validateToolArgs(call, validationArgs, config); err != nil {
			return nil, err
		}
		steps = append(steps, step)
	}
	return steps, nil
}

func exactStringArray(value any, expected []any) bool {
	items, ok := arrayValues(value)
	if !ok || len(items) != len(expected) {
		return false
	}
	for index, item := range items {
		text, ok := asString(item)
		expectedText, expectedOK := asString(expected[index])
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
	expectedText, ok := asString(expected)
	if !ok || !stringEquals(result["navigation"], "committed") || !isTabInfo(result["tabAfter"]) {
		return false
	}
	tab, _ := asRecord(result["tabAfter"])
	actual, _ := asString(tab["url"])
	return strings.Contains(actual, expectedText)
}

func expectMet(call string, expect map[string]any, result map[string]any) bool {
	switch call {
	case "read_tab":
		tab, ok := asRecord(result["tab"])
		content, contentOK := asString(result["content"])
		if !ok || !isTabInfo(tab) || !contentOK {
			return false
		}
		if expected, exists := expect["urlContains"]; exists {
			text, ok := asString(expected)
			url, urlOK := asString(tab["url"])
			if !ok || !urlOK || !strings.Contains(url, text) {
				return false
			}
		}
		if expected, exists := expect["text"]; exists {
			text, ok := asString(expected)
			if !ok || !strings.Contains(content, text) {
				return false
			}
		}
		return true
	case "select_options":
		truncated, ok := asBool(result["selectionTruncated"])
		if !ok || truncated {
			return false
		}
		if expected, exists := expect["selectedValues"]; exists {
			expectedItems, ok := arrayValues(expected)
			if !ok || !exactStringArray(result["selectedValues"], expectedItems) {
				return false
			}
		}
		if expected, exists := expect["selectedTexts"]; exists {
			expectedItems, ok := arrayValues(expected)
			if !ok || !exactStringArray(result["selectedTexts"], expectedItems) {
				return false
			}
		}
		if expected, exists := expect["optionCount"]; exists {
			expectedCount, expectedOK := asInt(expected)
			actualCount, actualOK := asInt(result["optionCount"])
			if !expectedOK || !actualOK || expectedCount != actualCount {
				return false
			}
		}
		return true
	case "page_fill":
		if expected, exists := expect["valueLengths"]; exists {
			expectedItems, ok := arrayValues(expected)
			fields, fieldsOK := arrayValues(result["fields"])
			if !ok || !fieldsOK || len(fields) != len(expectedItems) {
				return false
			}
			for index, rawField := range fields {
				field, ok := asRecord(rawField)
				expectedLength, expectedOK := asInt(expectedItems[index])
				actualLength, actualOK := asInt(field["valueLength"])
				if !ok || !validFillFieldResult(field) || !expectedOK || !actualOK || expectedLength != actualLength {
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

func macroResponseSize(value any) int {
	encoded, err := marshalJSON(value)
	if err != nil {
		return int(^uint(0) >> 1)
	}
	return len(encoded)
}

func macroTruncation(completed, omitted, total, cap int, tabsOmitted bool) map[string]any {
	out := map[string]any{"truncated": true, "completedSteps": completed, "omittedSteps": omitted, "totalSteps": total, "maxResponseBytes": cap}
	if tabsOmitted {
		out["tabsOmitted"] = true
	}
	return out
}

func parseMacroResponseCap(raw any, exists bool, environmentCap *int) (*int, error) {
	if !exists {
		return environmentCap, nil
	}
	value, ok := asInt(raw)
	if !ok || value < 1 || value > macroMaxResponseBytes {
		return nil, fmt.Errorf("run_macro: maxResponseBytes は1〜%dの整数で指定してください", macroMaxResponseBytes)
	}
	if environmentCap != nil && value > *environmentCap {
		return nil, fmt.Errorf("run_macro: maxResponseBytes は環境cap %d 以下で指定してください", *environmentCap)
	}
	return &value, nil
}

func assertMacroResponseFeasible(dryRun bool, stepCount int, cap *int) error {
	if cap == nil {
		return nil
	}
	shell := func(base map[string]any, tabsOmitted bool) map[string]any {
		out := mergeRecords(base, map[string]any{"steps": []any{}})
		return mergeRecords(out, macroTruncation(stepCount, stepCount, stepCount, *cap, tabsOmitted))
	}
	shells := []map[string]any{shell(map[string]any{"dryRun": true, "ok": true}, false)}
	if !dryRun {
		shells = []map[string]any{
			shell(map[string]any{"dryRun": false, "ok": true}, true),
			shell(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "budgetExceeded", "failedStep": stepCount}, true),
		}
	}
	required := 0
	for _, value := range shells {
		if size := macroResponseSize(value); size > required {
			required = size
		}
	}
	if required > *cap {
		return fmt.Errorf("run_macro: maxResponseBytes が小さすぎます（truncation metadataだけでも%dバイト必要です）", required)
	}
	return nil
}

func limitMacroResponse(result map[string]any, cap *int) (map[string]any, error) {
	if cap == nil || macroResponseSize(result) <= *cap {
		return result, nil
	}
	steps, ok := arrayValues(result["steps"])
	if !ok {
		return nil, fmt.Errorf("rinka: fail-closed（run_macro応答のstepsが配列ではありません）")
	}
	total := len(steps)
	_, hadTabs := result["tabs"]
	base := mergeRecords(map[string]any{}, result)
	delete(base, "tabs")
	for completed := total; completed >= 0; completed-- {
		candidate := mergeRecords(base, map[string]any{"steps": steps[:completed]})
		candidate = mergeRecords(candidate, macroTruncation(completed, total-completed, total, *cap, hadTabs))
		if macroResponseSize(candidate) <= *cap {
			return candidate, nil
		}
	}
	return nil, fmt.Errorf("rinka: fail-closed（run_macro応答を上限内へ省略できません）")
}

func runMacro(args map[string]any, deps *ToolDeps) (map[string]any, error) {
	if err := requireExactArgs("run_macro", args, []string{"name", "macro", "dryRun", "steps", "maxResponseBytes"}, nil); err != nil {
		return nil, err
	}
	rawSteps, hasSteps := args["steps"]
	rawMacro, hasMacro := args["macro"]
	if hasSteps == hasMacro {
		return nil, fmt.Errorf("run_macro: steps と macro はどちらか一方だけを指定してください")
	}
	macroName := ""
	if rawName, exists := args["name"]; exists {
		name, ok := asString(rawName)
		if !ok || utf16Length(name) < 1 || utf16Length(name) > 200 {
			return nil, fmt.Errorf("name は1〜200字の文字列で指定してください")
		}
		macroName = name
	}
	dryRun := true
	if raw, exists := args["dryRun"]; exists {
		value, ok := asBool(raw)
		if !ok {
			return nil, fmt.Errorf("dryRun は true/false で指定してください（既定true=静的検査のみ）")
		}
		dryRun = value
	}
	var steps []map[string]any
	var err error
	if hasMacro {
		savedName, nameErr := validateMacroName(rawMacro)
		if nameErr != nil {
			return nil, nameErr
		}
		saved, loadErr := loadMacro(deps.Config.MacrosPath, savedName)
		if loadErr != nil {
			return nil, loadErr
		}
		steps, err = parseMacro(saved.Steps, deps.Config)
		macroName = savedName
	} else {
		steps, err = parseMacro(rawSteps, deps.Config)
	}
	if err != nil {
		return nil, err
	}
	rawCap, hasCap := args["maxResponseBytes"]
	cap, err := parseMacroResponseCap(rawCap, hasCap, deps.Config.MacroMaxResponseBytes)
	if err != nil {
		return nil, err
	}
	if err := assertMacroResponseFeasible(dryRun, len(steps), cap); err != nil {
		return nil, err
	}
	deps.Audit.record("run_macro", map[string]any{"name": macroName, "steps": len(steps), "dryRun": map[bool]int{true: 1, false: 0}[dryRun]}, nil)
	if dryRun {
		reports := []any{}
		for _, step := range steps {
			label := step["tab"]
			if label == nil {
				label = nil
			}
			reports = append(reports, map[string]any{"call": step["call"], "tab": label, "ok": true})
		}
		return limitMacroResponse(map[string]any{"dryRun": true, "ok": true, "steps": reports}, cap)
	}
	started := deps.Now()
	budget := int64(deps.Config.MacroBudgetSec * 1000)
	labels := map[string]int{}
	reports := []any{}
	for _, step := range steps {
		if deps.Now()-started > budget {
			return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "budgetExceeded", "failedStep": len(reports), "steps": reports}, cap)
		}
		call := validatedString(step, "call")
		execArgs := mergeRecords(map[string]any{}, validatedRecord(step, "args"))
		label, hasLabel := asString(step["tab"])
		if hasLabel && call != "open_tab" {
			id, ok := labels[label]
			if !ok {
				return nil, fmt.Errorf("rinka: fail-closed（ラベル %s の実行時解決に失敗しました）", label)
			}
			execArgs["tabId"] = id
		}
		result, callErr := callTool(call, execArgs, deps)
		if callErr != nil {
			reports = append(reports, map[string]any{"call": call, "ok": false, "error": callErr.Error()})
			return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "stepFailed", "failedStep": len(reports) - 1, "steps": reports}, cap)
		}
		if call == "open_tab" && hasLabel {
			tab := tabFromResult(result)
			id, ok := tabID(tab)
			if !ok || !isTabInfo(tab) {
				return nil, fmt.Errorf("rinka: fail-closed（open_tab の応答形が不正です）")
			}
			labels[label] = id
		}
		if call == "close_tab" && hasLabel {
			delete(labels, label)
		}
		if rawExpect, exists := step["expect"]; exists {
			expect, _ := asRecord(rawExpect)
			met := expectMet(call, expect, result)
			reports = append(reports, map[string]any{"call": call, "ok": met, "expectMet": met, "result": result})
			if !met {
				return limitMacroResponse(map[string]any{"dryRun": false, "ok": false, "stoppedReason": "expectUnmet", "failedStep": len(reports) - 1, "steps": reports}, cap)
			}
		} else {
			reports = append(reports, map[string]any{"call": call, "ok": true, "result": result})
		}
	}
	finalTabs, err := callTool("list_tabs", map[string]any{}, deps)
	if err != nil {
		return nil, err
	}
	return limitMacroResponse(map[string]any{"dryRun": false, "ok": true, "steps": reports, "tabs": finalTabs["tabs"]}, cap)
}

func requireToolCapabilities(name string, validated map[string]any, deps *ToolDeps) error {
	switch name {
	case "read_storage":
		area := validatedString(validated, "area")
		if area != "local" && area != "session" && area != "cookie" && area != "indexeddb" {
			return fmt.Errorf("read_storage: area が不正です")
		}
		return requireStorageArea(deps.Backend, area)
	case "fetch_page":
		return requireCapability(deps.Backend, "authenticationInfo")
	case "fetch_url":
		headers, _ := validated["headers"].([]map[string]any)
		for _, header := range headers {
			if strings.ToLower(validatedString(header, "name")) == "authorization" {
				return requireCapability(deps.Backend, "authenticationInfo")
			}
		}
	case "page_fill":
		if err := requireCapability(deps.Backend, "personallyIdentifyingInfo"); err != nil {
			return err
		}
		if deps.Config.SudoFill {
			return requireCapability(deps.Backend, "authenticationInfo")
		}
	}
	return nil
}

func callTool(name string, rawArgs any, deps *ToolDeps) (map[string]any, error) {
	args, ok := asRecord(rawArgs)
	if !ok {
		args = map[string]any{}
	}
	if name == "run_macro" {
		return runMacro(args, deps)
	}
	if !isKnownTool(name) {
		return nil, fmt.Errorf("未知のツールです: %s", name)
	}
	if isWriteTool(name) {
		if err := requireWriteMode(deps); err != nil {
			return nil, err
		}
		if macroAdminTools[name] {
			if err := requireMacroAdmin(deps); err != nil {
				return nil, err
			}
		}
	}
	validated, err := validateToolArgs(name, args, deps.Config)
	if err != nil {
		return nil, err
	}
	if err := requireToolCapabilities(name, validated, deps); err != nil {
		return nil, err
	}
	return execTool(validated, deps)
}
