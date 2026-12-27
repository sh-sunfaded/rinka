package tools
package tools

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/config"
	"github.com/sh-sunfaded/rinka/native-host/internal/macros"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

var (
	cookieNamePattern = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]{1,200}$`)
	headerNamePattern = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]{1,100}$`)
)

var pageKeys = map[string]bool{
	"Enter": true, "Tab": true, "Escape": true, "ArrowUp": true, "ArrowDown": true,
	"ArrowLeft": true, "ArrowRight": true, "Home": true, "End": true,
	"PageUp": true, "PageDown": true, "Backspace": true, "Delete": true,
}

func requireExactArgs(tool string, args map[string]any, allowed, required []string) error {
	allowedSet := map[string]bool{}
	for _, key := range allowed {
		allowedSet[key] = true
	}
	for key := range args {
		if !allowedSet[key] {
			return fmt.Errorf("%s: 未知の引数は受付けません: %s", tool, key)
		}
	}
	for _, key := range required {
		if _, exists := args[key]; !exists {
			return fmt.Errorf("%s: %s は必須です", tool, key)
		}
	}
	return nil
}

func requireTabID(args map[string]any) (int64, error) {
	id, ok := model.Int64(args["tabId"])
	if !ok {
		return 0, fmt.Errorf("tabId は整数で指定してください")
	}
	return id, nil
}

func requireHTTPURL(value any) (string, error) {
	raw, ok := value.(string)
	if !ok || raw == "" {
		return "", fmt.Errorf("url は空でない文字列で指定してください")
	}
	lower := strings.ToLower(raw)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "", fmt.Errorf("url は http:// または https:// で始めてください")
	}
	if model.StringLength(raw) > 2048 {
		return "", fmt.Errorf("url が長すぎます（2048字上限）")
	}
	return raw, nil
}

