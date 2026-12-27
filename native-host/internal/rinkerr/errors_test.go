package rinkerr

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestClipRawCauseUsesCodePoints(t *testing.T) {
	raw := strings.Repeat("😀", 501)
	got := ClipRawCause(raw)
	if utf8.RuneCountInString(got) != 500 || !utf8.ValidString(got) {
		t.Fatalf("clipped length=%d", utf8.RuneCountInString(got))
	}
}

func TestStructuredErrorRoundTrip(t *testing.T) {
	err := New(TabNotLoaded, "cause", "custom message")
	payload := ToStructured(err)
	if payload == nil || payload.Code != TabNotLoaded || payload.Message != "custom message" || payload.RawCause != "cause" {
		t.Fatalf("payload=%+v", payload)
	}
	if ToStructured(errors.New("not an error")) != nil {
		t.Fatal("ordinary error gained structured content")
	}
}

func TestFromAddonErrorFallsBackForUnknownCode(t *testing.T) {
	err := FromAddon("addon failed", "UNKNOWN", "secret")
	if ToStructured(err) != nil || err.Error() != "addon failed" {
		t.Fatalf("unexpected fallback: %#v", err)
	}
	structured := FromAddon("addon failed", string(FetchFailed), "cause")
	if ToStructured(structured) == nil {
		t.Fatal("known code was not restored")
	}
}
