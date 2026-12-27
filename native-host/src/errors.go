package main

import (
	"errors"
	"fmt"
)

type StructuredError struct {
	Code     string
	Message  string
	RawCause string
}

func (err *StructuredError) Error() string { return err.Message }

var errorMessages = map[string]string{
	"TAB_NOT_LOADED":          "タブの読み込みが完了していません。読み込み完了後に再実行してください",
	"VIEWER_UNSUPPORTED":      "このタブはFirefoxの内蔵viewer（JSON/PDFなど）のため、このページ内操作には対応していません",
	"HOST_PERMISSION_DENIED":  "このサイトへのアクセス権限が未許可です。about:addons → rinka → 「権限」で「すべてのウェブサイトのデータへのアクセス」を許可してください",
	"INJECTION_FAILED":        "ページ内への注入に失敗しました。タブの状態を確認して再実行してください",
	"FETCH_FAILED":            "fetchによる取得に失敗しました。ネットワーク・DNS・オフライン・対象URLの到達性を確認してください",
	"NATIVE_HOST_UNAVAILABLE": "native hostに接続できません。native hostの登録、rinkaホストとrinkaがONであることを確認してください",
}

func isErrorCode(value string) bool {
	_, ok := errorMessages[value]
	return ok
}

func clipRawCause(value any) string {
	if value == nil {
		return ""
	}
	text := fmt.Sprint(value)
	runes := []rune(text)
	if len(runes) > 500 {
		return string(runes[:500])
	}
	return text
}

func makeError(code string, rawCause any, message string) error {
	if message == "" {
		message = errorMessages[code]
	}
	return &StructuredError{Code: code, Message: message, RawCause: clipRawCause(rawCause)}
}

func fromAddonError(message, code, rawCause any) error {
	text, ok := asString(message)
	if !ok || text == "" {
		text = "アドオンがエラーを返しました（詳細なし）"
	}
	codeText, ok := asString(code)
	if !ok || !isErrorCode(codeText) {
		return errors.New(text)
	}
	cause := rawCause
	if _, ok := asString(cause); !ok {
		cause = text
	}
	return makeError(codeText, cause, text)
}

func toStructuredError(err error) *StructuredError {
	var structured *StructuredError
	if !errors.As(err, &structured) || !isErrorCode(structured.Code) {
		return nil
	}
	copy := *structured
	copy.RawCause = clipRawCause(copy.RawCause)
	return &copy
}
