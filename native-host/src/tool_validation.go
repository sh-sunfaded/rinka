package main

import "fmt"

func requirePageRequest(args map[string]any, config Config) (PageRequest, error) {
	offset := 0
	offsetArg, hasOffset := args["offset"]
	if hasOffset {
		parsed, ok := asInt(offsetArg)
		if !ok || parsed < 0 {
			return PageRequest{}, fmt.Errorf("offset は0以上の安全な整数で指定してください")
		}
		offset = parsed
	}
	limit := config.SliceChars
	limitArg, hasLimit := args["limit"]
	if hasLimit {
		parsed, ok := asInt(limitArg)
		if !ok || parsed < 1 || parsed > config.SliceChars {
			return PageRequest{}, fmt.Errorf("limit は1〜%dの整数で指定してください", config.SliceChars)
		}
		limit = parsed
	}
	return PageRequest{Offset: offset, Limit: limit, Explicit: hasOffset || hasLimit}, nil
}

func requireSelector(args map[string]any) (string, error) {
	selector, ok := asString(args["selector"])
	if !ok || utf16Length(selector) < 1 || utf16Length(selector) > 500 {
		return "", fmt.Errorf("selector は1〜500字の文字列で指定してください")
	}
	return selector, nil
}

func optionalInt(args map[string]any, key string, fallback, minimum, maximum int, message string) (int, error) {
	raw, exists := args[key]
	if !exists {
		return fallback, nil
	}
	value, ok := asInt(raw)
	if !ok || value < minimum || value > maximum {
		return 0, fmt.Errorf("%s", message)
	}
	return value, nil
}

