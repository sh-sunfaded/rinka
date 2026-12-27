package host

import (
	"sync"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// BackendCallTimeout bounds every addon request.
const BackendCallTimeout = 15 * time.Second

// Backend is everything the tools can ask Firefox for (via the addon).
type Backend interface {
	GetMode() string
	GetCapabilities() []string
	GetStorageAreas() []string
	ListTabs() (*Object, error)
	ReadTab(tabID float64, page *PageRequest) (*Object, error)
	Screenshot(tabID float64) (*Object, error)
	SearchHistory(query string, limit float64) ([]any, error)
	SelectOptions(tabID float64, selector string) (*Object, error)
	PageProbe(tabID float64, selector string, limit float64) (*Object, error)
	TableRead(tabID float64, selector string, limit float64) (*Object, error)
	WaitTab(tabID float64, urlContains, textContains any, timeoutSec float64) (*Object, error)
	FetchURL(url, method string, headers []any, page *PageRequest) (*Object, error)
	FetchPage(tabID float64, url, method string, page *PageRequest) (*Object, error)
	ReadStorage(tabID float64, key, area string, database, store any, page *PageRequest) (*Object, error)
	OpenTab(url string, active bool) (*Object, error)
	CloseTab(tabID float64) (*Object, error)
	ActivateTab(tabID float64) (*Object, error)
	NavigateTab(tabID float64, url string) (*Object, error)
	ReloadTab(tabID float64, bypassCache bool) (*Object, error)
	GoTab(tabID float64, dir string) (*Object, error)
	PageClick(tabID float64, target *Object) (*Object, error)
	PageFill(tabID float64, fields []any, sudoFill bool, sudoURLs []string) (*Object, error)
	PageScroll(tabID float64, direction string, amount float64) (*Object, error)
	PageKey(tabID float64, key string, times float64) (*Object, error)
}

// AfterFunc schedules f after d and returns a stop function (injectable for tests).
type AfterFunc func(d time.Duration, f func()) (stop func())

func realAfter(d time.Duration, f func()) func() {
	t := time.AfterFunc(d, f)
	return func() { t.Stop() }
}

type pendingCall struct {
	done chan struct{}
	res  *Object
	err  error
	stop func()
}

// AddonBackend talks to the addon over Native Messaging frames.
type AddonBackend struct {
	send    func(*Object) error
	after   AfterFunc
	mu      sync.Mutex
	idSeq   float64
	mode    string
	caps    []string
	areas   []string
	pending map[float64]*pendingCall
}

// NewAddonBackend wires the frame sender; after may be nil for real timers.
func NewAddonBackend(send func(*Object) error, after AfterFunc) *AddonBackend {
	if after == nil {
		after = realAfter
	}
	return &AddonBackend{send: send, after: after, mode: "read", caps: []string{}, areas: []string{}, pending: map[float64]*pendingCall{}}
}

func (b *AddonBackend) GetMode() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.mode
}

func (b *AddonBackend) GetCapabilities() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string{}, b.caps...)
}

func (b *AddonBackend) GetStorageAreas() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string{}, b.areas...)
}

// OnMessage handles one decoded addon frame.
func (b *AddonBackend) OnMessage(v any) {
	o, ok := jsonv.IsRecord(v)
	if !ok {
		return
	}
	b.mu.Lock()
	switch o.Get("t") {
	case "capabilities":
		b.caps = NormalizeCapabilities(o.Get("dataCollection"))
		b.areas = NormalizeStorageAreas(o.Get("storageAreas"))
		b.mu.Unlock()
		return
	case "mode":
		if o.Get("v") == "write" {
			b.mode = "write"
		} else {
			b.mode = "read"
		}
		b.mu.Unlock()
		return
	case "resp":
		id, isNum := o.Get("id").(float64)
		p := b.pending[id]
		if !isNum || p == nil {
			b.mu.Unlock()
			return
		}
		delete(b.pending, id)
		b.mu.Unlock()
		p.stop()
		if o.Get("ok") != true {
			p.err = FromAddonError(o.Get("error"), o.Get("errorCode"), o.Get("rawCause"))
		} else if r, ok := jsonv.IsRecord(o.Get("result")); ok {
			p.res = r
		} else {
			p.res = obj()
		}
		close(p.done)
		return
	}
	b.mu.Unlock()
}

