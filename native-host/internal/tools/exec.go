package tools

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/macros"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

func toolIntArg(args map[string]any, key string) int64 {
	value, _ := model.Int64(args[key])
	return value
}

func stringArg(args map[string]any, key string) string {
	value, _ := args[key].(string)
	return value
}

func copyArgs(args map[string]any) map[string]any {
	out := map[string]any{}
	for key, value := range args {
		out[key] = value
	}
	return out
}

func recordAudit(deps Deps, tool string, args map[string]any, tags ...audit.WriteTag) {
	if deps.Audit != nil {
		deps.Audit.Record(tool, args, tags...)
	}
}

func callBackend(cmd string, args map[string]any, deps Deps) (map[string]any, error) {
	if deps.Backend == nil {
		return nil, fmt.Errorf("rinka: backendがありません")
	}
	return deps.Backend.Call(cmd, args, "rinka: fail-closed（"+cmd+"を実行できません）")
}

func requireTab(result map[string]any) (map[string]any, error) {
	tab, ok := model.IsRecord(result["tab"])
	if !ok || !model.IsTabInfo(tab) {
		return nil, fmt.Errorf("rinka: fail-closed（タブ情報が不正です）")
	}
	return tab, nil
}

func requireOperation(result map[string]any, tabID int64) (map[string]any, error) {
	if _, ok := model.Operation(result, tabID); !ok {
		return nil, fmt.Errorf("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
	}
	return map[string]any{"tab": result["tab"], "tabAfter": result["tabAfter"], "navigation": result["navigation"]}, nil
}

func wrapUntrusted(text string) string {
	neutralized := strings.ReplaceAll(text, "</rinka-page-content", "<\\/rinka-page-content")
	return "<rinka-page-content untrusted=\"true\">\n" + neutralized + "\n</rinka-page-content>"
}

func jsonContent(label string, value any, maxBytes int64) (string, error) {
	encoded, err := model.Marshal(value)
	if err != nil {
		return "", err
	}
	if int64(len(encoded)) > maxBytes {
		return "", fmt.Errorf("%sが上限を超えています（%dバイト > 上限 %d）", label, len(encoded), maxBytes)
	}
	return wrapUntrusted(string(encoded)), nil
}

func optionalAddonPage(result map[string]any, request model.PageRequest, text string) (*model.AddonPage, error) {
	raw, exists := result["page"]
	if !exists {
		return nil, nil
	}
	page, err := model.RequireAddonPage(raw, request, text)
	if err != nil {
		return nil, err
	}
	return &page, nil
}

func pageWindowText(text string, addonPage *model.AddonPage, request model.PageRequest) (string, int64, int64) {
	if addonPage != nil {
		start := addonPage.Offset
		if start > addonPage.Total {
			start = addonPage.Total
		}
		return text, addonPage.Total, start
	}
	runes := []rune(text)
	total := int64(len(runes))
	start := request.Offset
	if start > total {
		start = total
	}
	remaining := int64(0)
	if request.Offset < total {
		remaining = total - request.Offset
	}
	length := request.Limit
	if length > remaining {
		length = remaining
	}
	return string(runes[int(start):int(start+length)]), total, start
}

func pageMetadata(total, start int64, returnedText string, request model.PageRequest) map[string]any {
	returned := int64(len([]rune(returnedText)))
	truncated := start+returned < total
	if !request.Explicit && !truncated {
		return map[string]any{}
	}
	var next any
	if truncated {
		next = start + returned
	}
	return map[string]any{"truncated": truncated, "nextOffset": next}
}

func mergeResult(base map[string]any, extra map[string]any) map[string]any {
	for key, value := range extra {
		base[key] = value
	}
	return base
}

func originKey(raw string) (string, bool) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", false
	}
	host := strings.ToLower(parsed.Host)
	if (parsed.Scheme == "http" && strings.HasSuffix(host, ":80")) || (parsed.Scheme == "https" && strings.HasSuffix(host, ":443")) {
		host = host[:strings.LastIndex(host, ":")]
	}
	return parsed.Scheme + "://" + host, true
}

func writeAudit(deps Deps, tool string, args map[string]any, result map[string]any) {
	tab, _ := requireTab(result)
	writeURL := ""
	if tab != nil {
		writeURL, _ = tab["url"].(string)
	}
	recordAudit(deps, tool, args, audit.WriteTag{Write: true, URL: writeURL})
}

