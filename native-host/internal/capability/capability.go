// Package capability enforces optional Firefox data-collection consent.
package capability

import "fmt"

type Provider interface {
	GetCapabilities() []string
	GetStorageAreas() []string
}

var capabilityGuide = map[string]string{
	"personallyIdentifyingInfo": "rinka: page_fillは既定OFFです。Firefoxのrinkaオプションで personallyIdentifyingInfo（フォーム入力）を許可してください",
	"authenticationInfo":        "rinka: 認証情報の利用は既定OFFです。Firefoxのrinkaオプションで authenticationInfo（Authorization header・password fill・fetch_page）を許可してください",
}

var storageGuide = map[string]string{
	"local":     "rinka: localStorageの読み取りは既定OFFです。rinkaオプションで localStorage を許可してください",
	"session":   "rinka: sessionStorageの読み取りは既定OFFです。rinkaオプションで sessionStorage を許可してください",
	"cookie":    "rinka: document.cookieの読み取りは既定OFFです。rinkaオプションで cookie を許可してください",
	"indexeddb": "rinka: IndexedDBの読み取りは既定OFFです。rinkaオプションで IndexedDB を許可してください",
}

func normalize(value any, allowed map[string]string) []string {
	var items []any
	switch typed := value.(type) {
	case []any:
		items = typed
	case []string:
		for _, item := range typed {
			items = append(items, item)
		}
	default:
		return []string{}
	}
	out := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		text, ok := item.(string)
		if !ok {
			continue
		}
		if _, known := allowed[text]; known && !seen[text] {
			out = append(out, text)
			seen[text] = true
		}
	}
	return out
}

func NormalizeCapabilities(value any) []string { return normalize(value, capabilityGuide) }
func NormalizeStorageAreas(value any) []string { return normalize(value, storageGuide) }

func RequireCapability(backend interface{ GetCapabilities() []string }, name string) error {
	guide, known := capabilityGuide[name]
	if !known {
		return fmt.Errorf("rinka: 未知のcapabilityです: %s", name)
	}
	for _, granted := range backend.GetCapabilities() {
		if granted == name {
			return nil
		}
	}
	return fmt.Errorf("%s", guide)
}

func RequireStorageArea(backend interface{ GetStorageAreas() []string }, area string) error {
	guide, known := storageGuide[area]
	if !known {
		return fmt.Errorf("rinka: 未知のstorage areaです: %s", area)
	}
	for _, granted := range backend.GetStorageAreas() {
		if granted == area {
			return nil
		}
	}
	return fmt.Errorf("%s", guide)
}
