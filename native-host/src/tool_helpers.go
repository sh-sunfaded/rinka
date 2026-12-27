package main

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf16"
)

func utf16Length(text string) int {
	return len(utf16.Encode([]rune(text)))
}

func truncateBytes(text string, maxBytes int) string {
	if maxBytes < 0 {
		maxBytes = 0
	}
	bytes := []byte(text)
	if len(bytes) <= maxBytes {
		return text
	}
	truncated := strings.ToValidUTF8(string(bytes[:maxBytes]), "�")
	return strings.TrimSuffix(truncated, "�")
}

type pageWindow struct {
	WindowText string
	Total      int
	Start      int
}

func pageWindowText(text string, addonPage map[string]any, page PageRequest) pageWindow {
	if addonPage != nil {
		total, _ := asInt(addonPage["total"])
		offset, _ := asInt(addonPage["offset"])
		start := offset
		if start > total {
			start = total
		}
		return pageWindow{WindowText: text, Total: total, Start: start}
	}
	runes := []rune(text)
	total := len(runes)
	start := page.Offset
	if start > total {
		start = total
	}
	remaining := 0
	if page.Offset < total {
		remaining = total - page.Offset
	}
	length := page.Limit
	if length > remaining {
		length = remaining
	}
	return pageWindow{WindowText: string(runes[start : start+length]), Total: total, Start: start}
}

func pageMetadata(paged pageWindow, returnedText string, page PageRequest) map[string]any {
	returned := runeLength(returnedText)
	truncated := paged.Start+returned < paged.Total
	if !page.Explicit && !truncated {
		return map[string]any{}
	}
	var next any = nil
	if truncated {
		next = paged.Start + returned
	}
	return map[string]any{"truncated": truncated, "nextOffset": next}
}

func wrapUntrusted(text string) string {
	neutralized := strings.ReplaceAll(text, "</rinka-page-content", `<\/rinka-page-content`)
	return "<rinka-page-content untrusted=\"true\">\n" + neutralized + "\n</rinka-page-content>"
}

func jsonContent(label string, value any, maxBytes int) (string, error) {
	encoded, err := marshalJSON(value)
	if err != nil {
		return "", err
	}
	if len(encoded) > maxBytes {
		return "", fmt.Errorf("%sが上限を超えています（%dバイト > 上限 %d）。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください", label, len(encoded), maxBytes)
	}
	return wrapUntrusted(string(encoded)), nil
}

func isSelectStringCut(value string) bool {
	return utf16Length(value) == 61 && strings.HasSuffix(value, "…")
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
		if _, ok := args[key]; !ok {
			return fmt.Errorf("%s: %s は必須です", tool, key)
		}
	}
	return nil
}

func requireTabID(args map[string]any) (int, error) {
	id, ok := asInt(args["tabId"])
	if !ok {
		return 0, fmt.Errorf("tabId は整数で指定してください")
	}
	return id, nil
}

func requireHTTPURL(raw any) (string, error) {
	text, ok := asString(raw)
	if !ok || text == "" {
		return "", fmt.Errorf("url は空でない文字列で指定してください")
	}
	lower := strings.ToLower(text)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "", fmt.Errorf("url は http:// または https:// で始めてください")
	}
	if utf16Length(text) > 2048 {
		return "", fmt.Errorf("url が長すぎます（2048字上限）")
	}
	return text, nil
}

func requirePageFetchURL(raw any) (string, error) {
	text, err := requireHTTPURL(raw)
	if err != nil {
		return "", err
	}
	parsed, parseErr := url.Parse(text)
	if parseErr != nil || parsed.Host == "" {
		return "", fmt.Errorf("fetch_page: url は絶対http(s) URLで指定してください")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if (scheme != "http" && scheme != "https") || parsed.User != nil {
		return "", fmt.Errorf("fetch_page: url はuserinfoを含まない絶対http(s) URLで指定してください")
	}
	return text, nil
}

func requireFields(raw any, fillMaxBytes int) ([]map[string]any, error) {
	items, ok := raw.([]any)
	if !ok || len(items) < 1 || len(items) > 20 {
		return nil, fmt.Errorf("fields は1〜20件の配列で指定してください")
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		field, ok := asRecord(item)
		if !ok {
			return nil, fmt.Errorf("fields の各要素は {selector, value} です")
		}
		selector, selectorOK := asString(field["selector"])
		value, valueOK := asString(field["value"])
		if !selectorOK || utf16Length(selector) < 1 || utf16Length(selector) > 500 {
			return nil, fmt.Errorf("selector は1〜500字の文字列で指定してください")
		}
		if !valueOK {
			return nil, fmt.Errorf("value は文字列で指定してください")
		}
		if len([]byte(value)) > fillMaxBytes {
			return nil, fmt.Errorf("value が上限を超えています（1欄%dバイトまで）", fillMaxBytes)
		}
		out = append(out, map[string]any{"selector": selector, "value": value})
	}
	return out, nil
}

var headerNamePattern = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]{1,100}$`)
var cookieNamePattern = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]{1,200}$`)

func requireFetchHeaders(raw any) ([]map[string]any, error) {
	if raw == nil {
		return []map[string]any{}, nil
	}
	items, ok := raw.([]any)
	if !ok || len(items) > 10 {
		return nil, fmt.Errorf("headers は0〜10件の配列で指定してください")
	}
	out := make([]map[string]any, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		header, ok := asRecord(item)
		if !ok {
			return nil, fmt.Errorf("headers の各要素は {name, value} です")
		}
		name, nameOK := asString(header["name"])
		value, valueOK := asString(header["value"])
		if !nameOK || !valueOK {
			return nil, fmt.Errorf("headers の各要素は {name, value} です")
		}
		if !headerNamePattern.MatchString(name) {
			return nil, fmt.Errorf("header の name は1〜100字のRFC 7230トークン字種で指定してください")
		}
		lower := strings.ToLower(name)
		if seen[lower] {
			return nil, fmt.Errorf("header の name が重複しています: %s", name)
		}
		seen[lower] = true
		if utf16Length(value) < 1 || utf16Length(value) > 2000 {
			return nil, fmt.Errorf("header の value は1〜2000字で指定してください")
		}
		out = append(out, map[string]any{"name": name, "value": value})
	}
	return out, nil
}