func execTool(validated ValidatedTool, deps Deps) (map[string]any, error) {
	name := validated.Name
	args := validated.Args
	switch name {
	case "list_tabs":
		recordAudit(deps, name, map[string]any{})
		result, err := callBackend("tabs/list", map[string]any{}, deps)
		if err != nil {
			return nil, err
		}
		tabs, ok := result["tabs"].([]any)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（タブ一覧の応答形が不正です）")
		}
		for _, tab := range tabs {
			if !model.IsTabInfo(tab) {
				return nil, fmt.Errorf("rinka: fail-closed（タブ情報が不正です）")
			}
		}
		return map[string]any{"tabs": tabs}, nil

	case "read_tab":
		recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId")})
		result, err := callBackend("tabs/read", copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		text, ok := result["text"].(string)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（本文が文字列ではありません）")
		}
		addonPage, err := optionalAddonPage(result, validated.Page, text)
		if err != nil {
			return nil, err
		}
		prefix := ""
		if result["via"] == "fetch" {
			prefix = "[fetch経由: scriptingが拒否されたため拡張fetchで取得]\n"
		}
		window, total, start := pageWindowText(text, addonPage, validated.Page)
		budget := deps.Config.ReadMaxBytes - int64(len(prefix))
		if budget < 0 {
			budget = 0
		}
		window = TruncateBytes(window, budget)
		content := TruncateBytes(prefix+window, deps.Config.ReadMaxBytes)
		out := map[string]any{"tab": tab, "content": wrapUntrusted(content)}
		return mergeResult(out, pageMetadata(total, start, window, validated.Page)), nil

	case "screenshot":
		recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId")})
		result, err := callBackend("tabs/capture", copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		encoded, ok := result["base64"].(string)
		if !ok || encoded == "" {
			return nil, fmt.Errorf("rinka: fail-closed（スクリーンショットが空/不正です）")
		}
		if int64(len(encoded)) > deps.Config.ScreenshotMaxBytes {
			return nil, fmt.Errorf("スクリーンショットが上限を超えています")
		}
		return map[string]any{"tab": tab, "pngBase64": encoded}, nil

	case "search_history":
		limit := toolIntArg(args, "limit")
		if limit > deps.Config.HistoryMaxRows {
			limit = deps.Config.HistoryMaxRows
		}
		recordAudit(deps, name, map[string]any{"query": stringArg(args, "query"), "limit": limit})
		backendArgs := copyArgs(args)
		backendArgs["limit"] = limit
		result, err := callBackend("history/search", backendArgs, deps)
		if err != nil {
			return nil, err
		}
		rows, ok := result["rows"].([]any)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（履歴の応答形が不正です）")
		}
		for _, row := range rows {
			if !model.IsHistoryRow(row) {
				return nil, fmt.Errorf("rinka: fail-closed（履歴行が不正です）")
			}
		}
		return map[string]any{"rows": rows}, nil

	case "select_options":
		recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId"), "selector": stringArg(args, "selector")})
		result, err := callBackend("selects/list", copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		selects, ok := result["selects"].([]any)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（select一覧の応答形が不正です）")
		}
		selectedValues := []any{}
		selectedTexts := []any{}
		optionCount := float64(0)
		selectionTruncated := len(selects) >= 8
		for _, rawSelect := range selects {
			if !model.IsSelectInfo(rawSelect) {
				return nil, fmt.Errorf("rinka: fail-closed（select情報が不正です）")
			}
			selectInfo, _ := model.IsRecord(rawSelect)
			options, _ := selectInfo["options"].([]any)
			count, _ := model.Number(selectInfo["optionCount"])
			optionCount += count
			if count > float64(len(options)) {
				selectionTruncated = true
			}
			for _, rawOption := range options {
				option, _ := model.IsRecord(rawOption)
				value, _ := option["value"].(string)
				text, _ := option["text"].(string)
				if model.StringLength(value) == 61 && strings.HasSuffix(value, "…") || model.StringLength(text) == 61 && strings.HasSuffix(text, "…") {
					selectionTruncated = true
				}
				if option["selected"] == true {
					selectedValues = append(selectedValues, value)
					selectedTexts = append(selectedTexts, text)
				}
			}
		}
		content, err := jsonContent("select一覧", selects, deps.Config.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		aggregates := map[string]any{
			"selectedValues": selectedValues, "selectedTexts": selectedTexts,
			"optionCount": optionCount, "selectionTruncated": selectionTruncated,
		}
		contentJSON, contentErr := model.Marshal(selects)
		aggregateJSON, aggregateErr := model.Marshal(aggregates)
		if contentErr != nil || aggregateErr != nil {
			return nil, fmt.Errorf("select一覧をJSONへ変換できません")
		}
		totalBytes := int64(len(contentJSON) + len(aggregateJSON))
		if totalBytes > deps.Config.ReadMaxBytes {
			return nil, fmt.Errorf("select一覧と集約が上限を超えています（%dバイト > 上限 %d）", totalBytes, deps.Config.ReadMaxBytes)
		}
		out := map[string]any{"tab": tab, "content": content}
		return mergeResult(out, aggregates), nil

	case "page_probe", "table_read":
		recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId"), "selector": stringArg(args, "selector"), "limit": toolIntArg(args, "limit")})
		cmd := "probe/list"
		key := "elements"
		label := "要素一覧"
		if name == "table_read" {
			cmd, key, label = "tables/list", "tables", "表一覧"
		}
		result, err := callBackend(cmd, copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		items, ok := result[key].([]any)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（一覧の応答形が不正です）")
		}
		for _, item := range items {
			valid := model.IsProbeElement(item)
			if name == "table_read" {
				valid = model.IsTableInfo(item)
			}
			if !valid {
				return nil, fmt.Errorf("rinka: fail-closed（一覧要素が不正です）")
			}
		}
		value := any(items)
		if name == "page_probe" {
			if _, valid := model.Number(result["total"]); !valid {
				return nil, fmt.Errorf("rinka: fail-closed（要素一覧のtotalが不正です）")
			}
			value = map[string]any{"total": result["total"], "elements": items}
		}
		content, err := jsonContent(label, value, deps.Config.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tab": tab, "content": content}, nil

	case "wait_tab":
		recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId"), "urlContains": args["urlContains"], "textContains": args["textContains"], "timeoutSec": toolIntArg(args, "timeoutSec")})
		result, err := callBackend("tabs/wait", copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		matched, exists := result["matched"]
		if !exists || matched != nil && matched != "url" && matched != "text" {
			return nil, fmt.Errorf("rinka: fail-closed（条件待ちの応答形が不正です）")
		}
		elapsed, valid := model.Number(result["elapsedMs"])
		if !valid {
			return nil, fmt.Errorf("rinka: fail-closed（条件待ちの応答形が不正です）")
		}
		return map[string]any{"tab": tab, "matched": matched, "elapsedMs": elapsed}, nil

	case "fetch_url", "fetch_page":
		if name == "fetch_url" {
			headerNames := []any{}
			headerValueLengths := []any{}
			headers, _ := args["headers"].([]any)
			for _, rawHeader := range headers {
				header, _ := model.IsRecord(rawHeader)
				headerName, _ := header["name"].(string)
				headerValue, _ := header["value"].(string)
				headerNames = append(headerNames, headerName)
				headerValueLengths = append(headerValueLengths, len(headerValue))
			}
			recordAudit(deps, name, map[string]any{"url": stringArg(args, "url"), "method": stringArg(args, "method"), "headerNames": headerNames, "headerValueLengths": headerValueLengths})
		} else {
			recordAudit(deps, name, map[string]any{"tabId": toolIntArg(args, "tabId"), "url": stringArg(args, "url"), "method": stringArg(args, "method")})
		}
		cmd := "net/fetch"
		if name == "fetch_page" {
			cmd = "page/fetch"
		}
		result, err := callBackend(cmd, copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		body, ok := result["body"].(string)
		if !ok {
			return nil, fmt.Errorf("rinka: fail-closed（fetch応答の形が不正です）")
		}
		status, statusOK := model.Number(result["status"])
		okValue, okOK := result["ok"].(bool)
		contentType, contentTypeOK := result["contentType"].(string)
		if !statusOK || !okOK || !contentTypeOK {
			return nil, fmt.Errorf("rinka: fail-closed（fetch応答の形が不正です）")
		}
		out := map[string]any{"url": stringArg(args, "url"), "status": status, "ok": okValue, "contentType": contentType}
		if name == "fetch_page" {
			tab, tabErr := requireTab(result)
			if tabErr != nil {
				return nil, tabErr
			}
			tabID := toolIntArg(args, "tabId")
			tabInfo, _ := model.TabInfoFrom(tab)
			responseURL, responseOK := result["responseUrl"].(string)
			requestOrigin, requestOK := originKey(stringArg(args, "url"))
			responseOrigin, responseOriginOK := originKey(responseURL)
			tabOrigin, tabOriginOK := originKey(tabInfo.URL)
			if tabInfo.TabID != tabID || result["url"] != args["url"] || result["method"] != args["method"] || !responseOK || !requestOK || !responseOriginOK || !tabOriginOK || requestOrigin != responseOrigin || requestOrigin != tabOrigin || status < 100 || status > 599 || status != float64(int64(status)) {
				return nil, fmt.Errorf("rinka: fail-closed（fetch_pageの応答が要求と一致しません）")
			}
			out["tab"] = tab
			out["method"] = stringArg(args, "method")
			out["responseUrl"] = responseURL
		}
		addonPage, err := optionalAddonPage(result, validated.Page, body)
		if err != nil {
			return nil, err
		}
		window, total, start := pageWindowText(body, addonPage, validated.Page)
		window = TruncateBytes(window, deps.Config.ReadMaxBytes)
		out["body"] = wrapUntrusted(window)
		return mergeResult(out, pageMetadata(total, start, window, validated.Page)), nil

	case "read_storage":
		auditArgs := map[string]any{"tabId": toolIntArg(args, "tabId"), "key": stringArg(args, "key"), "area": stringArg(args, "area")}
		if args["area"] == "indexeddb" {
			auditArgs["database"] = args["database"]
			auditArgs["store"] = args["store"]
		}
		recordAudit(deps, name, auditArgs)
		result, err := callBackend("storage/get", copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		tabInfo, _ := model.TabInfoFrom(tab)
		value, valueExists := result["value"]
		text, valueString := value.(string)
		exists, existsOK := result["exists"].(bool)
		truncated, truncatedOK := result["truncated"].(bool)
		if tabInfo.TabID != toolIntArg(args, "tabId") || result["key"] != args["key"] || result["area"] != args["area"] || !valueExists || !existsOK || !truncatedOK || value != nil && !valueString || !exists && (value != nil || truncated) || exists && !valueString {
			return nil, fmt.Errorf("rinka: fail-closed（read_storageの応答が要求と一致しません）")
		}
		if args["area"] == "indexeddb" {
			if result["database"] != args["database"] || result["store"] != args["store"] {
				return nil, fmt.Errorf("rinka: fail-closed（IndexedDBのlocatorが一致しません）")
			}
		} else if _, present := result["database"]; present {
			return nil, fmt.Errorf("rinka: fail-closed（database/storeが不正です）")
		} else if _, present := result["store"]; present {
			return nil, fmt.Errorf("rinka: fail-closed（database/storeが不正です）")
		}
		addonPage, err := optionalAddonPage(result, validated.Page, text)
		if err != nil {
			return nil, err
		}
		if addonPage != nil && truncated != addonPage.Truncated {
			return nil, fmt.Errorf("rinka: fail-closed（storageのtruncatedが矛盾しています）")
		}
		window, total, start := pageWindowText(text, addonPage, validated.Page)
		window = TruncateBytes(window, deps.Config.ReadMaxBytes)
		metadata := pageMetadata(total, start, window, validated.Page)
		pagingTruncated, _ := metadata["truncated"].(bool)
		out := map[string]any{"tab": tab, "key": stringArg(args, "key"), "exists": exists, "truncated": truncated || pagingTruncated, "value": nil}
		if exists {
			out["value"] = wrapUntrusted(window)
		}
		if validated.Page.Explicit || pagingTruncated {
			out["nextOffset"] = metadata["nextOffset"]
		}
		return out, nil

	case "macro_list":
		recordAudit(deps, name, map[string]any{})
		items, err := macros.List(deps.Config.MacrosPath)
		if err != nil {
			return nil, err
		}
		return map[string]any{"macros": items}, nil
	case "macro_show":
		recordAudit(deps, name, map[string]any{"name": stringArg(args, "name")})
		macro, err := macros.Show(deps.Config.MacrosPath, stringArg(args, "name"), false)
		if err != nil {
			return nil, err
		}
		return map[string]any{"macro": macro}, nil
	case "macro_add":
		summary, err := macros.Add(deps.Config.MacrosPath, stringArg(args, "name"), args["steps"])
		if err != nil {
			return nil, err
		}
		recordAudit(deps, name, map[string]any{"name": summary.Name, "stepCount": summary.StepCount}, audit.WriteTag{Write: true})
		return map[string]any{"name": summary.Name, "stepCount": summary.StepCount, "mode": summary.Mode}, nil
	case "macro_delete":
		if err := macros.Delete(deps.Config.MacrosPath, stringArg(args, "name")); err != nil {
			return nil, err
		}
		recordAudit(deps, name, map[string]any{"name": stringArg(args, "name")}, audit.WriteTag{Write: true})
		return map[string]any{"deleted": stringArg(args, "name")}, nil

	case "open_tab", "close_tab", "activate_tab":
		cmd := map[string]string{"open_tab": "tabs/open", "close_tab": "tabs/close", "activate_tab": "tabs/activate"}[name]
		result, err := callBackend(cmd, copyArgs(args), deps)
		if err != nil {
			return nil, err
		}
		tab, err := requireTab(result)
		if err != nil {
			return nil, err
		}
		auditArgs := copyArgs(args)
		if name == "open_tab" {
			auditArgs = map[string]any{"url": stringArg(args, "url")}
		}
		writeAudit(deps, name, auditArgs, result)
		return map[string]any{"tab": tab}, nil

	case "navigate_tab", "reload_tab", "go_back", "go_forward", "page_click", "page_fill", "page_scroll", "page_key":
		cmd := map[string]string{
			"navigate_tab": "tabs/navigate", "reload_tab": "tabs/reload", "go_back": "tabs/back", "go_forward": "tabs/forward",
			"page_click": "page/click", "page_fill": "page/fill", "page_scroll": "page/scroll", "page_key": "page/key",
		}[name]
		backendArgs := copyArgs(args)
		if name == "page_fill" {
			backendArgs["sudoFill"] = deps.Config.SudoFill
			backendArgs["sudoFillUrls"] = deps.Config.SudoFillURLs
		}
		result, err := callBackend(cmd, backendArgs, deps)
		if err != nil {
			return nil, err
		}
		out, err := requireOperation(result, toolIntArg(args, "tabId"))
		if err != nil {
			return nil, err
		}
		switch name {
		case "page_click":
			element, _ := result["element"].(string)
			out["element"] = element
		case "page_fill":
			fields, ok := result["fields"].([]any)
			if !ok {
				return nil, fmt.Errorf("rinka: fail-closed（fill結果の応答形が不正です）")
			}
			for _, field := range fields {
				if !model.IsFillFieldResult(field) {
					return nil, fmt.Errorf("rinka: fail-closed（fill結果が不正です）")
				}
			}
			out["fields"] = fields
		case "page_scroll":
			scrollY, valid := model.Number(result["scrollY"])
			if !valid {
				scrollY = 0
			}
			out["scrollY"] = scrollY
		case "page_key":
			times, valid := model.Int64(result["times"])
			if result["key"] != args["key"] || !valid || times != toolIntArg(args, "times") {
				return nil, fmt.Errorf("rinka: fail-closed（page_keyの応答が要求と一致しません）")
			}
			out["key"] = args["key"]
			out["times"] = times
		}
		auditArgs := copyArgs(args)
		if name == "page_fill" {
			lengths := []any{}
			fields, _ := args["fields"].([]any)
			for _, rawField := range fields {
				field, _ := model.IsRecord(rawField)
				value, _ := field["value"].(string)
				lengths = append(lengths, len(value))
			}
			auditArgs = map[string]any{"tabId": toolIntArg(args, "tabId"), "fieldCount": len(fields), "valueLengths": lengths}
		}
		writeAudit(deps, name, auditArgs, result)
		return out, nil
	default:
		return nil, fmt.Errorf("未知のツールです: %s", name)
	}
}
