package host

import (
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

func truncateBytes(s string, maxBytes int) string {
	b := jsonv.EncodeUTF8(s)
	if len(b) <= maxBytes {
		return s
	}
	return strings.TrimSuffix(jsonv.DecodeUTF8(b[:maxBytes]), "\uFFFD")
}

type pagedText struct {
	windowText   string
	total, start float64
}

func pageWindowText(text string, addonPage *Object, page PageRequest) pagedText {
	if addonPage != nil {
		total := num(addonPage.Get("total"))
		return pagedText{text, total, min(num(addonPage.Get("offset")), total)}
	}
	cps := jsonv.CodePoints(text)
	total := float64(len(cps))
	start := min(page.Offset, total)
	remaining := 0.0
	if page.Offset < total {
		remaining = total - page.Offset
	}
	length := min(page.Limit, remaining)
	return pagedText{strings.Join(cps[int(start):int(start+length)], ""), total, start}
}

func pageMetadata(p pagedText, returned string, page PageRequest) *Object {
	n := float64(jsonv.CodePointLen(returned))
	truncated := p.start+n < p.total
	var next any
	if truncated {
		next = p.start + n
	}
	if page.Explicit || truncated {
		return obj("truncated", truncated, "nextOffset", next)
	}
	return obj()
}

// WrapUntrusted marks page-derived text as untrusted data and neutralizes the closing tag.
func WrapUntrusted(text string) string {
	neutralized := strings.ReplaceAll(text, "</rinka-page-content", `<\/rinka-page-content`)
	return "<rinka-page-content untrusted=\"true\">\n" + neutralized + "\n</rinka-page-content>"
}

func jsonContent(label string, value any, maxBytes int) (string, error) {
	j := jsonv.MustStringify(value)
	n := jsonv.ByteLength(j)
	if n > maxBytes {
		return "", fail(label + "が上限を超えています（" + itoa(n) + "バイト > 上限 " + itoa(maxBytes) + "）。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください")
	}
	return WrapUntrusted(j), nil
}

func itoa(n int) string { return fmtNum(float64(n)) }

func isSelectStringCut(v string) bool {
	return jsonv.UTF16Len(v) == 61 && strings.HasSuffix(v, "…")
}

func requireExactArgs(tool string, args *Object, allowed, required []string) error {
	for _, k := range args.Keys() {
		if !contains(allowed, k) {
			return fail(tool + ": 未知の引数は受付けません: " + k)
		}
	}
	for _, k := range required {
		if !args.Has(k) {
			return fail(tool + ": " + k + " は必須です")
		}
	}
	return nil
}

func requireTabID(args *Object) (float64, error) {
	v := args.Get("tabId")
	if !jsonv.IsInteger(v) {
		return 0, fail("tabId は整数で指定してください")
	}
	return v.(float64), nil
}

func requireHTTPURL(raw any) (string, error) {
	s, ok := raw.(string)
	if !ok || s == "" {
		return "", fail("url は空でない文字列で指定してください")
	}
	l := strings.ToLower(s[:min(len(s), 8)])
	if !strings.HasPrefix(l, "http://") && !strings.HasPrefix(l, "https://") {
		return "", fail("url は http:// または https:// で始めてください")
	}
	if jsonv.UTF16Len(s) > 2048 {
		return "", fail("url が長すぎます（2048字上限）")
	}
	return s, nil
}

func requirePageFetchURL(raw any) (string, error) {
	s, err := requireHTTPURL(raw)
	if err != nil {
		return "", err
	}
	u, ok := parseURL(s)
	if !ok {
		return "", fail("fetch_page: url は絶対http(s) URLで指定してください")
	}
	if (u.Protocol != "https:" && u.Protocol != "http:") || u.Username != "" || u.Password != "" {
		return "", fail("fetch_page: url はuserinfoを含まない絶対http(s) URLで指定してください")
	}
	return s, nil
}

func strLenIn(v any, lo, hi int) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	n := jsonv.UTF16Len(s)
	return n >= lo && n <= hi
}

func requireFields(raw any, fillMaxBytes int) ([]any, error) {
	arr, ok := raw.([]any)
	if !ok || len(arr) < 1 || len(arr) > 20 {
		return nil, fail("fields は1〜20件の配列で指定してください")
	}
	out := []any{}
	for _, f := range arr {
		o, ok := jsonv.IsRecord(f)
		if !ok {
			return nil, fail("fields の各要素は {selector, value} です")
		}
		if !strLenIn(o.Get("selector"), 1, 500) {
			return nil, fail("selector は1〜500字の文字列で指定してください")
		}
		value, ok := o.Get("value").(string)
		if !ok {
			return nil, fail("value は文字列で指定してください")
		}
		if jsonv.ByteLength(value) > fillMaxBytes {
			return nil, fail("value が上限を超えています（1欄" + itoa(fillMaxBytes) + "バイトまで）")
		}
		out = append(out, obj("selector", o.Get("selector"), "value", value))
	}
	return out, nil
}

func isTokenName(s string, maxLen int) bool {
	if s == "" || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || strings.IndexByte("!#$%&'*+.^_`|~-", c) >= 0) {
			return false
		}
	}
	return true
}

func requireFetchHeaders(raw any) ([]any, error) {
	if raw == nil || jsonv.IsUndefined(raw) {
		return []any{}, nil
	}
	arr, ok := raw.([]any)
	if !ok || len(arr) > 10 {
		return nil, fail("headers は0〜10件の配列で指定してください")
	}
	out := []any{}
	seen := []string{}
	for _, h := range arr {
		o, ok := jsonv.IsRecord(h)
		name, nameOK := o.Get("name").(string)
		value, valueOK := o.Get("value").(string)
		if !ok || !nameOK || !valueOK {
			return nil, fail("headers の各要素は {name, value} です")
		}
		if !isTokenName(name, 100) {
			return nil, fail("header の name は1〜100字のRFC 7230トークン字種で指定してください")
		}
		lower := strings.ToLower(name)
		if contains(seen, lower) {
			return nil, fail("header の name が重複しています: " + name)
		}
		seen = append(seen, lower)
		if !strLenIn(value, 1, 2000) {
			return nil, fail("header の value は1〜2000字で指定してください")
		}
		out = append(out, obj("name", name, "value", value))
	}
	return out, nil
}