func (b *AddonBackend) call(cmd string, args *Object, failClosed string) (*Object, error) {
	b.mu.Lock()
	b.idSeq++
	id := b.idSeq
	p := &pendingCall{done: make(chan struct{})}
	b.mu.Unlock()
	p.stop = b.after(BackendCallTimeout, func() {
		b.mu.Lock()
		if b.pending[id] != p {
			b.mu.Unlock()
			return
		}
		delete(b.pending, id)
		b.mu.Unlock()
		p.err = MakeError("NATIVE_HOST_UNAVAILABLE", failClosed)
		close(p.done)
	})
	b.mu.Lock()
	b.pending[id] = p
	b.mu.Unlock()
	if err := b.send(obj("t", "req", "id", id, "cmd", cmd, "args", args)); err != nil {
		b.mu.Lock()
		owned := b.pending[id] == p
		delete(b.pending, id)
		b.mu.Unlock()
		p.stop()
		if owned {
			return nil, MakeError("NATIVE_HOST_UNAVAILABLE", "rinka: アドオンへの送信に失敗: "+err.Error())
		}
	}
	<-p.done
	return p.res, p.err
}

func pagingFields(o *Object, page *PageRequest) *Object {
	if page != nil {
		o.Set("offset", page.Offset).Set("limit", page.Limit)
	}
	return o
}

func (b *AddonBackend) addonPage(r *Object, page *PageRequest, text string) (*Object, error) {
	present := r.Has("page")
	if page == nil {
		if present {
			return nil, fail("rinka: fail-closed（paging要求のない応答にpage metadataがあります）")
		}
		return nil, nil
	}
	if !present {
		return nil, nil
	}
	return requireAddonPage(r.Get("page"), page, text)
}

