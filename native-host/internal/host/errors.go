package host

import (
	"errors"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// ErrorCodes are the structured error codes shared with extension/errors.js.
var ErrorCodes = []string{
	"TAB_NOT_LOADED",
	"VIEWER_UNSUPPORTED",
	"HOST_PERMISSION_DENIED",
	"INJECTION_FAILED",
	"FETCH_FAILED",
	"NATIVE_HOST_UNAVAILABLE",
}

// ErrorMessages are the user-facing messages per code (identical to the addon's).
var ErrorMessages = map[string]string{
	"TAB_NOT_LOADED":          "タブの読み込みが完了していません。読み込み完了後に再実行してください",
	"VIEWER_UNSUPPORTED":      "このタブはFirefoxの内蔵viewer（JSON/PDFなど）のため、このページ内操作には対応していません",
	"HOST_PERMISSION_DENIED":  "このサイトへのアクセス権限が未許可です。about:addons → rinka → 「権限」で「すべてのウェブサイトのデータへのアクセス」を許可してください",
	"INJECTION_FAILED":        "ページ内への注入に失敗しました。タブの状態を確認して再実行してください",
	"FETCH_FAILED":            "fetchによる取得に失敗しました。ネットワーク・DNS・オフライン・対象URLの到達性を確認してください",
	"NATIVE_HOST_UNAVAILABLE": "native hostに接続できません。native hostの登録、Node、rinkaがONであることを確認してください",
}

// StructuredError carries a code and a short raw cause next to the message.
type StructuredError struct {
	Code     string
	Message  string
	RawCause string
}

func (e *StructuredError) Error() string { return e.Message }

// CategoryError carries a sanitized local error category. Its cause is never serialized.
type CategoryError struct {
	code    string
	message string
	cause   error
}

func (e *CategoryError) Error() string { return e.message }
func (e *CategoryError) Unwrap() error { return e.cause }

var categoryErrorMessages = map[string]string{
	"MACRO_WRITE_REQUIRED": WriteGuide,
	"MACRO_ADMIN_DENIED":   MacroAdminGuide,
	"MACRO_INVALID":        "rinka: macro の名前またはstepが不正です",
	"MACRO_STORE_LOCK":     "rinka: macro 保存先のロックを取得できません",
	"MACRO_STORE_READ":     "rinka: macro 保存ファイルを読み込めません",
	"MACRO_STORE_WRITE":    "rinka: macro 保存ファイルへ書き込めません",
}

func categorizeMacro(code string, cause error) error {
	return &CategoryError{code: code, message: categoryErrorMessages[code], cause: cause}
}

// IsErrorCode reports a known code.
func IsErrorCode(v any) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	for _, c := range ErrorCodes {
		if c == s {
			return true
		}
	}
	return false
}

// ClipRawCause keeps the first 500 code points of String(v).
func ClipRawCause(v any) string {
	if v == nil || jsonv.IsUndefined(v) {
		return ""
	}
	cps := jsonv.CodePoints(jsonv.ToString(v))
	if len(cps) > 500 {
		cps = cps[:500]
	}
	return strings.Join(cps, "")
}

// MakeError builds a structured error; message defaults to the code's message.
func MakeError(code string, rawCause any, message ...string) *StructuredError {
	msg := ErrorMessages[code]
	if len(message) > 0 {
		msg = message[0]
	}
	return &StructuredError{Code: code, Message: msg, RawCause: ClipRawCause(rawCause)}
}

// FromAddonError restores an addon error; an unknown code degrades to a plain error.
func FromAddonError(message, code, rawCause any) error {
	text, ok := message.(string)
	if !ok || text == "" {
		text = "アドオンがエラーを返しました（詳細なし）"
	}
	if !IsErrorCode(code) {
		return plainError(text)
	}
	raw := any(text)
	if s, ok := rawCause.(string); ok {
		raw = s
	}
	return MakeError(code.(string), raw, text)
}

// ToStructuredError returns the MCP payload, or nil for plain errors.
func ToStructuredError(err error) *jsonv.Object {
	var ce *CategoryError
	if errors.As(err, &ce) {
		return jsonv.O("code", ce.code, "message", ce.message)
	}
	se, ok := err.(*StructuredError)
	if !ok {
		return nil
	}
	return jsonv.O("code", se.Code, "message", se.Message, "rawCause", ClipRawCause(se.RawCause))
}

type plainError string

func (e plainError) Error() string { return string(e) }

// fail is the Go form of `throw new Error(message)`.
func fail(message string) error { return plainError(message) }
