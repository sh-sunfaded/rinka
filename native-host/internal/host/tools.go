package host

import (
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// ToolDeps are the injected dependencies of CallTool.
type ToolDeps struct {
	Config  *Config
	Audit   Audit
	Backend Backend
	// Now is the macro budget clock in milliseconds.
	Now func() float64
}

func writeTag(url any) *AuditTag { return &AuditTag{Write: true, URL: str(url)} }

func tabURL(r *Object) any { return record(r.Get("tab")).Get("url") }

func spread(dst, src *Object) *Object { return dst.Spread(src) }

func execTool(v *validated, d *ToolDeps) (*Object, error) {
	c, b, a := d.Config, d.Backend, d.Audit
	switch v.tool {
	case "list_tabs":
		a.Record("list_tabs", obj(), nil)
		r, err := b.ListTabs()
		if err != nil {
			return nil, err
		}
		return obj("tabs", r.Get("tabs")), nil

	case "read_tab":
		a.Record("read_tab", obj("tabId", v.tabID), nil)
		r, err := b.ReadTab(v.tabID, &v.page)
		if err != nil {
			return nil, err
		}
		prefix := ""
		if r.Get("via") == "fetch" {
			prefix = "[fetch経由: scriptingが拒否されたため拡張fetchで取得]\n"
		}
		paged := pageWindowText(str(r.Get("text")), record(r.Get("page")), v.page)
		budget := max(0, c.ReadMaxBytes-jsonv.ByteLength(prefix))
		text := truncateBytes(paged.windowText, budget)
		content := truncateBytes(prefix+text, c.ReadMaxBytes)
		return spread(obj("tab", r.Get("tab"), "content", WrapUntrusted(content)), pageMetadata(paged, text, v.page)), nil

	case "screenshot":
		a.Record("screenshot", obj("tabId", v.tabID), nil)
		r, err := b.Screenshot(v.tabID)
		if err != nil {
			return nil, err
		}
		s := str(r.Get("base64"))
		if n := jsonv.UTF16Len(s); n > c.ScreenshotMaxBytes {
			return nil, fail("スクリーンショットが上限を超えています（" + itoa(n) + "文字 > 上限 " + itoa(c.ScreenshotMaxBytes) + "）。上限を上げるかページを縮小してください")
		}
		return obj("tab", r.Get("tab"), "pngBase64", s), nil

	case "search_history":
		a.Record("search_history", obj("query", v.query, "limit", v.limit), nil)
		rows, err := b.SearchHistory(v.query, min(v.limit, float64(c.HistoryMaxRows)))
		if err != nil {
			return nil, err
		}
		return obj("rows", rows), nil

	case "select_options":
		return execSelectOptions(v, d)

	case "page_probe":
		a.Record("page_probe", obj("tabId", v.tabID, "selector", v.selector, "limit", v.limit), nil)
		r, err := b.PageProbe(v.tabID, v.selector, v.limit)
		if err != nil {
			return nil, err
		}
		content, err := jsonContent("要素一覧", obj("total", r.Get("total"), "elements", r.Get("elements")), c.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		return obj("tab", r.Get("tab"), "content", content), nil

	case "table_read":
		a.Record("table_read", obj("tabId", v.tabID, "selector", v.selector, "limit", v.limit), nil)
		r, err := b.TableRead(v.tabID, v.selector, v.limit)
		if err != nil {
			return nil, err
		}
		content, err := jsonContent("表一覧", r.Get("tables"), c.ReadMaxBytes)
		if err != nil {
			return nil, err
		}
		return obj("tab", r.Get("tab"), "content", content), nil

	case "wait_tab":
		a.Record("wait_tab", obj("tabId", v.tabID, "urlContains", v.urlContains, "textContains", v.textContains, "timeoutSec", v.timeoutSec), nil)
		r, err := b.WaitTab(v.tabID, v.urlContains, v.textContains, v.timeoutSec)
		if err != nil {
			return nil, err
		}
		return obj("tab", r.Get("tab"), "matched", r.Get("matched"), "elapsedMs", r.Get("elapsedMs")), nil

	case "fetch_url":
		names, lengths := []any{}, []any{}
		for _, h := range v.headers {
			ho := h.(*Object)
			names = append(names, ho.Get("name"))
			lengths = append(lengths, float64(jsonv.ByteLength(str(ho.Get("value")))))
		}
		a.Record("fetch_url", obj("url", v.url, "method", v.method, "headerNames", names, "headerValueLengths", lengths), nil)
		r, err := b.FetchURL(v.url, v.method, v.headers, &v.page)
		if err != nil {
			return nil, err
		}
		paged := pageWindowText(str(r.Get("body")), record(r.Get("page")), v.page)
		body := truncateBytes(paged.windowText, c.ReadMaxBytes)
		return spread(obj("url", v.url, "status", r.Get("status"), "ok", r.Get("ok"), "contentType", r.Get("contentType"), "body", WrapUntrusted(body)), pageMetadata(paged, body, v.page)), nil

	case "fetch_page":
		a.Record("fetch_page", obj("tabId", v.tabID, "url", v.url, "method", v.method), nil)
		r, err := b.FetchPage(v.tabID, v.url, v.method, &v.page)
		if err != nil {
			return nil, err
		}
		paged := pageWindowText(str(r.Get("body")), record(r.Get("page")), v.page)
		body := truncateBytes(paged.windowText, c.ReadMaxBytes)
		return spread(obj("tab", r.Get("tab"), "url", r.Get("url"), "method", r.Get("method"), "responseUrl", r.Get("responseUrl"),
			"status", r.Get("status"), "ok", r.Get("ok"), "contentType", r.Get("contentType"), "body", WrapUntrusted(body)),
			pageMetadata(paged, body, v.page)), nil

	case "read_storage":
		args := obj("tabId", v.tabID, "key", v.key, "area", v.area)
		if v.area == "indexeddb" {
			args.Set("database", v.database).Set("store", v.store)
		}
		a.Record("read_storage", args, nil)
		r, err := b.ReadStorage(v.tabID, v.key, v.area, v.database, v.store, &v.page)
		if err != nil {
			return nil, err
		}
		raw := r.Get("value")
		if raw == nil || jsonv.IsUndefined(raw) {
			raw = ""
		}
		paged := pageWindowText(str(raw), record(r.Get("page")), v.page)
		value := truncateBytes(paged.windowText, c.ReadMaxBytes)
		meta := pageMetadata(paged, value, v.page)
		pagingTruncated := meta.Get("truncated") == true
		out := obj("tab", r.Get("tab"), "key", v.key, "exists", r.Get("exists"), "truncated", r.Get("truncated") == true || pagingTruncated)
		if v.page.Explicit || pagingTruncated {
			next := meta.Get("nextOffset")
			if jsonv.IsUndefined(next) {
				next = nil
			}
			out.Set("nextOffset", next)
		}
		if r.Get("exists") == true {
			out.Set("value", WrapUntrusted(value))
		} else {
			out.Set("value", nil)
		}
		return out, nil

	case "macro_list":
		a.Record("macro_list", obj(), nil)
		list, err := ListMacros(c.MacrosPath)
		if err != nil {
			return nil, err
		}
		return obj("macros", list), nil

	case "macro_show":
		a.Record("macro_show", obj("name", v.name), nil)
		m, err := ShowMacro(c.MacrosPath, v.name, false)
		if err != nil {
			return nil, err
		}
		return obj("macro", m), nil

	case "open_tab":
		r, err := b.OpenTab(v.url, v.active)
		if err != nil {
			return nil, err
		}
		a.Record("open_tab", obj("url", v.url), writeTag(tabURL(r)))
		return obj("tab", r.Get("tab")), nil

	case "close_tab", "activate_tab":
		f := b.CloseTab
		if v.tool == "activate_tab" {
			f = b.ActivateTab
		}
		r, err := f(v.tabID)
		if err != nil {
			return nil, err
		}
		a.Record(v.tool, obj("tabId", v.tabID), writeTag(tabURL(r)))
		return obj("tab", r.Get("tab")), nil
	}
	return execWrite(v, d)
}

func navResult(r *Object, extra ...any) *Object {
	return obj(append([]any{"tab", r.Get("tab"), "tabAfter", r.Get("tabAfter"), "navigation", r.Get("navigation")}, extra...)...)
}

func execWrite(v *validated, d *ToolDeps) (*Object, error) {
	c, b, a := d.Config, d.Backend, d.Audit
	var r *Object
	var err error
	switch v.tool {
	case "navigate_tab":
		if r, err = b.NavigateTab(v.tabID, v.url); err != nil {
			return nil, err
		}
		a.Record("navigate_tab", obj("tabId", v.tabID, "url", v.url), writeTag(tabURL(r)))
		return navResult(r), nil
	case "reload_tab":
		if r, err = b.ReloadTab(v.tabID, v.bypassCache); err != nil {
			return nil, err
		}
		a.Record("reload_tab", obj("tabId", v.tabID, "bypassCache", v.bypassCache), writeTag(tabURL(r)))
		return navResult(r), nil
	case "go_back", "go_forward":
		dir := "forward"
		if v.tool == "go_back" {
			dir = "back"
		}
		if r, err = b.GoTab(v.tabID, dir); err != nil {
			return nil, err
		}
		a.Record(v.tool, obj("tabId", v.tabID), writeTag(tabURL(r)))
		return navResult(r), nil
	case "page_click":
		if r, err = b.PageClick(v.tabID, v.target); err != nil {
			return nil, err
		}
		a.Record("page_click", obj("tabId", v.tabID).Spread(v.target), writeTag(tabURL(r)))
		return navResult(r, "element", r.Get("element")), nil
	case "page_fill":
		if r, err = b.PageFill(v.tabID, v.fields, c.SudoFill, c.SudoFillURLs); err != nil {
			return nil, err
		}
		lengths := []any{}
		for _, f := range v.fields {
			lengths = append(lengths, float64(jsonv.ByteLength(str(f.(*Object).Get("value")))))
		}
		a.Record("page_fill", obj("tabId", v.tabID, "fieldCount", float64(len(v.fields)), "valueLengths", lengths), writeTag(tabURL(r)))
		return navResult(r, "fields", r.Get("fields")), nil
	case "page_scroll":
		if r, err = b.PageScroll(v.tabID, v.direction, v.amount); err != nil {
			return nil, err
		}
		a.Record("page_scroll", obj("tabId", v.tabID, "direction", v.direction, "amount", v.amount), writeTag(tabURL(r)))
		return navResult(r, "scrollY", r.Get("scrollY")), nil
	case "page_key":
		if r, err = b.PageKey(v.tabID, v.pageKey, v.times); err != nil {
			return nil, err
		}
		a.Record("page_key", obj("tabId", v.tabID, "key", v.pageKey, "times", v.times), writeTag(tabURL(r)))
		return navResult(r, "key", r.Get("key"), "times", r.Get("times")), nil
	case "macro_add":
		s, err := AddMacro(c.MacrosPath, v.name, v.steps)
		if err != nil {
			return nil, err
		}
		a.Record("macro_add", obj("name", s.Get("name"), "stepCount", s.Get("stepCount")), &AuditTag{Write: true})
		return s.Clone(), nil
	case "macro_delete":
		if err := DeleteMacro(c.MacrosPath, v.name); err != nil {
			return nil, err
		}
		a.Record("macro_delete", obj("name", v.name), &AuditTag{Write: true})
		return obj("deleted", v.name), nil
	}
	return nil, fail("未知のツールです: " + v.tool)
}

func execSelectOptions(v *validated, d *ToolDeps) (*Object, error) {
	c := d.Config
	d.Audit.Record("select_options", obj("tabId", v.tabID, "selector", v.selector), nil)
	r, err := d.Backend.SelectOptions(v.tabID, v.selector)
	if err != nil {
		return nil, err
	}
	selects, _ := r.Get("selects").([]any)
	content, err := jsonContent("select一覧", selects, c.ReadMaxBytes)
	if err != nil {
		return nil, err
	}
	values, texts := []any{}, []any{}
	stringCut, countOver := false, false
	optionCount := 0.0
	for _, s := range selects {
		so := s.(*Object)
		opts, _ := so.Get("options").([]any)
		for _, o := range opts {
			oo := o.(*Object)
			if oo.Get("selected") == true {
				values = append(values, oo.Get("value"))
			}
		}
		for _, o := range opts {
			oo := o.(*Object)
			if oo.Get("selected") == true {
				texts = append(texts, oo.Get("text"))
			}
			if isSelectStringCut(str(oo.Get("value"))) || isSelectStringCut(str(oo.Get("text"))) {
				stringCut = true
			}
		}
		optionCount += num(so.Get("optionCount"))
		if num(so.Get("optionCount")) > float64(len(opts)) {
			countOver = true
		}
	}
	agg := obj("selectedValues", values, "selectedTexts", texts, "optionCount", optionCount,
		"selectionTruncated", len(selects) >= 8 || stringCut || countOver)
	total := jsonv.ByteLength(jsonv.MustStringify(selects)) + jsonv.ByteLength(jsonv.MustStringify(agg))
	if total > c.ReadMaxBytes {
		return nil, fail("select一覧と集約が上限を超えています（" + itoa(total) + "バイト > 上限 " + itoa(c.ReadMaxBytes) + "）。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください")
	}
	return obj("tab", r.Get("tab"), "content", content).Spread(agg), nil
}

// ---- run_macro ----

var macroTabTools = []string{"read_tab", "screenshot", "select_options", "read_storage", "page_probe", "table_read", "wait_tab",
	"fetch_page", "close_tab", "activate_tab", "navigate_tab", "reload_tab", "go_back", "go_forward", "page_click", "page_fill",
	"page_scroll", "page_key"}
var macroExpectTools = []string{"read_tab", "select_options", "navigate_tab", "reload_tab", "go_back", "go_forward",
	"page_click", "page_fill", "page_scroll", "page_key"}
var macroTransitionTools = []string{"navigate_tab", "reload_tab", "go_back", "go_forward", "page_click", "page_fill", "page_scroll", "page_key"}

func isMacroStepTool(name string) bool {
	return IsKnownTool(name) && name != "run_macro" && !contains(macroManagementTools, name)
}

func isMacroLabel(s string) bool {
	if len(s) < 1 || len(s) > 16 || !isASCIIAlpha(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !(isASCIIAlpha(c) || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}

func expectKeysOk(call string, expect *Object) error {
	if !contains(macroExpectTools, call) {
		return fail("expect は read_tab（urlContains/text）または page_fill（valueLengths）に加え、C10のselect/操作系でも指定できます（実測: " + call + "）")
	}
	keys := expect.Keys()
	if len(keys) == 0 {
		return fail("expect には urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount のいずれかを指定してください")
	}
	for _, k := range keys {
		ok := call == "read_tab" && (k == "urlContains" || k == "text") ||
			call == "select_options" && (k == "selectedValues" || k == "selectedTexts" || k == "optionCount") ||
			call == "page_fill" && k == "valueLengths" ||
			contains(macroTransitionTools, call) && k == "urlContains"
		if !ok {
			return fail("expect の語彙は urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount です（実測: " + k + "）")
		}
	}
	for _, k := range keys {
		val := expect.Get(k)
		switch k {
		case "valueLengths":
			list, ok := val.([]any)
			if !ok || len(list) < 1 || len(list) > 20 || !every(list, func(n any) bool { return jsonv.IsInteger(n) && num(n) >= 0 }) {
				return fail("valueLengths は0以上の整数の配列（1〜20件）で指定してください")
			}
		case "selectedValues", "selectedTexts":
			list, ok := val.([]any)
			if !ok || len(list) > 400 || !every(list, func(s any) bool { return isStr(s) && jsonv.UTF16Len(str(s)) <= 2000 }) {
				return fail(k + " は0〜400件・各2000字以下の文字列配列で指定してください")
			}
		case "optionCount":
			if !jsonv.IsSafeInteger(val) || num(val) < 0 {
				return fail("optionCount は0以上の安全な整数で指定してください")
			}
		default:
			if !strLenIn(val, 1, 2000) {
				return fail(k + " は1〜2000字の文字列で指定してください")
			}
		}
	}
	return nil
}

func parseMacro(raw any, c *Config) ([]*Object, error) {
	list, ok := raw.([]any)
	if !ok || len(list) < 1 || len(list) > MacroMaxSteps {
		return nil, fail("steps は1〜" + itoa(MacroMaxSteps) + "件の配列で指定してください")
	}
	steps := []*Object{}
	var boundEver, live []string
	for i, r := range list {
		if !isMacroStep(r) {
			return nil, fail("steps[" + itoa(i) + "] の形が不正です（{call, args, tab?, expect?} で指定してください）")
		}
		s := r.(*Object)
		where := "steps[" + itoa(i) + "]"
		call := str(s.Get("call"))
		args := s.Get("args").(*Object)
		tab, hasTab := s.Get("tab").(string)
		if !isMacroStepTool(call) {
			return nil, fail(where + " の call は既存22工具のみ指定できます（実測: " + call + "。run_macro は再帰指定できません。macro管理4工具も指定できません）")
		}
		if !jsonv.IsUndefined(args.Get("tabId")) {
			return nil, fail(where + " の args に tabId は指定できません（tab ラベルで参照してください）")
		}
		if call == "open_tab" {
			if !hasTab {
				return nil, fail(where + " の open_tab には tab（これから束縛する新規ラベル）が必要です")
			}
			if !isMacroLabel(tab) {
				return nil, fail(where + " の tab ラベルは英字で始まる1〜16字の英数字/アンダースコアにしてください（実測: " + tab + "）")
			}
			if contains(boundEver, tab) {
				return nil, fail(where + " の tab ラベル " + tab + " は既に使われています（再利用不可）")
			}
			boundEver = append(boundEver, tab)
			live = append(live, tab)
		} else if contains(macroTabTools, call) {
			if !hasTab {
				return nil, fail(where + " の " + call + " には tab（参照ラベル）が必要です")
			}
			if !contains(live, tab) {
				return nil, fail(where + " は未束縛またはclose済みのラベルを参照しています: " + tab)
			}
			if call == "close_tab" {
				live = removeStr(live, tab)
			}
		} else if hasTab {
			return nil, fail(where + " の " + call + " は tab を取りません")
		}
		if exp := s.Get("expect"); !jsonv.IsUndefined(exp) {
			eo, ok := jsonv.IsRecord(exp)
			if !ok {
				eo = obj()
			}
			if err := expectKeysOk(call, eo); err != nil {
				return nil, err
			}
		}
		check := args
		if contains(macroTabTools, call) {
			check = args.Clone().Set("tabId", 0.0)
		}
		if _, err := validateToolArgs(call, check, c); err != nil {
			return nil, err
		}
		steps = append(steps, s)
	}
	return steps, nil
}

func removeStr(list []string, s string) []string {
	out := []string{}
	for _, x := range list {
		if x != s {
			out = append(out, x)
		}
	}
	return out
}

func exactStringArray(v any, expected []any) bool {
	list, ok := v.([]any)
	if !ok || len(list) != len(expected) {
		return false
	}
	for i, e := range list {
		if !isStr(e) || e != expected[i] {
			return false
		}
	}
	return true
}

func transitionExpectMet(expect, result *Object) bool {
	u := expect.Get("urlContains")
	if jsonv.IsUndefined(u) {
		return true
	}
	after := result.Get("tabAfter")
	if result.Get("navigation") != "committed" || !isTabInfo(after) {
		return false
	}
	return strings.Contains(str(record(after).Get("url")), str(u))
}

func expectMet(call string, expect, result *Object) bool {
	switch {
	case call == "read_tab":
		tab := result.Get("tab")
		content, ok := result.Get("content").(string)
		if !isTabInfo(tab) || !ok {
			return false
		}
		if u := expect.Get("urlContains"); !jsonv.IsUndefined(u) && !strings.Contains(str(record(tab).Get("url")), str(u)) {
			return false
		}
		if t := expect.Get("text"); !jsonv.IsUndefined(t) && !strings.Contains(content, str(t)) {
			return false
		}
		return true
	case call == "select_options":
		_, vOK := result.Get("selectedValues").([]any)
		_, tOK := result.Get("selectedTexts").([]any)
		if result.Get("selectionTruncated") != false || !vOK || !tOK || !isNum(result.Get("optionCount")) {
			return false
		}
		if e, ok := expect.Get("selectedValues").([]any); ok && !exactStringArray(result.Get("selectedValues"), e) {
			return false
		}
		if e, ok := expect.Get("selectedTexts").([]any); ok && !exactStringArray(result.Get("selectedTexts"), e) {
			return false
		}
		if e := expect.Get("optionCount"); !jsonv.IsUndefined(e) && !jsonv.StrictEqual(result.Get("optionCount"), e) {
			return false
		}
		return true
	case call == "page_fill":
		if lengths, ok := expect.Get("valueLengths").([]any); ok {
			fields, ok := result.Get("fields").([]any)
			if !ok || len(fields) != len(lengths) {
				return false
			}
			for i, f := range fields {
				if !isFillFieldResult(f) || !jsonv.StrictEqual(record(f).Get("valueLength"), lengths[i]) {
					return false
				}
			}
		}
		return transitionExpectMet(expect, result)
	case contains(macroTransitionTools, call):
		return transitionExpectMet(expect, result)
	}
	return false
}

func macroResponseBytes(v *Object) int { return jsonv.ByteLength(jsonv.MustStringify(v)) }

func macroTruncation(completed, omitted, total, cap int, tabsOmitted bool) *Object {
	o := obj("truncated", true, "completedSteps", float64(completed), "omittedSteps", float64(omitted),
		"totalSteps", float64(total), "maxResponseBytes", float64(cap))
	if tabsOmitted {
		o.Set("tabsOmitted", true)
	}
	return o
}

func parseMacroResponseCap(raw any, envCap *int) (*int, error) {
	if jsonv.IsUndefined(raw) {
		return envCap, nil
	}
	if !jsonv.IsInteger(raw) || num(raw) < 1 || num(raw) > MacroMaxResponseBytes {
		return nil, fail("run_macro: maxResponseBytes は1〜" + itoa(MacroMaxResponseBytes) + "の整数で指定してください")
	}
	n := int(num(raw))
	if envCap != nil && n > *envCap {
		return nil, fail("run_macro: maxResponseBytes は環境cap " + itoa(*envCap) + " 以下で指定してください（実測: " + itoa(n) + "）")
	}
	return &n, nil
}

func assertMacroResponseFeasible(dryRun bool, stepCount int, cap *int) error {
	if cap == nil {
		return nil
	}
	shell := func(base *Object, tabsOmitted bool) *Object {
		return base.Set("steps", []any{}).Spread(macroTruncation(stepCount, stepCount, stepCount, *cap, tabsOmitted))
	}
	var shells []*Object
	if dryRun {
		shells = []*Object{shell(obj("dryRun", true, "ok", true), false)}
	} else {
		shells = []*Object{
			shell(obj("dryRun", false, "ok", true), true),
			shell(obj("dryRun", false, "ok", false, "stoppedReason", "budgetExceeded", "failedStep", float64(stepCount)), true),
		}
	}
	required := 0
	for _, s := range shells {
		required = max(required, macroResponseBytes(s))
	}
	if required > *cap {
		return fail("run_macro: maxResponseBytes が小さすぎます（truncation metadataだけでも" + itoa(required) + "バイト必要です）")
	}
	return nil
}

func limitMacroResponse(result *Object, cap *int) (*Object, error) {
	if cap == nil || macroResponseBytes(result) <= *cap {
		return result, nil
	}
	all, ok := result.Get("steps").([]any)
	if !ok {
		return nil, fail("rinka: fail-closed（run_macro応答のstepsが配列ではありません）")
	}
	hadTabs := result.Has("tabs")
	base := result.Clone()
	if hadTabs {
		base.Delete("tabs")
	}
	for completed := len(all); completed >= 0; completed-- {
		candidate := base.Clone().Set("steps", all[:completed]).Spread(macroTruncation(completed, len(all)-completed, len(all), *cap, hadTabs))
		if macroResponseBytes(candidate) <= *cap {
			return candidate, nil
		}
	}
	return nil, fail("rinka: fail-closed（run_macro応答を上限内へ省略できません）")
}

func runMacro(args *Object, d *ToolDeps) (*Object, error) {
	if err := requireExactArgs("run_macro", args, []string{"name", "macro", "dryRun", "steps", "maxResponseBytes"}, nil); err != nil {
		return nil, err
	}
	if args.Has("steps") == args.Has("macro") {
		return nil, fail("run_macro: steps と macro はどちらか一方だけを指定してください")
	}
	var macroName any = nil
	if n := args.Get("name"); !jsonv.IsUndefined(n) {
		if !strLenIn(n, 1, 200) {
			return nil, fail("name は1〜200字の文字列で指定してください")
		}
		macroName = n
	}
	dr := args.Get("dryRun")
	if jsonv.IsUndefined(dr) {
		dr = true
	}
	if !isBool(dr) {
		return nil, fail("dryRun は true/false で指定してください（既定true=静的検査のみ）")
	}
	dryRun := dr.(bool)
	var steps []*Object
	var err error
	if args.Has("macro") {
		saved, err := ValidateMacroName(args.Get("macro"))
		if err != nil {
			return nil, err
		}
		m, err := loadMacro(d.Config.MacrosPath, saved)
		if err != nil {
			return nil, err
		}
		if steps, err = parseMacro(m.steps, d.Config); err != nil {
			return nil, err
		}
		macroName = saved
	} else if steps, err = parseMacro(args.Get("steps"), d.Config); err != nil {
		return nil, err
	}
	cap, err := parseMacroResponseCap(args.Get("maxResponseBytes"), d.Config.MacroMaxResponseBytes)
	if err != nil {
		return nil, err
	}
	if err := assertMacroResponseFeasible(dryRun, len(steps), cap); err != nil {
		return nil, err
	}
	if macroName == nil {
		macroName = ""
	}
	dryFlag := 0.0
	if dryRun {
		dryFlag = 1
	}
	d.Audit.Record("run_macro", obj("name", macroName, "steps", float64(len(steps)), "dryRun", dryFlag), nil)

	if dryRun {
		report := []any{}
		for _, s := range steps {
			tab := s.Get("tab")
			if jsonv.IsUndefined(tab) {
				tab = nil
			}
			report = append(report, obj("call", s.Get("call"), "tab", tab, "ok", true))
		}
		return limitMacroResponse(obj("dryRun", true, "ok", true, "steps", report), cap)
	}

	started := d.Now()
	budget := float64(d.Config.MacroBudgetSec) * 1000
	labels := map[string]float64{}
	report := []any{}
	stop := func(reason string, failed int) (*Object, error) {
		return limitMacroResponse(obj("dryRun", false, "ok", false, "stoppedReason", reason, "failedStep", float64(failed), "steps", report), cap)
	}
	for _, s := range steps {
		if d.Now()-started > budget {
			return stop("budgetExceeded", len(report))
		}
		call := str(s.Get("call"))
		execArgs := s.Get("args").(*Object).Clone()
		tab, hasTab := s.Get("tab").(string)
		if hasTab && call != "open_tab" {
			id, ok := labels[tab]
			if !ok {
				return nil, fail("rinka: fail-closed（ラベル " + tab + " の実行時解決に失敗しました）")
			}
			execArgs.Set("tabId", id)
		}
		result, err := CallTool(call, execArgs, d)
		if err != nil {
			report = append(report, obj("call", call, "ok", false, "error", err.Error()))
			return stop("stepFailed", len(report)-1)
		}
		if call == "open_tab" && hasTab {
			t := result.Get("tab")
			if !isTabInfo(t) {
				return nil, fail("rinka: fail-closed（open_tab の応答形が不正です）")
			}
			labels[tab] = num(record(t).Get("tabId"))
		}
		if call == "close_tab" && hasTab {
			delete(labels, tab)
		}
		if exp, ok := s.Get("expect").(*Object); ok {
			met := expectMet(call, exp, result)
			report = append(report, obj("call", call, "ok", met, "expectMet", met, "result", result))
			if !met {
				return stop("expectUnmet", len(report)-1)
			}
		} else {
			report = append(report, obj("call", call, "ok", true, "result", result))
		}
	}
	final, err := CallTool("list_tabs", obj(), d)
	if err != nil {
		return nil, err
	}
	return limitMacroResponse(obj("dryRun", false, "ok", true, "steps", report, "tabs", final.Get("tabs")), cap)
}

func requireToolCapabilities(name string, v *validated, d *ToolDeps) error {
	switch name {
	case "read_storage":
		if !isStorageArea(v.area) {
			return fail("read_storage: area が不正です")
		}
		return requireStorageArea(d.Backend, v.area)
	case "fetch_page":
		return requireCapability(d.Backend, "authenticationInfo")
	case "fetch_url":
		for _, h := range v.headers {
			if strings.ToLower(str(h.(*Object).Get("name"))) == "authorization" {
				return requireCapability(d.Backend, "authenticationInfo")
			}
		}
	case "page_fill":
		if err := requireCapability(d.Backend, "personallyIdentifyingInfo"); err != nil {
			return err
		}
		if d.Config.SudoFill {
			return requireCapability(d.Backend, "authenticationInfo")
		}
	}
	return nil
}

// CallTool validates and executes one MCP tool call.
func CallTool(name string, raw any, d *ToolDeps) (*Object, error) {
	args, ok := jsonv.IsRecord(raw)
	if !ok {
		args = obj()
	}
	if name == "run_macro" {
		return runMacro(args, d)
	}
	if !IsKnownTool(name) {
		return nil, fail("未知のツールです: " + name)
	}
	if IsWriteTool(name) {
		if d.Backend.GetMode() != "write" {
			if name == "macro_add" {
				return nil, categorizeMacro("MACRO_WRITE_REQUIRED", fail(WriteGuide))
			}
			return nil, fail(WriteGuide)
		}
		if contains(macroAdminTools, name) && !d.Config.MacroAdmin {
			if name == "macro_add" {
				return nil, categorizeMacro("MACRO_ADMIN_DENIED", fail(MacroAdminGuide))
			}
			return nil, fail(MacroAdminGuide)
		}
	}
	v, err := validateToolArgs(name, args, d.Config)
	if err != nil {
		if name == "macro_add" {
			return nil, categorizeMacro("MACRO_INVALID", err)
		}
		return nil, err
	}
	if err := requireToolCapabilities(name, v, d); err != nil {
		return nil, err
	}
	return execTool(v, d)
}
