package backend

import (
	"testing"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/rinkerr"
)

func TestCallRoundTrip(t *testing.T) {
	var b *AddonBackend
	b = NewAddonBackend(func(request map[string]any) error {
		go b.OnMessage(map[string]any{"t": "resp", "id": request["id"], "ok": true, "result": map[string]any{"tabs": []any{}}})
		return nil
	}, time.Second)
	got, err := b.Call("tabs/list", map[string]any{}, "failed")
	if err != nil || got["tabs"] == nil {
		t.Fatalf("result=%v err=%v", got, err)
	}
}

func TestModeAndConsentNotifications(t *testing.T) {
	b := NewAddonBackend(func(map[string]any) error { return nil })
	if b.GetMode() != "read" || len(b.GetCapabilities()) != 0 || len(b.GetStorageAreas()) != 0 {
		t.Fatal("initial state was not fail-closed")
	}
	b.OnMessage(map[string]any{"t": "mode", "v": "write"})
	b.OnMessage(map[string]any{"t": "capabilities", "dataCollection": []any{"authenticationInfo", "authenticationInfo", "unknown"}, "storageAreas": []any{"local", "indexeddb"}})
	if b.GetMode() != "write" || len(b.GetCapabilities()) != 1 || len(b.GetStorageAreas()) != 2 {
		t.Fatalf("notifications not applied: mode=%s caps=%v areas=%v", b.GetMode(), b.GetCapabilities(), b.GetStorageAreas())
	}
	b.OnMessage(map[string]any{"t": "capabilities", "dataCollection": "invalid", "storageAreas": nil})
	if len(b.GetCapabilities()) != 0 || len(b.GetStorageAreas()) != 0 {
		t.Fatal("invalid consent notification did not reset to empty")
	}
}

func TestAddonErrorIsRestored(t *testing.T) {
	var b *AddonBackend
	b = NewAddonBackend(func(request map[string]any) error {
		go b.OnMessage(map[string]any{"t": "resp", "id": request["id"], "ok": false, "error": "fetch failed", "errorCode": "FETCH_FAILED", "rawCause": "cause"})
		return nil
	}, time.Second)
	_, err := b.Call("net/fetch", map[string]any{}, "failed")
	if err == nil || rinkerr.ToStructured(err) == nil {
		t.Fatalf("structured error missing: %v", err)
	}
}

func TestCallTimeout(t *testing.T) {
	b := NewAddonBackend(func(map[string]any) error { return nil }, 10*time.Millisecond)
	_, err := b.Call("tabs/list", map[string]any{}, "timeout cause")
	payload := rinkerr.ToStructured(err)
	if payload == nil || payload.Code != rinkerr.NativeHostUnavailable {
		t.Fatalf("timeout error=%v", err)
	}
}

func TestUnknownResponseIDIsIgnored(t *testing.T) {
	b := NewAddonBackend(func(map[string]any) error { return nil })
	b.OnMessage(map[string]any{"t": "resp", "id": float64(999), "ok": true, "result": map[string]any{}})
}
