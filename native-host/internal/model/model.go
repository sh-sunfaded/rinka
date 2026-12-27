// Package model contains wire types and fail-closed shape guards.
package model

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"unicode/utf16"
)

type PageRequest struct {
	Offset   int64
	Limit    int64
	Explicit bool
}

type AddonPage struct {
	Offset     int64  `json:"offset"`
	Total      int64  `json:"total"`
	Truncated  bool   `json:"truncated"`
	NextOffset *int64 `json:"nextOffset"`
}

type TabInfo struct {
	TabID  int64  `json:"tabId"`
	URL    string `json:"url"`
	Title  string `json:"title"`
	Active bool   `json:"active"`
}

type OperationNavigation struct {
	Tab        TabInfo  `json:"tab"`
	TabAfter   *TabInfo `json:"tabAfter"`
	Navigation string   `json:"navigation"`
}

type MacroStep struct {
	Call      string         `json:"call"`
	Tab       string         `json:"tab,omitempty"`
	Args      map[string]any `json:"args"`
	Expect    map[string]any `json:"expect,omitempty"`
	TabSet    bool           `json:"-"`
	ExpectSet bool           `json:"-"`
}

func IsRecord(value any) (map[string]any, bool) {
	record, ok := value.(map[string]any)
	return record, ok && record != nil
}

func Int64(value any) (int64, bool) {
	switch number := value.(type) {
	case int:
		return int64(number), true
	case int8:
		return int64(number), true
	case int16:
		return int64(number), true
	case int32:
		return int64(number), true
	case int64:
		return number, true
	case uint:
		if uint64(number) > math.MaxInt64 {
			return 0, false
		}
		return int64(number), true
	case uint8:
		return int64(number), true
	case uint16:
		return int64(number), true
	case uint32:
		return int64(number), true
	case uint64:
		if number > math.MaxInt64 {
			return 0, false
		}
		return int64(number), true
	case float64:
		if math.IsNaN(number) || math.IsInf(number, 0) || math.Trunc(number) != number || math.Abs(number) > 9007199254740991 {
			return 0, false
		}
		return int64(number), true
	case float32:
		return Int64(float64(number))
	default:
		return 0, false
	}
}

func Number(value any) (float64, bool) {
	switch number := value.(type) {
	case float64:
		if math.IsNaN(number) || math.IsInf(number, 0) {
			return 0, false
		}
		return number, true
	case float32:
		return Number(float64(number))
	case int:
		return float64(number), true
	case int64:
		return float64(number), true
	case int32:
		return float64(number), true
	case uint64:
		return float64(number), true
	default:
		integer, ok := Int64(value)
		return float64(integer), ok
	}
}

func TabInfoFrom(value any) (TabInfo, bool) {
	record, ok := IsRecord(value)
	if !ok {
		return TabInfo{}, false
	}
	id, idOK := Int64(record["tabId"])
	url, urlOK := record["url"].(string)
	title, titleOK := record["title"].(string)
	active, activeOK := record["active"].(bool)
	if !idOK || !urlOK || !titleOK || !activeOK {
		return TabInfo{}, false
	}
	return TabInfo{TabID: id, URL: url, Title: title, Active: active}, true
}

func IsTabInfo(value any) bool {
	_, ok := TabInfoFrom(value)
	return ok
}

func RequireAddonPage(value any, request PageRequest, text string) (AddonPage, error) {
	fail := func() (AddonPage, error) {
		return AddonPage{}, errors.New("rinka: fail-closed（page metadataが要求と一致しません）")
	}
	record, ok := IsRecord(value)
	if !ok {
		return fail()
	}
	offset, offsetOK := Int64(record["offset"])
	total, totalOK := Int64(record["total"])
	truncated, truncatedOK := record["truncated"].(bool)
	nextValue, hasNext := record["nextOffset"]
	if !offsetOK || !totalOK || offset < 0 || total < 0 || !truncatedOK || !hasNext {
		return fail()
	}
	var next *int64
	if nextValue != nil {
		parsed, valid := Int64(nextValue)
		if !valid || parsed < 0 {
			return fail()
		}
		next = &parsed
	}
	if offset != request.Offset {
		return fail()
	}
	start := minInt64(request.Offset, total)
	remaining := int64(0)
	if request.Offset < total {
		remaining = total - request.Offset
	}
	expectedLength := minInt64(request.Limit, remaining)
	expectedTruncated := start+expectedLength < total
	var expectedNext *int64
	if expectedTruncated {
		value := start + expectedLength
		expectedNext = &value
	}
	if int64(len([]rune(text))) != expectedLength || truncated != expectedTruncated || !equalOptionalInt(next, expectedNext) {
		return fail()
	}
	return AddonPage{Offset: offset, Total: total, Truncated: truncated, NextOffset: next}, nil
}

func equalOptionalInt(left, right *int64) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func minInt64(left, right int64) int64 {
	if left < right {
		return left
	}
	return right
}

