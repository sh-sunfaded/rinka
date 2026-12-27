package main

import (
	"fmt"
	"math"
)

// PageRequest is a host-normalized Unicode code-point window.
type PageRequest struct {
	Offset   int
	Limit    int
	Explicit bool
}

func asRecord(value any) (map[string]any, bool) {
	record, ok := value.(map[string]any)
	return record, ok && record != nil
}

func asString(value any) (string, bool) {
	text, ok := value.(string)
	return text, ok
}

func asBool(value any) (bool, bool) {
	boolean, ok := value.(bool)
	return boolean, ok
}

func stringEquals(value any, expected string) bool {
	text, ok := asString(value)
	return ok && text == expected
}

func asInt(value any) (int, bool) {
	switch number := value.(type) {
	case int:
		return number, true
	case int64:
		converted := int(number)
		if int64(converted) == number {
			return converted, true
		}
	case float64:
		if !math.IsNaN(number) && !math.IsInf(number, 0) && number == math.Trunc(number) && number >= -9007199254740991 && number <= 9007199254740991 {
			return int(number), true
		}
	case float32:
		return asInt(float64(number))
	}
	return 0, false
}

func asNumber(value any) (float64, bool) {
	switch number := value.(type) {
	case float64:
		return number, !math.IsNaN(number) && !math.IsInf(number, 0)
	case float32:
		return asNumber(float64(number))
	case int:
		return float64(number), true
	case int64:
		return float64(number), true
	}
	return 0, false
}

func isTabInfo(value any) bool {
	record, ok := asRecord(value)
	if !ok {
		return false
	}
	_, idOK := asNumber(record["tabId"])
	_, urlOK := asString(record["url"])
	_, titleOK := asString(record["title"])
	_, activeOK := asBool(record["active"])
	return idOK && urlOK && titleOK && activeOK
}

func requireTab(value any) (map[string]any, error) {
	record, ok := asRecord(value)
	if !ok || !isTabInfo(record) {
		return nil, fmt.Errorf("rinka: fail-closed（タブ情報が不正です）")
	}
	return record, nil
}

func tabID(value any) (int, bool) {
	record, ok := asRecord(value)
	if !ok {
		return 0, false
	}
	return asInt(record["tabId"])
}

func runeLength(text string) int {
	return len([]rune(text))
}

func requireAddonPage(value any, request PageRequest, text string) (map[string]any, error) {
	fail := func() (map[string]any, error) {
		return nil, fmt.Errorf("rinka: fail-closed（page metadataが要求と一致しません）")
	}
	page, ok := asRecord(value)
	if !ok {
		return fail()
	}
	offset, offsetOK := asInt(page["offset"])
	total, totalOK := asInt(page["total"])
	truncated, truncatedOK := asBool(page["truncated"])
	if !offsetOK || !totalOK || !truncatedOK || offset < 0 || total < 0 || offset != request.Offset {
		return fail()
	}
	nextOffset := -1
	next, exists := page["nextOffset"]
	if !exists {
		return fail()
	}
	if next != nil {
		parsed, ok := asInt(next)
		if !ok || parsed < 0 {
			return fail()
		}
		nextOffset = parsed
	}
	start := request.Offset
	if start > total {
		start = total
	}
	remaining := 0
	if request.Offset < total {
		remaining = total - request.Offset
	}
	expectedLength := request.Limit
	if expectedLength > remaining {
		expectedLength = remaining
	}
	expectedTruncated := start+expectedLength < total
	expectedNext := -1
	if expectedTruncated {
		expectedNext = start + expectedLength
	}
	if runeLength(text) != expectedLength || truncated != expectedTruncated || nextOffset != expectedNext {
		return fail()
	}
	return page, nil
}

func isOperationNavigation(value any) bool {
	record, ok := asRecord(value)
	if !ok || !isTabInfo(record["tab"]) {
		return false
	}
	after, exists := record["tabAfter"]
	if !exists || (after != nil && !isTabInfo(after)) {
		return false
	}
	navigation, ok := asString(record["navigation"])
	if !ok || (navigation != "pending" && navigation != "committed" && navigation != "unknown") {
		return false
	}
	return after != nil || navigation == "unknown"
}

func operationNavigation(value any, id int) (map[string]any, error) {
	record, ok := asRecord(value)
	if !ok || !isOperationNavigation(record) {
		return nil, fmt.Errorf("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
	}
	beforeID, beforeOK := tabID(record["tab"])
	if !beforeOK || beforeID != id {
		return nil, fmt.Errorf("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
	}
	if record["tabAfter"] != nil {
		afterID, afterOK := tabID(record["tabAfter"])
		if !afterOK || afterID != id {
			return nil, fmt.Errorf("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
		}
	}
	return map[string]any{"tab": record["tab"], "tabAfter": record["tabAfter"], "navigation": record["navigation"]}, nil
}

func mergeRecords(base map[string]any, extra map[string]any) map[string]any {
	out := make(map[string]any, len(base)+len(extra))
	for key, value := range base {
		out[key] = value
	}
	for key, value := range extra {
		out[key] = value
	}
	return out
}

func isPageKey(value any) bool {
	key, ok := asString(value)
	if !ok {
		return false
	}
	for _, candidate := range []string{"Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Backspace", "Delete"} {
		if key == candidate {
			return true
		}
	}
	return false
}
