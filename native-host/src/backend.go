package main

import (
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"time"
)

const backendCallTimeout = 15 * time.Second

// Backend is the Firefox add-on transport. Call returns an untrusted response record.
type Backend interface {
	GetMode() string
	GetCapabilities() []string
	GetStorageAreas() []string
	Call(cmd string, args map[string]any, failClosed string) (map[string]any, error)
}

type backendResponse struct {
	result map[string]any
	err    error
}

type AddonBackend struct {
	mu           sync.Mutex
	idSeq        int
	mode         string
	capabilities []string
	storageAreas []string
	pending      map[int]chan backendResponse
	send         func(map[string]any) error
}

func newAddonBackend(send func(map[string]any) error) *AddonBackend {
	return &AddonBackend{mode: "read", capabilities: []string{}, storageAreas: []string{}, pending: map[int]chan backendResponse{}, send: send}
}

func (backend *AddonBackend) GetMode() string {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return backend.mode
}

func (backend *AddonBackend) GetCapabilities() []string {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return append([]string(nil), backend.capabilities...)
}

func (backend *AddonBackend) GetStorageAreas() []string {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return append([]string(nil), backend.storageAreas...)
}

func (backend *AddonBackend) Call(cmd string, args map[string]any, failClosed string) (map[string]any, error) {
	backend.mu.Lock()
	backend.idSeq++
	id := backend.idSeq
	responseChannel := make(chan backendResponse, 1)
	backend.pending[id] = responseChannel
	backend.mu.Unlock()
	request := map[string]any{"t": "req", "id": id, "cmd": cmd, "args": args}
	if err := backend.send(request); err != nil {
		backend.mu.Lock()
		delete(backend.pending, id)
		backend.mu.Unlock()
		return nil, makeError("NATIVE_HOST_UNAVAILABLE", fmt.Sprintf("rinka: アドオンへの送信に失敗: %v", err), "")
	}
	timer := time.NewTimer(backendCallTimeout)
	defer timer.Stop()
	select {
	case response := <-responseChannel:
		return response.result, response.err
	case <-timer.C:
		backend.mu.Lock()
		delete(backend.pending, id)
		backend.mu.Unlock()
		return nil, makeError("NATIVE_HOST_UNAVAILABLE", failClosed, "")
	}
}

func (backend *AddonBackend) onMessage(value any) {
	message, ok := asRecord(value)
	if !ok {
		return
	}
	kind, _ := asString(message["t"])
	switch kind {
	case "capabilities":
		capabilities := normalizeCapabilities(message["dataCollection"])
		areas := normalizeStorageAreas(message["storageAreas"])
		backend.mu.Lock()
		backend.capabilities = capabilities
		backend.storageAreas = areas
		backend.mu.Unlock()
	case "mode":
		mode := "read"
		if stringEquals(message["v"], "write") {
			mode = "write"
		}
		backend.mu.Lock()
		backend.mode = mode
		backend.mu.Unlock()
	case "resp":
		id, ok := asInt(message["id"])
		if !ok {
			return
		}
		backend.mu.Lock()
		channel := backend.pending[id]
		delete(backend.pending, id)
		backend.mu.Unlock()
		if channel == nil {
			return
		}
		if message["ok"] != true {
			channel <- backendResponse{err: fromAddonError(message["error"], message["errorCode"], message["rawCause"])}
			return
		}
		result, ok := asRecord(message["result"])
		if !ok {
			result = map[string]any{}
		}
		channel <- backendResponse{result: result}
	}
}

func pagingFields(args map[string]any, page *PageRequest) map[string]any {
	out := mergeRecords(map[string]any{}, args)
	if page != nil {
		out["offset"] = page.Offset
		out["limit"] = page.Limit
	}
	return out
}

func addonPage(record map[string]any, page *PageRequest, text string) (map[string]any, error) {
	value, present := record["page"]
	if page == nil {
		if present {
			return nil, fmt.Errorf("rinka: fail-closed（paging要求のない応答にpage metadataがあります）")
		}
		return nil, nil
	}
	if !present {
		return nil, nil
	}
	return requireAddonPage(value, *page, text)
}

