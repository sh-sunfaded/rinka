package host

import (
	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// validated is the normalized, side-effect-free execution plan of one tool call.
type validated struct {
	tool                      string
	tabID                     float64
	page                      PageRequest
	query, selector, url      string
	method, key, area, name   string
	direction, pageKey        string
	database, store           any // string or undefined
	urlContains, textContains any // string or null
	limit, timeoutSec         float64
	amount, times             float64
	headers, fields           []any
	active, bypassCache       bool
	target                    *Object
	steps                     any
}

func requirePageRequest(args *Object, c *Config) (PageRequest, error) {
	offsetArg := args.Get("offset")
	offset := offsetArg
	if jsonv.IsUndefined(offset) {
		offset = 0.0
	}
	if !jsonv.IsSafeInteger(offset) || num(offset) < 0 {
		return PageRequest{}, fail("offset は0以上の安全な整数で指定してください")
	}
	limitArg := args.Get("limit")
	limit := limitArg
	if jsonv.IsUndefined(limit) {
		limit = float64(c.SliceChars)
	}
	if !jsonv.IsInteger(limit) || num(limit) < 1 || num(limit) > float64(c.SliceChars) {
		return PageRequest{}, fail("limit は1〜" + itoa(c.SliceChars) + "の整数で指定してください")
	}
	return PageRequest{num(offset), num(limit), !jsonv.IsUndefined(offsetArg) || !jsonv.IsUndefined(limitArg)}, nil
}

func intArg(args *Object, key string, def float64, lo, hi float64, msg string) (float64, error) {
	v := args.Get(key)
	if jsonv.IsUndefined(v) {
		v = def
	}
	if !jsonv.IsInteger(v) || num(v) < lo || num(v) > hi {
		return 0, fail(msg)
	}
	return num(v), nil
}

func selectorArg(args *Object) (string, error) {
	if !strLenIn(args.Get("selector"), 1, 500) {
		return "", fail("selector は1〜500字の文字列で指定してください")
	}
	return str(args.Get("selector")), nil
}

func onlyKeys(args *Object, allowed []string, prefix string) error {
	for _, k := range args.Keys() {
		if !contains(allowed, k) {
			return fail(prefix + k)
		}
	}
	return nil
}

func getMethod(args *Object, msg string) (string, error) {
	m := args.Get("method")
	if jsonv.IsUndefined(m) {
		m = "GET"
	}
	if m != "GET" && m != "HEAD" {
		return "", fail(msg)
	}
	return m.(string), nil
}

func isCookieName(s string) bool { return isTokenName(s, 200) }

// validateToolArgs checks a tool call without touching the backend or the audit log.
func validateToolArgs(name string, raw any, c *Config) (*validated, error) {
	args, ok := jsonv.IsRecord(raw)
	if !ok {
		args = obj()
	}
	v := &validated{tool: name}
	var err error
	needTab := func() bool { v.tabID, err = requireTabID(args); return err == nil }
	switch name {
	case "list_tabs", "macro_list":
		if name == "macro_list" {
			err = requireExactArgs(name, args, nil, nil)
		}
	case "read_tab":
		if needTab() {
			v.page, err = requirePageRequest(args, c)
		}
	case "screenshot", "close_tab", "activate_tab", "go_back", "go_forward":
		needTab()
	case "search_history":
		q, ok := args.Get("query").(string)
		if !ok || q == "" {
			return nil, fail("query は空でない文字列で指定してください")
		}
		v.query = q
		lim := args.Get("limit")
		if jsonv.IsUndefined(lim) {
			lim = float64(c.HistoryMaxRows)
		}
		if !jsonv.IsInteger(lim) || num(lim) < 1 {
			return nil, fail("limit は正の整数で指定してください")
		}
		v.limit = num(lim)
	case "select_options":
		if needTab() {
			v.selector, err = selectorArg(args)
		}
	case "page_probe", "table_read":
		if needTab() {
			if v.selector, err = selectorArg(args); err == nil {
				if name == "page_probe" {
					v.limit, err = intArg(args, "limit", 20, 1, 50, "limit は1〜50の整数で指定してください")
				} else {
					v.limit, err = intArg(args, "limit", 4, 1, 8, "limit は1〜8の整数で指定してください")
				}
			}
		}
	case "wait_tab":
		if !needTab() {
			break
		}
		cond := func(label string, x any) (any, error) {
			if x == nil || jsonv.IsUndefined(x) {
				return nil, nil
			}
			if !strLenIn(x, 1, 2000) {
				return nil, fail(label + " は1〜2000字の文字列で指定してください")
			}
			return x, nil
		}
		if v.urlContains, err = cond("urlContains", args.Get("urlContains")); err != nil {
			break
		}
		if v.textContains, err = cond("textContains", args.Get("textContains")); err != nil {
			break
		}
		if v.urlContains == nil && v.textContains == nil {
			return nil, fail("urlContains か textContains のどちらかは必須です")
		}
		v.timeoutSec, err = intArg(args, "timeoutSec", 5, 1, 10, "timeoutSec は1〜10の整数で指定してください")
	case "fetch_url":
		if v.url, err = requireHTTPURL(args.Get("url")); err != nil {
			break
		}
		if v.method, err = getMethod(args, `method は "GET" または "HEAD" で指定してください`); err != nil {
			break
		}
		if v.headers, err = requireFetchHeaders(args.Get("headers")); err != nil {
			break
		}
		v.page, err = requirePageRequest(args, c)
	case "fetch_page":
		if err = onlyKeys(args, []string{"tabId", "url", "method", "offset", "limit"}, "fetch_page: headers・credential/redirect上書き・関数・未知の引数は受付けません: "); err != nil || !needTab() {
			break
		}
		if v.url, err = requirePageFetchURL(args.Get("url")); err != nil {
			break
		}
		if v.method, err = getMethod(args, `fetch_page: method は "GET" または "HEAD" で指定してください`); err != nil {
			break
		}
		v.page, err = requirePageRequest(args, c)
	case "read_storage":
		err = validateReadStorage(args, c, v, needTab)
	case "macro_show", "macro_delete":
		if err = requireExactArgs(name, args, []string{"name"}, []string{"name"}); err == nil {
			v.name, err = ValidateMacroName(args.Get("name"))
		}
	case "macro_add":
		if err = requireExactArgs(name, args, []string{"name", "steps"}, []string{"name", "steps"}); err == nil {
			v.name, err = ValidateMacroName(args.Get("name"))
			v.steps = args.Get("steps")
		}
	case "open_tab":
		if v.url, err = requireHTTPURL(args.Get("url")); err != nil {
			break
		}
		a := args.Get("active")
		if jsonv.IsUndefined(a) {
			a = true
		}
		if !isBool(a) {
			return nil, fail("active は true/false で指定してください")
		}
		v.active = a.(bool)
	case "navigate_tab":
		if needTab() {
			v.url, err = requireHTTPURL(args.Get("url"))
		}
	case "reload_tab":
		if !needTab() {
			break
		}
		bc := args.Get("bypassCache")
		if jsonv.IsUndefined(bc) {
			bc = false
		}
		if !isBool(bc) {
			return nil, fail("bypassCache は true/false で指定してください")
		}
		v.bypassCache = bc.(bool)
	case "page_click":
		if needTab() {
			v.target, err = validateClickTarget(args)
		}
	case "page_fill":
		if needTab() {
			v.fields, err = requireFields(args.Get("fields"), c.FillMaxBytes)
		}
	case "page_scroll":
		if !needTab() {
			break
		}
		d := args.Get("direction")
		if d != "up" && d != "down" {
			return nil, fail(`direction は "up" または "down" で指定してください`)
		}
		v.direction = d.(string)
		v.amount, err = intArg(args, "amount", 600, 1, 10000, "amount は1〜10000の整数で指定してください")
	case "page_key":
		if err = onlyKeys(args, []string{"tabId", "key", "times"}, "page_key: modifier・browser reserved shortcut・未知の引数は受付けません: "); err != nil || !needTab() {
			break
		}
		if !isPageKey(args.Get("key")) {
			return nil, fail("page_key: key は固定13語彙で指定してください（F5等のbrowser reserved shortcutは不可）")
		}
		v.pageKey = str(args.Get("key"))
		v.times, err = intArg(args, "times", 1, 1, 20, "page_key: times は1〜20の整数で指定してください")
	default:
		return nil, fail("未知のツールです: " + name)
	}
	if err != nil {
		return nil, err
	}
	return v, nil
}

func validateReadStorage(args *Object, c *Config, v *validated, needTab func() bool) error {
	if err := onlyKeys(args, []string{"tabId", "key", "area", "database", "store", "offset", "limit"}, "read_storage: 未知の引数は受付けません: "); err != nil {
		return err
	}
	var err error
	if v.tabID, err = requireTabID(args); err != nil {
		return err
	}
	if !strLenIn(args.Get("key"), 1, 200) {
		return fail("key は1〜200字の文字列で指定してください")
	}
	v.key = str(args.Get("key"))
	area := args.Get("area")
	if jsonv.IsUndefined(area) {
		area = "local"
	}
	if !isStorageArea(area) {
		return fail("read_storage: area は local・session・cookie・indexeddb で指定してください")
	}
	v.area = area.(string)
	if v.area == "cookie" && !isCookieName(v.key) {
		return fail("read_storage: cookie の key は1〜200字のASCII tokenで指定してください")
	}
	if v.page, err = requirePageRequest(args, c); err != nil {
		return err
	}
	hasDB, hasStore := args.Has("database"), args.Has("store")
	v.database, v.store = jsonv.Undefined{}, jsonv.Undefined{}
	if v.area == "indexeddb" {
		if !hasDB || !hasStore || !strLenIn(args.Get("database"), 1, 200) || !strLenIn(args.Get("store"), 1, 200) {
			return fail("read_storage: indexeddb の database と store は1〜200字の文字列で必須です")
		}
		v.database, v.store = args.Get("database"), args.Get("store")
		return nil
	}
	if hasDB || hasStore {
		return fail("read_storage: database と store は indexeddb だけに指定できます")
	}
	return nil
}

func validateClickTarget(args *Object) (*Object, error) {
	sel, x, y := args.Get("selector"), args.Get("x"), args.Get("y")
	s, isS := sel.(string)
	hasSelector := isS && s != ""
	hasXY := isNum(x) && isNum(y)
	if hasSelector == hasXY {
		return nil, fail("selector または (x, y) のどちらか一方を指定してください")
	}
	if hasSelector {
		if jsonv.UTF16Len(s) > 500 {
			return nil, fail("selector は500字までです")
		}
		return obj("selector", s), nil
	}
	if !jsonv.IsInteger(x) || !jsonv.IsInteger(y) || num(x) < 0 || num(y) < 0 || num(x) > 20000 || num(y) > 20000 {
		return nil, fail("x/y は0〜20000の整数で指定してください")
	}
	return obj("x", x, "y", y), nil
}