func validateToolArgs(name string, rawArgs any, config Config) (map[string]any, error) {
	args, ok := asRecord(rawArgs)
	if !ok {
		args = map[string]any{}
	}
	out := map[string]any{"tool": name}
	switch name {
	case "list_tabs":
		return out, nil
	case "read_tab", "screenshot":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		out["tabId"] = id
		if name == "read_tab" {
			page, err := requirePageRequest(args, config)
			if err != nil {
				return nil, err
			}
			out["page"] = page
		}
		return out, nil
	case "search_history":
		query, ok := asString(args["query"])
		if !ok || query == "" {
			return nil, fmt.Errorf("query は空でない文字列で指定してください")
		}
		limit, err := optionalInt(args, "limit", config.HistoryMaxRows, 1, int(^uint(0)>>1), "limit は正の整数で指定してください")
		if err != nil {
			return nil, err
		}
		out["query"], out["limit"] = query, limit
		return out, nil
	case "select_options":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		selector, err := requireSelector(args)
		if err != nil {
			return nil, err
		}
		out["tabId"], out["selector"] = id, selector
		return out, nil
	case "page_probe", "table_read":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		selector, err := requireSelector(args)
		if err != nil {
			return nil, err
		}
		fallback, maximum, message := 20, 50, "limit は1〜50の整数で指定してください"
		if name == "table_read" {
			fallback, maximum, message = 4, 8, "limit は1〜8の整数で指定してください"
		}
		limit, err := optionalInt(args, "limit", fallback, 1, maximum, message)
		if err != nil {
			return nil, err
		}
		out["tabId"], out["selector"], out["limit"] = id, selector, limit
		return out, nil
	case "wait_tab":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		condition := func(key string) (any, error) {
			raw, exists := args[key]
			if !exists || raw == nil {
				return nil, nil
			}
			text, ok := asString(raw)
			if !ok || utf16Length(text) < 1 || utf16Length(text) > 2000 {
				return nil, fmt.Errorf("%s は1〜2000字の文字列で指定してください", key)
			}
			return text, nil
		}
		urlContains, err := condition("urlContains")
		if err != nil {
			return nil, err
		}
		textContains, err := condition("textContains")
		if err != nil {
			return nil, err
		}
		if urlContains == nil && textContains == nil {
			return nil, fmt.Errorf("urlContains か textContains のどちらかは必須です")
		}
		timeout, err := optionalInt(args, "timeoutSec", 5, 1, 10, "timeoutSec は1〜10の整数で指定してください")
		if err != nil {
			return nil, err
		}
		out["tabId"], out["urlContains"], out["textContains"], out["timeoutSec"] = id, urlContains, textContains, timeout
		return out, nil
	case "fetch_url":
		requestURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return nil, err
		}
		method := "GET"
		if raw, exists := args["method"]; exists {
			method, ok = asString(raw)
		}
		if !ok || (method != "GET" && method != "HEAD") {
			return nil, fmt.Errorf("method は \"GET\" または \"HEAD\" で指定してください")
		}
		headers, err := requireFetchHeaders(args["headers"])
		if err != nil {
			return nil, err
		}
		page, err := requirePageRequest(args, config)
		if err != nil {
			return nil, err
		}
		out["url"], out["method"], out["headers"], out["page"] = requestURL, method, headers, page
		return out, nil
	case "fetch_page":
		if err := requireExactArgs(name, args, []string{"tabId", "url", "method", "offset", "limit"}, nil); err != nil {
			return nil, fmt.Errorf("fetch_page: headers・credential/redirect上書き・関数・未知の引数は受付けません")
		}
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		requestURL, err := requirePageFetchURL(args["url"])
		if err != nil {
			return nil, err
		}
		method := "GET"
		if raw, exists := args["method"]; exists {
			method, ok = asString(raw)
		}
		if !ok || (method != "GET" && method != "HEAD") {
			return nil, fmt.Errorf("fetch_page: method は \"GET\" または \"HEAD\" で指定してください")
		}
		page, err := requirePageRequest(args, config)
		if err != nil {
			return nil, err
		}
		out["tabId"], out["url"], out["method"], out["page"] = id, requestURL, method, page
		return out, nil
	case "read_storage":
		if err := requireExactArgs(name, args, []string{"tabId", "key", "area", "database", "store", "offset", "limit"}, nil); err != nil {
			return nil, err
		}
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		key, ok := asString(args["key"])
		if !ok || utf16Length(key) < 1 || utf16Length(key) > 200 {
			return nil, fmt.Errorf("key は1〜200字の文字列で指定してください")
		}
		area := "local"
		if raw, exists := args["area"]; exists {
			area, ok = asString(raw)
		}
		if !ok || (area != "local" && area != "session" && area != "cookie" && area != "indexeddb") {
			return nil, fmt.Errorf("read_storage: area は local・session・cookie・indexeddb で指定してください")
		}
		if area == "cookie" && !cookieNamePattern.MatchString(key) {
			return nil, fmt.Errorf("read_storage: cookie の key は1〜200字のASCII tokenで指定してください")
		}
		page, err := requirePageRequest(args, config)
		if err != nil {
			return nil, err
		}
		database, hasDatabase := args["database"]
		store, hasStore := args["store"]
		if area == "indexeddb" {
			databaseText, databaseOK := asString(database)
			storeText, storeOK := asString(store)
			if !hasDatabase || !hasStore || !databaseOK || !storeOK || utf16Length(databaseText) < 1 || utf16Length(databaseText) > 200 || utf16Length(storeText) < 1 || utf16Length(storeText) > 200 {
				return nil, fmt.Errorf("read_storage: indexeddb の database と store は1〜200字の文字列で必須です")
			}
			out["database"], out["store"] = databaseText, storeText
		} else if hasDatabase || hasStore {
			return nil, fmt.Errorf("read_storage: database と store は indexeddb だけに指定できます")
		}
		out["tabId"], out["key"], out["area"], out["page"] = id, key, area, page
		return out, nil
	case "macro_list":
		if err := requireExactArgs(name, args, nil, nil); err != nil {
			return nil, err
		}
		return out, nil
	case "macro_show", "macro_delete":
		if err := requireExactArgs(name, args, []string{"name"}, []string{"name"}); err != nil {
			return nil, err
		}
		macroName, err := validateMacroName(args["name"])
		if err != nil {
			return nil, err
		}
		out["name"] = macroName
		return out, nil
	case "macro_add":
		if err := requireExactArgs(name, args, []string{"name", "steps"}, []string{"name", "steps"}); err != nil {
			return nil, err
		}
		macroName, err := validateMacroName(args["name"])
		if err != nil {
			return nil, err
		}
		out["name"], out["steps"] = macroName, args["steps"]
		return out, nil
	case "open_tab":
		requestURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return nil, err
		}
		active := true
		if raw, exists := args["active"]; exists {
			active, ok = asBool(raw)
		}
		if !ok {
			return nil, fmt.Errorf("active は true/false で指定してください")
		}
		out["url"], out["active"] = requestURL, active
		return out, nil
	case "close_tab", "activate_tab":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		out["tabId"] = id
		return out, nil
	case "navigate_tab":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		requestURL, err := requireHTTPURL(args["url"])
		if err != nil {
			return nil, err
		}
		out["tabId"], out["url"] = id, requestURL
		return out, nil
	case "reload_tab":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		bypass := false
		if raw, exists := args["bypassCache"]; exists {
			bypass, ok = asBool(raw)
		}
		if !ok {
			return nil, fmt.Errorf("bypassCache は true/false で指定してください")
		}
		out["tabId"], out["bypassCache"] = id, bypass
		return out, nil
	case "go_back", "go_forward":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		out["tabId"] = id
		return out, nil
	case "page_click":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		selector, selectorOK := asString(args["selector"])
		hasSelector := selectorOK && selector != ""
		x, xOK := asNumber(args["x"])
		y, yOK := asNumber(args["y"])
		hasXY := xOK && yOK
		if hasSelector == hasXY {
			return nil, fmt.Errorf("selector または (x, y) のどちらか一方を指定してください")
		}
		if hasSelector {
			if utf16Length(selector) > 500 {
				return nil, fmt.Errorf("selector は500字までです")
			}
			out["target"] = map[string]any{"selector": selector}
		} else {
			xInt, xIntOK := asInt(args["x"])
			yInt, yIntOK := asInt(args["y"])
			if !xIntOK || !yIntOK || xInt < 0 || yInt < 0 || xInt > 20000 || yInt > 20000 || x != float64(xInt) || y != float64(yInt) {
				return nil, fmt.Errorf("x/y は0〜20000の整数で指定してください")
			}
			out["target"] = map[string]any{"x": xInt, "y": yInt}
		}
		out["tabId"] = id
		return out, nil
	case "page_fill":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		fields, err := requireFields(args["fields"], config.FillMaxBytes)
		if err != nil {
			return nil, err
		}
		out["tabId"], out["fields"] = id, fields
		return out, nil
	case "page_scroll":
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		direction, ok := asString(args["direction"])
		if !ok || (direction != "up" && direction != "down") {
			return nil, fmt.Errorf("direction は \"up\" または \"down\" で指定してください")
		}
		amount, err := optionalInt(args, "amount", 600, 1, 10000, "amount は1〜10000の整数で指定してください")
		if err != nil {
			return nil, err
		}
		out["tabId"], out["direction"], out["amount"] = id, direction, amount
		return out, nil
	case "page_key":
		if err := requireExactArgs(name, args, []string{"tabId", "key", "times"}, nil); err != nil {
			return nil, fmt.Errorf("page_key: modifier・browser reserved shortcut・未知の引数は受付けません")
		}
		id, err := requireTabID(args)
		if err != nil {
			return nil, err
		}
		if !isPageKey(args["key"]) {
			return nil, fmt.Errorf("page_key: key は固定13語彙で指定してください（F5等のbrowser reserved shortcutは不可）")
		}
		times, err := optionalInt(args, "times", 1, 1, 20, "page_key: times は1〜20の整数で指定してください")
		if err != nil {
			return nil, err
		}
		out["tabId"], out["key"], out["times"] = id, args["key"], times
		return out, nil
	default:
		return nil, fmt.Errorf("未知のツールです: %s", name)
	}
}