func requirePageFetchURL(value any) (string, error) {
	raw, err := requireHTTPURL(value)
	if err != nil {
		return "", err
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil {
		return "", fmt.Errorf("fetch_page: url はuserinfoを含まない絶対http(s) URLで指定してください")
	}
	return raw, nil
}

func requirePageRequest(args map[string]any, cfg config.Config) (model.PageRequest, error) {
	offset := int64(0)
	_, hasOffset := args["offset"]
	if hasOffset {
		parsed, ok := model.Int64(args["offset"])
		if !ok || parsed < 0 {
			return model.PageRequest{}, fmt.Errorf("offset は0以上の安全な整数で指定してください")
		}
		offset = parsed
	}
	limit := cfg.SliceChars
	_, hasLimit := args["limit"]
	if hasLimit {
		parsed, ok := model.Int64(args["limit"])
		if !ok || parsed < 1 || parsed > cfg.SliceChars {
			return model.PageRequest{}, fmt.Errorf("limit は1〜%dの整数で指定してください", cfg.SliceChars)
		}
		limit = parsed
	}
	return model.PageRequest{Offset: offset, Limit: limit, Explicit: hasOffset || hasLimit}, nil
}

func withPage(args map[string]any, page model.PageRequest) {
	args["offset"] = page.Offset
	args["limit"] = page.Limit
}

func requireSelector(value any) (string, error) {
	selector, ok := value.(string)
	if !ok || model.StringLength(selector) < 1 || model.StringLength(selector) > 500 {
		return "", fmt.Errorf("selector は1〜500字の文字列で指定してください")
	}
	return selector, nil
}

func requireHeaders(value any) ([]any, error) {
	if value == nil {
		return []any{}, nil
	}
	items, ok := value.([]any)
	if !ok || len(items) > 10 {
		return nil, fmt.Errorf("headers は0〜10件の配列で指定してください")
	}
	out := make([]any, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		record, ok := model.IsRecord(item)
		if !ok {
			return nil, fmt.Errorf("headers の各要素は {name, value} です")
		}
		name, nameOK := record["name"].(string)
		headerValue, valueOK := record["value"].(string)
		if !nameOK || !valueOK || !headerNamePattern.MatchString(name) {
			return nil, fmt.Errorf("header の name/value が不正です")
		}
		lower := strings.ToLower(name)
		if seen[lower] {
			return nil, fmt.Errorf("header の name が重複しています: %s", name)
		}
		seen[lower] = true
		if model.StringLength(headerValue) < 1 || model.StringLength(headerValue) > 2000 {
			return nil, fmt.Errorf("header の value は1〜2000字で指定してください")
		}
		out = append(out, map[string]any{"name": name, "value": headerValue})
	}
	return out, nil
}

func requireFields(value any, maxBytes int64) ([]any, error) {
	items, ok := value.([]any)
	if !ok || len(items) < 1 || len(items) > 20 {
		return nil, fmt.Errorf("fields は1〜20件の配列で指定してください")
	}
	out := make([]any, 0, len(items))
	for _, item := range items {
		record, ok := model.IsRecord(item)
		if !ok {
			return nil, fmt.Errorf("fields の各要素は {selector, value} です")
		}
		selector, err := requireSelector(record["selector"])
		if err != nil {
			return nil, err
		}
		fieldValue, ok := record["value"].(string)
		if !ok {
			return nil, fmt.Errorf("value は文字列で指定してください")
		}
		if int64(len(fieldValue)) > maxBytes {
			return nil, fmt.Errorf("value が上限を超えています（1欄%dバイトまで）", maxBytes)
		}
		out = append(out, map[string]any{"selector": selector, "value": fieldValue})
	}
	return out, nil
}

func boolValue(args map[string]any, key string, fallback bool) (bool, error) {
	value, exists := args[key]
	if !exists {
		return fallback, nil
	}
	parsed, ok := value.(bool)
	if !ok {
		return false, fmt.Errorf("%s は true/false で指定してください", key)
	}
	return parsed, nil
}

func ValidateToolArgs(name string, rawArgs any, cfg config.Config) (ValidatedTool, error) {
	args, ok := model.IsRecord(rawArgs)
	if !ok {
		args = map[string]any{}
	}
	normalized := map[string]any{}
	page := model.PageRequest{}
	result := func() ValidatedTool { return ValidatedTool{Name: name, Args: normalized, Page: page} }

	switch name {
	case "list_tabs":
		return result(), nil
	case "read_tab":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		page, err = requirePageRequest(args, cfg)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		withPage(normalized, page)
		return result(), nil
	case "screenshot", "close_tab", "activate_tab", "go_back", "go_forward":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		return result(), nil
	case "search_history":
		query, ok := args["query"].(string)
		if !ok || query == "" {
			return ValidatedTool{}, fmt.Errorf("query は空でない文字列で指定してください")
		}
		limit := cfg.HistoryMaxRows
		if _, exists := args["limit"]; exists {
			parsed, valid := model.Int64(args["limit"])
			if !valid || parsed < 1 {
				return ValidatedTool{}, fmt.Errorf("limit は正の整数で指定してください")
			}
			limit = parsed
		}
		normalized["query"] = query
		normalized["limit"] = limit
		return result(), nil
	case "select_options", "page_probe", "table_read":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		selector, err := requireSelector(args["selector"])
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		normalized["selector"] = selector
		if name != "select_options" {
			fallback, maximum := int64(20), int64(50)
			if name == "table_read" {
				fallback, maximum = 4, 8
			}
			limit := fallback
			if _, exists := args["limit"]; exists {
				parsed, valid := model.Int64(args["limit"])
				if !valid || parsed < 1 || parsed > maximum {
					return ValidatedTool{}, fmt.Errorf("limit は1〜%dの整数で指定してください", maximum)
				}
				limit = parsed
			}
			normalized["limit"] = limit
		}
		return result(), nil
	case "wait_tab":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		for _, key := range []string{"urlContains", "textContains"} {
			value := args[key]
			if value == nil {
				normalized[key] = nil
				continue
			}
			text, valid := value.(string)
			if !valid || model.StringLength(text) < 1 || model.StringLength(text) > 2000 {
				return ValidatedTool{}, fmt.Errorf("%s は1〜2000字の文字列で指定してください", key)
			}
			normalized[key] = text
		}
		if normalized["urlContains"] == nil && normalized["textContains"] == nil {
			return ValidatedTool{}, fmt.Errorf("urlContains か textContains のどちらかは必須です")
		}
		timeout := int64(5)
		if _, exists := args["timeoutSec"]; exists {
			parsed, valid := model.Int64(args["timeoutSec"])
			if !valid || parsed < 1 || parsed > 10 {
				return ValidatedTool{}, fmt.Errorf("timeoutSec は1〜10の整数で指定してください")
			}
			timeout = parsed
		}
		normalized["timeoutSec"] = timeout
		return result(), nil
	case "fetch_url":
		rawURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return ValidatedTool{}, err
		}
		method := "GET"
		if _, exists := args["method"]; exists {
			method, ok = args["method"].(string)
			if !ok || (method != "GET" && method != "HEAD") {
				return ValidatedTool{}, fmt.Errorf("method は GET または HEAD で指定してください")
			}
		}
		headers, err := requireHeaders(args["headers"])
		if err != nil {
			return ValidatedTool{}, err
		}
		page, err = requirePageRequest(args, cfg)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["url"] = rawURL
		normalized["method"] = method
		normalized["headers"] = headers
		withPage(normalized, page)
		return result(), nil
	case "fetch_page":
		if err := requireExactArgs(name, args, []string{"tabId", "url", "method", "offset", "limit"}, nil); err != nil {
			return ValidatedTool{}, err
		}
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		rawURL, err := requirePageFetchURL(args["url"])
		if err != nil {
			return ValidatedTool{}, err
		}
		method := "GET"
		if _, exists := args["method"]; exists {
			method, ok = args["method"].(string)
			if !ok || (method != "GET" && method != "HEAD") {
				return ValidatedTool{}, fmt.Errorf("fetch_page: method は GET または HEAD で指定してください")
			}
		}
		page, err = requirePageRequest(args, cfg)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		normalized["url"] = rawURL
		normalized["method"] = method
		withPage(normalized, page)
		return result(), nil
	case "read_storage":
		if err := requireExactArgs(name, args, []string{"tabId", "key", "area", "database", "store", "offset", "limit"}, nil); err != nil {
			return ValidatedTool{}, err
		}
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		key, ok := args["key"].(string)
		if !ok || model.StringLength(key) < 1 || model.StringLength(key) > 200 {
			return ValidatedTool{}, fmt.Errorf("key は1〜200字の文字列で指定してください")
		}
		area := "local"
		if _, exists := args["area"]; exists {
			area, ok = args["area"].(string)
			if !ok || (area != "local" && area != "session" && area != "cookie" && area != "indexeddb") {
				return ValidatedTool{}, fmt.Errorf("read_storage: area が不正です")
			}
		}
		if area == "cookie" && !cookieNamePattern.MatchString(key) {
			return ValidatedTool{}, fmt.Errorf("read_storage: cookie の key はASCII tokenで指定してください")
		}
		page, err = requirePageRequest(args, cfg)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		normalized["key"] = key
		normalized["area"] = area
		_, hasDatabase := args["database"]
		_, hasStore := args["store"]
		if area == "indexeddb" {
			database, databaseOK := args["database"].(string)
			store, storeOK := args["store"].(string)
			if !hasDatabase || !hasStore || !databaseOK || !storeOK || model.StringLength(database) < 1 || model.StringLength(database) > 200 || model.StringLength(store) < 1 || model.StringLength(store) > 200 {
				return ValidatedTool{}, fmt.Errorf("read_storage: indexeddb の database と store は1〜200字で必須です")
			}
			normalized["database"] = database
			normalized["store"] = store
		} else if hasDatabase || hasStore {
			return ValidatedTool{}, fmt.Errorf("read_storage: database と store は indexeddb だけに指定できます")
		}
		withPage(normalized, page)
		return result(), nil
	case "macro_list":
		if err := requireExactArgs(name, args, nil, nil); err != nil {
			return ValidatedTool{}, err
		}
		return result(), nil
	case "macro_show", "macro_delete":
		if err := requireExactArgs(name, args, []string{"name"}, []string{"name"}); err != nil {
			return ValidatedTool{}, err
		}
		macroName, err := macros.ValidateName(args["name"])
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["name"] = macroName
		return result(), nil
	case "macro_add":
		if err := requireExactArgs(name, args, []string{"name", "steps"}, []string{"name", "steps"}); err != nil {
			return ValidatedTool{}, err
		}
		macroName, err := macros.ValidateName(args["name"])
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["name"] = macroName
		normalized["steps"] = args["steps"]
		return result(), nil
	case "open_tab":
		rawURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return ValidatedTool{}, err
		}
		active, err := boolValue(args, "active", true)
		if err != nil {
			return ValidatedTool{}, fmt.Errorf("active は true/false で指定してください")
		}
		normalized["url"] = rawURL
		normalized["active"] = active
		return result(), nil
	case "navigate_tab":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		rawURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		normalized["url"] = rawURL
		return result(), nil
	case "reload_tab":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		bypass, err := boolValue(args, "bypassCache", false)
		if err != nil {
			return ValidatedTool{}, fmt.Errorf("bypassCache は true/false で指定してください")
		}
		normalized["tabId"] = id
		normalized["bypassCache"] = bypass
		return result(), nil
	case "page_click":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		selector, selectorOK := args["selector"].(string)
		hasSelector := selectorOK && selector != ""
		_, xIsNumber := model.Number(args["x"])
		_, yIsNumber := model.Number(args["y"])
		hasXY := xIsNumber && yIsNumber
		if hasSelector == hasXY {
			return ValidatedTool{}, fmt.Errorf("selector または (x, y) のどちらか一方を指定してください")
		}
		if hasSelector {
			if model.StringLength(selector) > 500 {
				return ValidatedTool{}, fmt.Errorf("selector は500字までです")
			}
			normalized["selector"] = selector
			return result(), nil
		}
		x, xOK := model.Int64(args["x"])
		y, yOK := model.Int64(args["y"])
		if !xOK || !yOK || x < 0 || y < 0 || x > 20000 || y > 20000 {
			return ValidatedTool{}, fmt.Errorf("x/y は0〜20000の整数で指定してください")
		}
		normalized["x"] = x
		normalized["y"] = y
		return result(), nil
	case "page_fill":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		fields, err := requireFields(args["fields"], cfg.FillMaxBytes)
		if err != nil {
			return ValidatedTool{}, err
		}
		normalized["tabId"] = id
		normalized["fields"] = fields
		return result(), nil
	case "page_scroll":
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		direction, ok := args["direction"].(string)
		if !ok || (direction != "up" && direction != "down") {
			return ValidatedTool{}, fmt.Errorf("direction は up または down で指定してください")
		}
		amount := int64(600)
		if _, exists := args["amount"]; exists {
			parsed, valid := model.Int64(args["amount"])
			if !valid || parsed < 1 || parsed > 10000 {
				return ValidatedTool{}, fmt.Errorf("amount は1〜10000の整数で指定してください")
			}
			amount = parsed
		}
		normalized["tabId"] = id
		normalized["direction"] = direction
		normalized["amount"] = amount
		return result(), nil
	case "page_key":
		if err := requireExactArgs(name, args, []string{"tabId", "key", "times"}, nil); err != nil {
			return ValidatedTool{}, err
		}
		id, err := requireTabID(args)
		if err != nil {
			return ValidatedTool{}, err
		}
		key, ok := args["key"].(string)
		if !ok || !pageKeys[key] {
			return ValidatedTool{}, fmt.Errorf("page_key: key は固定13語彙で指定してください")
		}
		times := int64(1)
		if _, exists := args["times"]; exists {
			parsed, valid := model.Int64(args["times"])
			if !valid || parsed < 1 || parsed > 20 {
				return ValidatedTool{}, fmt.Errorf("page_key: times は1〜20の整数で指定してください")
			}
			times = parsed
		}
		normalized["tabId"] = id
		normalized["key"] = key
		normalized["times"] = times
		return result(), nil
	default:
		return ValidatedTool{}, fmt.Errorf("未知のツールです: %s", name)
	}
}
