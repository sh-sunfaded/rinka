package rinkerr

import "errors"

type Code string
const (
	TabNotLoaded Code = "TAB_NOT_LOADED"
	ViewerUnsupported Code = "VIEWER_UNSUPPORTED"
	HostPermissionDenied Code = "HOST_PERMISSION_DENIED"
	InjectionFailed Code = "INJECTION_FAILED"
	FetchFailed Code = "FETCH_FAILED"
	NativeHostUnavailable Code = "NATIVE_HOST_UNAVAILABLE"
)
type Error struct { Code Code; Message string; RawCause string }
func (e *Error) Error() string { return e.Message }
type Payload struct { Code Code `json:"code"`; Message string `json:"message"`; RawCause string `json:"rawCause"` }
func ClipRawCause(any) string { return "" }
func New(code Code, raw any, message ...string) *Error { return &Error{Code: code, Message: string(code)} }
func FromAddon(message, code, raw any) error { return errors.New("not implemented") }
func ToStructured(error) *Payload { return nil }
