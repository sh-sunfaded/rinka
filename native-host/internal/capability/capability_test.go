package capability

import (
	"reflect"
	"testing"
)

type provider struct {
	capabilities []string
	areas []string
	calls int
}

func (p *provider) GetCapabilities() []string { p.calls++; return p.capabilities }
func (p *provider) GetStorageAreas() []string { p.calls++; return p.areas }

func TestNormalizeCapabilitiesFailClosed(t *testing.T) {
	got := NormalizeCapabilities([]any{"personallyIdentifyingInfo", "unknown", "personallyIdentifyingInfo", "authenticationInfo"})
	want := []string{"personallyIdentifyingInfo", "authenticationInfo"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got=%v want=%v", got, want)
	}
	if got := NormalizeCapabilities("personallyIdentifyingInfo"); len(got) != 0 {
		t.Fatalf("non-array was accepted: %v", got)
	}
}

func TestRequireCapabilityBeforeUse(t *testing.T) {
	p := &provider{}
	if err := RequireCapability(p, "authenticationInfo"); err == nil || p.calls != 1 {
		t.Fatalf("missing capability was not rejected: err=%v calls=%d", err, p.calls)
	}
	p.capabilities = []string{"authenticationInfo"}
	if err := RequireCapability(p, "authenticationInfo"); err != nil {
		t.Fatal(err)
	}
}

func TestNormalizeAndRequireStorageArea(t *testing.T) {
	got := NormalizeStorageAreas([]any{"local", "local", "indexeddb", "unknown"})
	if !reflect.DeepEqual(got, []string{"local", "indexeddb"}) {
		t.Fatalf("areas=%v", got)
	}
	p := &provider{areas: got}
	if err := RequireStorageArea(p, "local"); err != nil {
		t.Fatal(err)
	}
	if err := RequireStorageArea(p, "cookie"); err == nil {
		t.Fatal("missing storage consent was accepted")
	}
	if err := RequireStorageArea(p, "unknown"); err == nil {
		t.Fatal("unknown storage area was accepted")
	}
}
