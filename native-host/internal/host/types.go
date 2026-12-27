package host

import (
	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// Object is the ordered JS object used for every JSON shape the host sees.
type Object = jsonv.Object

var obj = jsonv.O

// PageKeys is the fixed page_key vocabulary.
var PageKeys = []string{"Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
	"Home", "End", "PageUp", "PageDown", "Backspace", "Delete"}

func isPageKey(v any) bool {
	s, ok := v.(string)
	return ok && contains(PageKeys, s)
}

// PageRequest is the normalized C11 page request; Explicit never reaches the addon.
type PageRequest struct {
	Offset, Limit float64
	Explicit      bool
}

func (p *PageRequest) object() any {
	if p == nil {
		return jsonv.Undefined{}
	}
	return obj("offset", p.Offset, "limit", p.Limit, "explicit", p.Explicit)
}

func isNum(v any) bool  { _, ok := v.(float64); return ok }
func isStr(v any) bool  { _, ok := v.(string); return ok }
func isBool(v any) bool { _, ok := v.(bool); return ok }

func num(v any) float64    { f, _ := v.(float64); return f }
func str(v any) string     { s, _ := v.(string); return s }
func record(v any) *Object { o, _ := jsonv.IsRecord(v); return o }

func isNonNegSafeInt(v any) bool { return jsonv.IsSafeInteger(v) && num(v) >= 0 }

func isAddonPage(v any) bool {
	o, ok := jsonv.IsRecord(v)
	if !ok {
		return false
	}
	next := o.Get("nextOffset")
	return isNonNegSafeInt(o.Get("offset")) && isNonNegSafeInt(o.Get("total")) && isBool(o.Get("truncated")) &&
		(next == nil || isNonNegSafeInt(next))
}

func requireAddonPage(value any, req *PageRequest, text string) (*Object, error) {
	bad := fail("rinka: fail-closed（page metadataが要求と一致しません）")
	if !isAddonPage(value) {
		return nil, bad
	}
	p := value.(*Object)
	if num(p.Get("offset")) != req.Offset {
		return nil, bad
	}
	total := num(p.Get("total"))
	start := min(req.Offset, total)
	remaining := 0.0
	if req.Offset < total {
		remaining = total - req.Offset
	}
	expectedLength := min(req.Limit, remaining)
	expectedTruncated := start+expectedLength < total
	var expectedNext any
	if expectedTruncated {
		expectedNext = start + expectedLength
	}
	if float64(jsonv.CodePointLen(text)) != expectedLength || p.Get("truncated") != expectedTruncated || !jsonv.StrictEqual(p.Get("nextOffset"), expectedNext) {
		return nil, bad
	}
	return p, nil
}

func isTabInfo(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("tabId")) && isStr(o.Get("url")) && isStr(o.Get("title")) && isBool(o.Get("active"))
}

func isNavigationState(v any) bool {
	s, ok := v.(string)
	return ok && (s == "pending" || s == "committed" || s == "unknown")
}

func isOperationNavigation(v any) bool {
	o, ok := jsonv.IsRecord(v)
	if !ok || !isTabInfo(o.Get("tab")) || !isNavigationState(o.Get("navigation")) {
		return false
	}
	after := o.Get("tabAfter")
	if after != nil && !isTabInfo(after) {
		return false
	}
	return after != nil || o.Get("navigation") == "unknown"
}

func isHistoryRow(v any) bool {
	o, ok := jsonv.IsRecord(v)
	lv := o.Get("lastVisit")
	return ok && isStr(o.Get("url")) && isStr(o.Get("title")) && isNum(o.Get("visitCount")) && (isStr(lv) || lv == nil)
}

func isFillFieldResult(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isStr(o.Get("selector")) && isNum(o.Get("valueLength"))
}

func isSelectOption(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isStr(o.Get("value")) && isStr(o.Get("text")) && isBool(o.Get("selected"))
}

func every(v any, f func(any) bool) bool {
	arr, ok := v.([]any)
	if !ok {
		return false
	}
	for _, x := range arr {
		if !f(x) {
			return false
		}
	}
	return true
}

func isSelectInfo(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("index")) && isStr(o.Get("id")) && isStr(o.Get("name")) && isBool(o.Get("multiple")) &&
		isNum(o.Get("optionCount")) && every(o.Get("options"), isSelectOption)
}

func isProbePoint(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("x")) && isNum(o.Get("y"))
}

func isProbeRect(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("x")) && isNum(o.Get("y")) && isNum(o.Get("w")) && isNum(o.Get("h"))
}

func strOrNull(v any) bool { return v == nil || isStr(v) }

func isProbeElement(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("index")) && isStr(o.Get("tag")) && isStr(o.Get("id")) && every(o.Get("classes"), isStr) &&
		isStr(o.Get("text")) && strOrNull(o.Get("href")) && strOrNull(o.Get("src")) && strOrNull(o.Get("value")) &&
		isProbeRect(o.Get("rect")) && isProbePoint(o.Get("center")) && isBool(o.Get("visible"))
}

func isTableInfo(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return ok && isNum(o.Get("index")) && isStr(o.Get("id")) && every(o.Get("headers"), isStr) &&
		every(o.Get("rows"), func(r any) bool { return every(r, isStr) }) && isNum(o.Get("rowCount"))
}

func isMacroStep(v any) bool {
	o, ok := jsonv.IsRecord(v)
	if !ok {
		return false
	}
	call, isS := o.Get("call").(string)
	tab := o.Get("tab")
	_, argsOK := jsonv.IsRecord(o.Get("args"))
	exp := o.Get("expect")
	_, expOK := jsonv.IsRecord(exp)
	return isS && call != "" && (jsonv.IsUndefined(tab) || isStr(tab)) && argsOK && (jsonv.IsUndefined(exp) || expOK)
}