func operationNavigation(r *Object, tabID float64) (*Object, error) {
	if !isOperationNavigation(r) || num(record(r.Get("tab")).Get("tabId")) != tabID {
		return nil, fail("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
	}
	after := r.Get("tabAfter")
	if after != nil && num(record(after).Get("tabId")) != tabID {
		return nil, fail("rinka: fail-closed（操作後のtabAfter/navigationが不正です）")
	}
	return obj("tab", r.Get("tab"), "tabAfter", after, "navigation", r.Get("navigation")), nil
}

func filterAll(raw any, guard func(any) bool, shape, item string) ([]any, error) {
	arr, ok := raw.([]any)
	if !ok {
		return nil, fail(shape)
	}
	for _, x := range arr {
		if !guard(x) {
			return nil, fail(item)
		}
	}
	return arr, nil
}

const badTab = "rinka: fail-closed（タブ情報が不正です）"

func (b *AddonBackend) ListTabs() (*Object, error) {
	r, err := b.call("tabs/list", obj(), "rinka: fail-closed（タブ一覧を取得できません）")
	if err != nil {
		return nil, err
	}
	tabs, err := filterAll(r.Get("tabs"), isTabInfo, "rinka: fail-closed（タブ一覧の応答形が不正です）", badTab)
	if err != nil {
		return nil, err
	}
	return obj("tabs", tabs), nil
}

func (b *AddonBackend) ReadTab(tabID float64, page *PageRequest) (*Object, error) {
	r, err := b.call("tabs/read", pagingFields(obj("tabId", tabID), page), "rinka: fail-closed（本文を取得できません）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	text, ok := r.Get("text").(string)
	if !ok {
		return nil, fail("rinka: fail-closed（本文が文字列ではありません）")
	}
	vp, err := b.addonPage(r, page, text)
	if err != nil {
		return nil, err
	}
	out := obj("tab", r.Get("tab"), "text", text)
	if r.Get("via") == "fetch" {
		out.Set("via", "fetch")
	}
	if vp != nil {
		out.Set("page", vp)
	}
	return out, nil
}

func (b *AddonBackend) Screenshot(tabID float64) (*Object, error) {
	r, err := b.call("tabs/capture", obj("tabId", tabID), "rinka: fail-closed（スクリーンショットを取得できません）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	s, ok := r.Get("base64").(string)
	if !ok || s == "" {
		return nil, fail("rinka: fail-closed（スクリーンショットが空/不正です）")
	}
	return obj("tab", r.Get("tab"), "base64", s), nil
}

func (b *AddonBackend) SearchHistory(query string, limit float64) ([]any, error) {
	r, err := b.call("history/search", obj("query", query, "limit", limit), "rinka: fail-closed（履歴を検索できません）")
	if err != nil {
		return nil, err
	}
	return filterAll(r.Get("rows"), isHistoryRow, "rinka: fail-closed（履歴の応答形が不正です）", "rinka: fail-closed（履歴行が不正です）")
}

func (b *AddonBackend) SelectOptions(tabID float64, selector string) (*Object, error) {
	r, err := b.call("selects/list", obj("tabId", tabID, "selector", selector), "rinka: fail-closed（select一覧を取得できません）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	sel, err := filterAll(r.Get("selects"), isSelectInfo, "rinka: fail-closed（select一覧の応答形が不正です）", "rinka: fail-closed（select情報が不正です）")
	if err != nil {
		return nil, err
	}
	return obj("tab", r.Get("tab"), "selects", sel), nil
}

func (b *AddonBackend) PageProbe(tabID float64, selector string, limit float64) (*Object, error) {
	r, err := b.call("probe/list", obj("tabId", tabID, "selector", selector, "limit", limit), "rinka: fail-closed（要素一覧を取得できません）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	if !isNum(r.Get("total")) {
		return nil, fail("rinka: fail-closed（要素一覧の応答形が不正です）")
	}
	els, err := filterAll(r.Get("elements"), isProbeElement, "rinka: fail-closed（要素一覧の応答形が不正です）", "rinka: fail-closed（要素情報が不正です）")
	if err != nil {
		return nil, err
	}
	return obj("tab", r.Get("tab"), "total", r.Get("total"), "elements", els), nil
}

func (b *AddonBackend) TableRead(tabID float64, selector string, limit float64) (*Object, error) {
	r, err := b.call("tables/list", obj("tabId", tabID, "selector", selector, "limit", limit), "rinka: fail-closed（表一覧を取得できません）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	tables, err := filterAll(r.Get("tables"), isTableInfo, "rinka: fail-closed（表一覧の応答形が不正です）", "rinka: fail-closed（表情報が不正です）")
	if err != nil {
		return nil, err
	}
	return obj("tab", r.Get("tab"), "tables", tables), nil
}

func (b *AddonBackend) WaitTab(tabID float64, urlContains, textContains any, timeoutSec float64) (*Object, error) {
	r, err := b.call("tabs/wait", obj("tabId", tabID, "urlContains", urlContains, "textContains", textContains, "timeoutSec", timeoutSec), "rinka: fail-closed（条件待ちに失敗しました）")
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badTab)
	}
	m := r.Get("matched")
	if m != "url" && m != "text" && m != nil {
		return nil, fail("rinka: fail-closed（条件待ちの応答形が不正です）")
	}
	if !isNum(r.Get("elapsedMs")) {
		return nil, fail("rinka: fail-closed（条件待ちの応答形が不正です）")
	}
	return obj("tab", r.Get("tab"), "matched", m, "elapsedMs", r.Get("elapsedMs")), nil
}

func (b *AddonBackend) FetchURL(url, method string, headers []any, page *PageRequest) (*Object, error) {
	r, err := b.call("net/fetch", pagingFields(obj("url", url, "method", method, "headers", headers), page), "rinka: fail-closed（URLを取得できません）")
	if err != nil {
		return nil, err
	}
	body, ok := r.Get("body").(string)
	if !isNum(r.Get("status")) || !isBool(r.Get("ok")) || !ok || !isStr(r.Get("contentType")) {
		return nil, fail("rinka: fail-closed（fetch応答の形が不正です）")
	}
	vp, err := b.addonPage(r, page, body)
	if err != nil {
		return nil, err
	}
	out := obj("status", r.Get("status"), "ok", r.Get("ok"), "contentType", r.Get("contentType"), "body", body)
	if vp != nil {
		out.Set("page", vp)
	}
	return out, nil
}

func pageRequestOrigin(raw any) (string, bool) {
	s, ok := raw.(string)
	if !ok {
		return "", false
	}
	u, ok := parseURL(s)
	if !ok || (u.Protocol != "https:" && u.Protocol != "http:") || u.Username != "" || u.Password != "" {
		return "", false
	}
	return u.Origin(), true
}

func (b *AddonBackend) FetchPage(tabID float64, url, method string, page *PageRequest) (*Object, error) {
	r, err := b.call("page/fetch", pagingFields(obj("tabId", tabID, "url", url, "method", method), page), "rinka: fail-closed（ページからURLを取得できません）")
	if err != nil {
		return nil, err
	}
	tab := record(r.Get("tab"))
	if !isTabInfo(tab) || num(tab.Get("tabId")) != tabID || r.Get("url") != url || r.Get("method") != method {
		return nil, fail("rinka: fail-closed（fetch_pageの応答が要求と一致しません）")
	}
	reqOrigin, ok := pageRequestOrigin(url)
	same := func(v any) bool { o, ok := pageRequestOrigin(v); return ok && o == reqOrigin }
	if !ok || !same(r.Get("url")) || !same(tab.Get("url")) || !same(r.Get("responseUrl")) {
		return nil, fail("rinka: fail-closed（fetch_pageのoriginが要求と一致しません）")
	}
	status := r.Get("status")
	body, bodyOK := r.Get("body").(string)
	if !isStr(r.Get("responseUrl")) || !jsonv.IsInteger(status) || num(status) < 100 || num(status) > 599 || !isBool(r.Get("ok")) || !isStr(r.Get("contentType")) || !bodyOK {
		return nil, fail("rinka: fail-closed（fetch_page応答の形が不正です）")
	}
	vp, err := b.addonPage(r, page, body)
	if err != nil {
		return nil, err
	}
	out := obj("tab", tab, "url", url, "method", method, "responseUrl", r.Get("responseUrl"), "status", status, "ok", r.Get("ok"),
		"contentType", r.Get("contentType"), "body", body)
	if vp != nil {
		out.Set("page", vp)
	}
	return out, nil
}

func (b *AddonBackend) ReadStorage(tabID float64, key, area string, database, store any, page *PageRequest) (*Object, error) {
	indexed := area == "indexeddb"
	db, dbOK := database.(string)
	st, stOK := store.(string)
	if indexed && (!dbOK || db == "" || jsonv.UTF16Len(db) > 200 || !stOK || st == "" || jsonv.UTF16Len(st) > 200) {
		return nil, fail("rinka: fail-closed（IndexedDBのdatabase/storeが不正です）")
	}
	if !indexed && (!jsonv.IsUndefined(database) || !jsonv.IsUndefined(store)) {
		return nil, fail("rinka: fail-closed（database/storeはIndexedDBだけに指定できます）")
	}
	name := area + "Storage"
	if indexed {
		name = "IndexedDB"
	} else if area == "cookie" {
		name = "cookie"
	}
	args := obj("tabId", tabID, "key", key, "area", area)
	if indexed {
		args.Set("database", db).Set("store", st)
	}
	r, err := b.call("storage/get", pagingFields(args, page), "rinka: fail-closed（"+name+"を取得できません）")
	if err != nil {
		return nil, err
	}
	var mismatch bool
	if indexed {
		mismatch = r.Get("database") != any(db) || r.Get("store") != any(st)
	} else {
		mismatch = r.Has("database") || r.Has("store")
	}
	tab := record(r.Get("tab"))
	if !isTabInfo(tab) || num(tab.Get("tabId")) != tabID || r.Get("key") != any(key) || r.Get("area") != any(area) || mismatch {
		return nil, fail("rinka: fail-closed（read_storageの応答が要求と一致しません）")
	}
	value, exists, truncated := r.Get("value"), r.Get("exists"), r.Get("truncated")
	if !(isStr(value) || value == nil) || !isBool(exists) || !isBool(truncated) {
		return nil, fail("rinka: fail-closed（read_storage値の応答形が不正です）")
	}
	if exists == false && (value != nil || truncated == true) || exists == true && !isStr(value) {
		return nil, fail("rinka: fail-closed（read_storageのexists/value/truncatedが矛盾しています）")
	}
	vp, err := b.addonPage(r, page, str(value))
	if err != nil {
		return nil, err
	}
	if vp != nil && truncated != vp.Get("truncated") {
		return nil, fail("rinka: fail-closed（read_storageのtruncatedとpage metadataが矛盾しています）")
	}
	out := obj("tab", tab, "value", value, "exists", exists, "truncated", truncated)
	if vp != nil {
		out.Set("page", vp)
	}
	return out, nil
}

func (b *AddonBackend) tabOnly(cmd string, args *Object, failMsg, badMsg string) (*Object, error) {
	r, err := b.call(cmd, args, failMsg)
	if err != nil {
		return nil, err
	}
	if !isTabInfo(r.Get("tab")) {
		return nil, fail(badMsg)
	}
	return obj("tab", r.Get("tab")), nil
}

func (b *AddonBackend) OpenTab(url string, active bool) (*Object, error) {
	return b.tabOnly("tabs/open", obj("url", url, "active", active), "rinka: fail-closed（タブを開けません）", "rinka: fail-closed（新タブ情報が不正です）")
}

func (b *AddonBackend) CloseTab(tabID float64) (*Object, error) {
	return b.tabOnly("tabs/close", obj("tabId", tabID), "rinka: fail-closed（タブを閉じられません）", badTab)
}

func (b *AddonBackend) ActivateTab(tabID float64) (*Object, error) {
	return b.tabOnly("tabs/activate", obj("tabId", tabID), "rinka: fail-closed（タブを切り替えられません）", badTab)
}

func (b *AddonBackend) navCall(cmd string, args *Object, tabID float64, failMsg string) (*Object, *Object, error) {
	r, err := b.call(cmd, args, failMsg)
	if err != nil {
		return nil, nil, err
	}
	nav, err := operationNavigation(r, tabID)
	return r, nav, err
}

func (b *AddonBackend) NavigateTab(tabID float64, url string) (*Object, error) {
	_, nav, err := b.navCall("tabs/navigate", obj("tabId", tabID, "url", url), tabID, "rinka: fail-closed（タブを遷移させられません）")
	return nav, err
}

func (b *AddonBackend) ReloadTab(tabID float64, bypassCache bool) (*Object, error) {
	_, nav, err := b.navCall("tabs/reload", obj("tabId", tabID, "bypassCache", bypassCache), tabID, "rinka: fail-closed（タブを再読込できません）")
	return nav, err
}

func (b *AddonBackend) GoTab(tabID float64, dir string) (*Object, error) {
	verb := "進"
	if dir == "back" {
		verb = "戻"
	}
	_, nav, err := b.navCall("tabs/"+dir, obj("tabId", tabID), tabID, "rinka: fail-closed（タブを"+verb+"められません）")
	return nav, err
}

func (b *AddonBackend) PageClick(tabID float64, target *Object) (*Object, error) {
	args := obj("tabId", tabID)
	for _, k := range []string{"selector", "x", "y"} {
		if v := target.Get(k); (k == "selector" && isStr(v)) || (k != "selector" && isNum(v)) {
			args.Set(k, v)
		}
	}
	r, nav, err := b.navCall("page/click", args, tabID, "rinka: fail-closed（クリックできません）")
	if err != nil {
		return nil, err
	}
	el, _ := r.Get("element").(string)
	return nav.Set("element", el), nil
}

func (b *AddonBackend) PageFill(tabID float64, fields []any, sudoFill bool, sudoURLs []string) (*Object, error) {
	urls := make([]any, len(sudoURLs))
	for i, u := range sudoURLs {
		urls[i] = u
	}
	r, err := b.call("page/fill", obj("tabId", tabID, "fields", fields, "sudoFill", sudoFill, "sudoFillUrls", urls), "rinka: fail-closed（フォームに入力できません）")
	if err != nil {
		return nil, err
	}
	results, err := filterAll(r.Get("fields"), isFillFieldResult, "rinka: fail-closed（fill結果の応答形が不正です）", "rinka: fail-closed（fill結果が不正です）")
	if err != nil {
		return nil, err
	}
	nav, err := operationNavigation(r, tabID)
	if err != nil {
		return nil, err
	}
	return nav.Set("fields", results), nil
}

func (b *AddonBackend) PageScroll(tabID float64, direction string, amount float64) (*Object, error) {
	r, nav, err := b.navCall("page/scroll", obj("tabId", tabID, "direction", direction, "amount", amount), tabID, "rinka: fail-closed（スクロールできません）")
	if err != nil {
		return nil, err
	}
	y, _ := r.Get("scrollY").(float64)
	return nav.Set("scrollY", y), nil
}

func (b *AddonBackend) PageKey(tabID float64, key string, times float64) (*Object, error) {
	r, err := b.call("page/key", obj("tabId", tabID, "key", key, "times", times), "rinka: fail-closed（キーを合成できません）")
	if err != nil {
		return nil, err
	}
	if r.Get("key") != any(key) || !jsonv.StrictEqual(r.Get("times"), times) {
		return nil, fail("rinka: fail-closed（page_keyの応答が要求と一致しません）")
	}
	nav, err := operationNavigation(r, tabID)
	if err != nil {
		return nil, err
	}
	return nav.Set("key", key).Set("times", times), nil
}
