// Package rinkerr defines errors shared by the add-on and MCP boundaries.
package rinkerr

import (
	"errors"
	"fmt"
	"unicode/utf8"
)

type Code string

const (
	TabNotLoaded          Code = "TAB_NOT_LOADED"
	ViewerUnsupported     Code = "VIEWER_UNSUPPORTED"
	HostPermissionDenied  Code = "HOST_PERMISSION_DENIED"
	InjectionFailed       Code = "INJECTION_FAILED"
	FetchFailed           Code = "FETCH_FAILED"
	NativeHostUnavailable Code = "NATIVE_HOST_UNAVAILABLE"
)

var messages = map[Code]string{
	TabNotLoaded:          "タブの読み込みが完了していません。読み込み完了後に再実行してください",
	ViewerUnsupported:     "このタブはFirefoxの内蔵viewer（JSON/PDFなど）のため、このページ内操作には対応していません",
	HostPermissionDenied:  "このサイトへのアクセス権限が未許可です。about:addons → rinka → 「権限」で「すべてのウェブサイトのデータへのアクセス」を許可してください",
	InjectionFailed:       "ページ内への注入に失敗しました。タブの状態を確認して再実行してください",
	FetchFailed:           "fetchによる取得に失敗しました。ネットワーク・DNS・オフライン・対象URLの到達性を確認してください",
	NativeHostUnavailable: "native hostに接続できません。native hostの登録、rinkaがONであることを確認してください",
}

type Error struct {
	Code     Code
	Message  string
	RawCause string
}

func (e *Error) Error() string { return e.Message }

type Payload struct {
	Code     Code   `json:"code"`
	Message  string `json:"message"`
	RawCause string `json:"rawCause"`
}

func KnownCode(value string) bool {
	_, ok := messages[Code(value)]
	return ok
}

func ClipRawCause(value any) string {
	if value == nil {
		return ""
	}
	text := fmt.Sprint(value)
	if utf8.RuneCountInString(text) <= 500 {
		return text
	}
	runes := []rune(text)
	return string(runes[:500])
}

func New(code Code, raw any, message ...string) *Error {
	text := messages[code]
	if len(message) > 0 && message[0] != "" {
		text = message[0]
	}
	return &Error{Code: code, Message: text, RawCause: ClipRawCause(raw)}
}

func FromAddon(message, code, raw any) error {
	text, ok := message.(string)
	if !ok || text == "" {
		text = "アドオンがエラーを返しました（詳細なし）"
	}
	codeText, ok := code.(string)
	if !ok || !KnownCode(codeText) {
		return errors.New(text)
	}
	rawText, ok := raw.(string)
	if !ok {
		rawText = text
	}
	return New(Code(codeText), rawText, text)
}

func ToStructured(err error) *Payload {
	var structured *Error
	if !errors.As(err, &structured) || structured == nil || !KnownCode(string(structured.Code)) {
		return nil
	}
	return &Payload{Code: structured.Code, Message: structured.Message, RawCause: ClipRawCause(structured.RawCause)}
}