func validHistoryRow(value any) bool {
	row, ok := asRecord(value)
	if !ok {
		return false
	}
	_, urlOK := asString(row["url"])
	_, titleOK := asString(row["title"])
	_, countOK := asNumber(row["visitCount"])
	lastVisit, exists := row["lastVisit"]
	_, lastString := asString(lastVisit)
	return urlOK && titleOK && countOK && exists && (lastVisit == nil || lastString)
}

func validSelectOption(value any) bool {
	option, ok := asRecord(value)
	if !ok {
		return false
	}
	_, valueOK := asString(option["value"])
	_, textOK := asString(option["text"])
	_, selectedOK := asBool(option["selected"])
	return valueOK && textOK && selectedOK
}

func validSelectInfo(value any) bool {
	selectInfo, ok := asRecord(value)
	if !ok {
		return false
	}
	_, indexOK := asNumber(selectInfo["index"])
	_, idOK := asString(selectInfo["id"])
	_, nameOK := asString(selectInfo["name"])
	_, multipleOK := asBool(selectInfo["multiple"])
	_, countOK := asNumber(selectInfo["optionCount"])
	options, ok := selectInfo["options"].([]any)
	if !indexOK || !idOK || !nameOK || !multipleOK || !countOK || !ok {
		return false
	}
	for _, option := range options {
		if !validSelectOption(option) {
			return false
		}
	}
	return true
}

func validNullableString(record map[string]any, key string) bool {
	value, exists := record[key]
	if !exists {
		return false
	}
	_, ok := asString(value)
	return value == nil || ok
}

func validProbeElement(value any) bool {
	element, ok := asRecord(value)
	if !ok {
		return false
	}
	_, indexOK := asNumber(element["index"])
	_, tagOK := asString(element["tag"])
	_, idOK := asString(element["id"])
	_, textOK := asString(element["text"])
	_, visibleOK := asBool(element["visible"])
	classes, classesOK := element["classes"].([]any)
	if !indexOK || !tagOK || !idOK || !textOK || !visibleOK || !classesOK || !validNullableString(element, "href") || !validNullableString(element, "src") || !validNullableString(element, "value") {
		return false
	}
	for _, class := range classes {
		if _, ok := asString(class); !ok {
			return false
		}
	}
	rect, rectOK := asRecord(element["rect"])
	center, centerOK := asRecord(element["center"])
	if !rectOK || !centerOK {
		return false
	}
	for _, key := range []string{"x", "y", "w", "h"} {
		if _, ok := asNumber(rect[key]); !ok {
			return false
		}
	}
	for _, key := range []string{"x", "y"} {
		if _, ok := asNumber(center[key]); !ok {
			return false
		}
	}
	return true
}

func validTableInfo(value any) bool {
	table, ok := asRecord(value)
	if !ok {
		return false
	}
	_, indexOK := asNumber(table["index"])
	_, idOK := asString(table["id"])
	_, countOK := asNumber(table["rowCount"])
	headers, headersOK := table["headers"].([]any)
	rows, rowsOK := table["rows"].([]any)
	if !indexOK || !idOK || !countOK || !headersOK || !rowsOK {
		return false
	}
	for _, header := range headers {
		if _, ok := asString(header); !ok {
			return false
		}
	}
	for _, rawRow := range rows {
		row, ok := rawRow.([]any)
		if !ok {
			return false
		}
		for _, cell := range row {
			if _, ok := asString(cell); !ok {
				return false
			}
		}
	}
	return true
}

func validFillFieldResult(value any) bool {
	field, ok := asRecord(value)
	if !ok {
		return false
	}
	_, selectorOK := asString(field["selector"])
	_, lengthOK := asNumber(field["valueLength"])
	return selectorOK && lengthOK
}

func validateArrayField(record map[string]any, key string, validator func(any) bool) bool {
	items, ok := record[key].([]any)
	if !ok {
		return false
	}
	for _, item := range items {
		if !validator(item) {
			return false
		}
	}
	return true
}

func pageRequestOrigin(raw any) (string, bool) {
	text, ok := asString(raw)
	if !ok {
		return "", false
	}
	parsed, err := url.Parse(text)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host := parsed.Host
	if (scheme == "https" && parsed.Port() == "443") || (scheme == "http" && parsed.Port() == "80") {
		host = parsed.Hostname()
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
	}
	return scheme + "://" + host, true
}