func Operation(value any, tabID int64) (OperationNavigation, bool) {
	record, ok := IsRecord(value)
	if !ok {
		return OperationNavigation{}, false
	}
	tab, ok := TabInfoFrom(record["tab"])
	if !ok || tab.TabID != tabID {
		return OperationNavigation{}, false
	}
	navigation, ok := record["navigation"].(string)
	if !ok || (navigation != "pending" && navigation != "committed" && navigation != "unknown") {
		return OperationNavigation{}, false
	}
	var after *TabInfo
	if record["tabAfter"] != nil {
		parsed, valid := TabInfoFrom(record["tabAfter"])
		if !valid || parsed.TabID != tabID {
			return OperationNavigation{}, false
		}
		after = &parsed
	} else if navigation != "unknown" {
		return OperationNavigation{}, false
	}
	if _, exists := record["tabAfter"]; !exists {
		return OperationNavigation{}, false
	}
	return OperationNavigation{Tab: tab, TabAfter: after, Navigation: navigation}, true
}

func ParseMacroStep(value any) (MacroStep, bool) {
	record, ok := IsRecord(value)
	if !ok {
		return MacroStep{}, false
	}
	call, ok := record["call"].(string)
	if !ok || call == "" {
		return MacroStep{}, false
	}
	args, ok := IsRecord(record["args"])
	if !ok {
		return MacroStep{}, false
	}
	step := MacroStep{Call: call, Args: args}
	if rawTab, exists := record["tab"]; exists {
		tab, valid := rawTab.(string)
		if !valid {
			return MacroStep{}, false
		}
		step.Tab = tab
		step.TabSet = true
	}
	if rawExpect, exists := record["expect"]; exists {
		expect, valid := IsRecord(rawExpect)
		if !valid {
			return MacroStep{}, false
		}
		step.Expect = expect
		step.ExpectSet = true
	}
	return step, true
}

func (s *MacroStep) UnmarshalJSON(data []byte) error {
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	step, ok := ParseMacroStep(value)
	if !ok {
		return errors.New("rinka: invalid macro step")
	}
	*s = step
	return nil
}

func Marshal(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	data := buffer.Bytes()
	if len(data) > 0 && data[len(data)-1] == '\n' {
		data = data[:len(data)-1]
	}
	return data, nil
}

func StringLength(value string) int {
	return len(utf16.Encode([]rune(value)))
}

func IsFillFieldResult(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	_, selectorOK := record["selector"].(string)
	_, lengthOK := Number(record["valueLength"])
	return selectorOK && lengthOK
}

func IsHistoryRow(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	_, urlOK := record["url"].(string)
	_, titleOK := record["title"].(string)
	_, countOK := Number(record["visitCount"])
	last, hasLast := record["lastVisit"]
	_, lastString := last.(string)
	return urlOK && titleOK && countOK && hasLast && (last == nil || lastString)
}

func IsSelectOption(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	_, valueOK := record["value"].(string)
	_, textOK := record["text"].(string)
	_, selectedOK := record["selected"].(bool)
	return valueOK && textOK && selectedOK
}

func IsSelectInfo(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	for _, key := range []string{"index", "optionCount"} {
		if _, valid := Number(record[key]); !valid {
			return false
		}
	}
	for _, key := range []string{"id", "name"} {
		if _, valid := record[key].(string); !valid {
			return false
		}
	}
	if _, valid := record["multiple"].(bool); !valid {
		return false
	}
	options, ok := record["options"].([]any)
	if !ok {
		return false
	}
	for _, option := range options {
		if !IsSelectOption(option) {
			return false
		}
	}
	return true
}

func isPoint(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	_, xOK := Number(record["x"])
	_, yOK := Number(record["y"])
	return xOK && yOK
}

func isRect(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	for _, key := range []string{"x", "y", "w", "h"} {
		if _, valid := Number(record[key]); !valid {
			return false
		}
	}
	return true
}

func IsProbeElement(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	if _, valid := Number(record["index"]); !valid {
		return false
	}
	for _, key := range []string{"tag", "id", "text"} {
		if _, valid := record[key].(string); !valid {
			return false
		}
	}
	classes, ok := record["classes"].([]any)
	if !ok {
		return false
	}
	for _, class := range classes {
		if _, valid := class.(string); !valid {
			return false
		}
	}
	for _, key := range []string{"href", "src", "value"} {
		item, exists := record[key]
		_, stringOK := item.(string)
		if !exists || item != nil && !stringOK {
			return false
		}
	}
	_, visibleOK := record["visible"].(bool)
	return visibleOK && isRect(record["rect"]) && isPoint(record["center"])
}

func IsTableInfo(value any) bool {
	record, ok := IsRecord(value)
	if !ok {
		return false
	}
	if _, valid := Number(record["index"]); !valid {
		return false
	}
	if _, valid := record["id"].(string); !valid {
		return false
	}
	if _, valid := Number(record["rowCount"]); !valid {
		return false
	}
	headers, ok := record["headers"].([]any)
	if !ok {
		return false
	}
	for _, header := range headers {
		if _, valid := header.(string); !valid {
			return false
		}
	}
	rows, ok := record["rows"].([]any)
	if !ok {
		return false
	}
	for _, rawRow := range rows {
		row, valid := rawRow.([]any)
		if !valid {
			return false
		}
		for _, cell := range row {
			if _, valid := cell.(string); !valid {
				return false
			}
		}
	}
	return true
}