func responseTabID(args map[string]any) int {
	id, _ := asInt(args["tabId"])
	return id
}

// callBackend performs the add-on call and validates every response before tools use it.
func callBackend(backend Backend, cmd string, args map[string]any, failClosed string, page *PageRequest) (map[string]any, error) {
	if cmd == "storage/get" {
		area, _ := asString(args["area"])
		database, hasDatabase := args["database"]
		store, hasStore := args["store"]
		if area == "indexeddb" {
			databaseText, databaseOK := asString(database)
			storeText, storeOK := asString(store)
			if !hasDatabase || !hasStore || !databaseOK || !storeOK || utf16Length(databaseText) < 1 || utf16Length(databaseText) > 200 || utf16Length(storeText) < 1 || utf16Length(storeText) > 200 {
				return nil, fmt.Errorf("rinka: fail-closed（IndexedDBのdatabase/storeが不正です）")
			}
		} else if hasDatabase || hasStore {
			return nil, fmt.Errorf("rinka: fail-closed（database/storeはIndexedDBだけに指定できます）")
		}
	}
	record, err := backend.Call(cmd, args, failClosed)
	if err != nil {
		return nil, err
	}
	if record == nil {
		return nil, fmt.Errorf("%s", failClosed)
	}
	fail := func() (map[string]any, error) { return nil, fmt.Errorf("%s", failClosed) }
	switch cmd {
	case "tabs/list":
		if !validateArrayField(record, "tabs", isTabInfo) {
			return fail()
		}
		return record, nil
	case "tabs/read":
		if _, err := requireTab(record["tab"]); err != nil {
			return fail()
		}
		text, ok := asString(record["text"])
		if !ok {
			return fail()
		}
		validPage, err := addonPage(record, page, text)
		if err != nil {
			return nil, err
		}
		out := map[string]any{"tab": record["tab"], "text": text}
		if stringEquals(record["via"], "fetch") {
			out["via"] = "fetch"
		}
		if validPage != nil {
			out["page"] = validPage
		}
		return out, nil
	case "tabs/capture":
		if !isTabInfo(record["tab"]) {
			return fail()
		}
		encoded, ok := asString(record["base64"])
		if !ok || encoded == "" {
			return fail()
		}
		return map[string]any{"tab": record["tab"], "base64": encoded}, nil
	case "history/search":
		if !validateArrayField(record, "rows", validHistoryRow) {
			return fail()
		}
		return record, nil
	case "selects/list":
		if !isTabInfo(record["tab"]) || !validateArrayField(record, "selects", validSelectInfo) {
			return fail()
		}
		return record, nil
	case "probe/list":
		if !isTabInfo(record["tab"]) {
			return fail()
		}
		if _, ok := asNumber(record["total"]); !ok || !validateArrayField(record, "elements", validProbeElement) {
			return fail()
		}
		return record, nil
	case "tables/list":
		if !isTabInfo(record["tab"]) || !validateArrayField(record, "tables", validTableInfo) {
			return fail()
		}
		return record, nil
	case "tabs/wait":
		if !isTabInfo(record["tab"]) {
			return fail()
		}
		matched, exists := record["matched"]
		matchedText, matchedString := asString(matched)
		if !exists || (matched != nil && (!matchedString || (matchedText != "url" && matchedText != "text"))) {
			return fail()
		}
		if _, ok := asNumber(record["elapsedMs"]); !ok {
			return fail()
		}
		return record, nil
	case "net/fetch":
		body, bodyOK := asString(record["body"])
		if _, ok := asNumber(record["status"]); !ok {
			return fail()
		}
		if _, ok := asBool(record["ok"]); !ok || !bodyOK {
			return fail()
		}
		if _, ok := asString(record["contentType"]); !ok {
			return fail()
		}
		validPage, err := addonPage(record, page, body)
		if err != nil {
			return nil, err
		}
		if validPage != nil {
			record["page"] = validPage
		}
		return record, nil
	case "page/fetch":
		tab, tabErr := requireTab(record["tab"])
		id := responseTabID(args)
		tabIDValue, tabIDOK := tabID(tab)
		if tabErr != nil || !tabIDOK || tabIDValue != id || !reflect.DeepEqual(record["url"], args["url"]) || !reflect.DeepEqual(record["method"], args["method"]) {
			return fail()
		}
		requestOrigin, ok := pageRequestOrigin(args["url"])
		responseOrigin, responseOK := pageRequestOrigin(record["responseUrl"])
		tabOrigin, tabOriginOK := pageRequestOrigin(tab["url"])
		urlOrigin, urlOriginOK := pageRequestOrigin(record["url"])
		if !ok || !responseOK || !tabOriginOK || !urlOriginOK || responseOrigin != requestOrigin || tabOrigin != requestOrigin || urlOrigin != requestOrigin {
			return fail()
		}
		status, statusOK := asInt(record["status"])
		body, bodyOK := asString(record["body"])
		if !statusOK || status < 100 || status > 599 || !bodyOK {
			return fail()
		}
		if _, ok := asBool(record["ok"]); !ok {
			return fail()
		}
		if _, ok := asString(record["contentType"]); !ok {
			return fail()
		}
		validPage, err := addonPage(record, page, body)
		if err != nil {
			return nil, err
		}
		if validPage != nil {
			record["page"] = validPage
		}
		return record, nil
	case "storage/get":
		tab, tabErr := requireTab(record["tab"])
		id, idOK := tabID(tab)
		value, valueExists := record["value"]
		_, valueString := asString(value)
		exists, existsOK := asBool(record["exists"])
		truncated, truncatedOK := asBool(record["truncated"])
		area := args["area"]
		locatorMismatch := false
		if area == "indexeddb" {
			locatorMismatch = !reflect.DeepEqual(record["database"], args["database"]) || !reflect.DeepEqual(record["store"], args["store"])
		} else {
			_, hasDatabase := record["database"]
			_, hasStore := record["store"]
			locatorMismatch = hasDatabase || hasStore
		}
		if tabErr != nil || !idOK || id != responseTabID(args) || !reflect.DeepEqual(record["key"], args["key"]) || !reflect.DeepEqual(record["area"], area) || locatorMismatch || !valueExists || (!valueString && value != nil) || !existsOK || !truncatedOK {
			return fail()
		}
		if (!exists && (value != nil || truncated)) || (exists && !valueString) {
			return fail()
		}
		text := ""
		if valueString {
			text, _ = asString(value)
		}
		validPage, err := addonPage(record, page, text)
		if err != nil {
			return nil, err
		}
		if validPage != nil {
			pageTruncated, _ := asBool(validPage["truncated"])
			if pageTruncated != truncated {
				return fail()
			}
			record["page"] = validPage
		}
		return record, nil
	case "tabs/open", "tabs/close", "tabs/activate":
		if !isTabInfo(record["tab"]) {
			return fail()
		}
		return record, nil
	case "tabs/navigate", "tabs/reload", "tabs/back", "tabs/forward":
		return operationNavigation(record, responseTabID(args))
	case "page/click":
		navigation, err := operationNavigation(record, responseTabID(args))
		if err != nil {
			return nil, err
		}
		element, ok := asString(record["element"])
		if !ok {
			element = ""
		}
		navigation["element"] = element
		return navigation, nil
	case "page/fill":
		navigation, err := operationNavigation(record, responseTabID(args))
		if err != nil {
			return nil, err
		}
		if !validateArrayField(record, "fields", validFillFieldResult) {
			return fail()
		}
		navigation["fields"] = record["fields"]
		return navigation, nil
	case "page/scroll":
		navigation, err := operationNavigation(record, responseTabID(args))
		if err != nil {
			return nil, err
		}
		scrollY, ok := asNumber(record["scrollY"])
		if !ok {
			scrollY = 0
		}
		navigation["scrollY"] = scrollY
		return navigation, nil
	case "page/key":
		left, leftOK := asInt(record["times"])
		right, rightOK := asInt(args["times"])
		if !reflect.DeepEqual(record["key"], args["key"]) || !leftOK || !rightOK || left != right {
			return fail()
		}
		return operationNavigation(record, responseTabID(args))
	default:
		return fail()
	}
}
