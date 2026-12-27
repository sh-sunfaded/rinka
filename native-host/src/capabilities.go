package main

import "fmt"

var capabilityGuide = map[string]string{
	"personallyIdentifyingInfo": "rinka: page_fillは既定OFFです。Firefoxのrinkaオプションで personallyIdentifyingInfo（フォーム入力）を許可してください",
	"authenticationInfo":        "rinka: 認証情報の利用は既定OFFです。Firefoxのrinkaオプションで authenticationInfo（Authorization header・password fill・fetch_page）を許可してください",
}

var storageAreaGuide = map[string]string{
	"local":     "rinka: localStorageの読み取りは既定OFFです。rinkaオプションで localStorage を許可してください",
	"session":   "rinka: sessionStorageの読み取りは既定OFFです。rinkaオプションで sessionStorage を許可してください",
	"cookie":    "rinka: document.cookieの読み取りは既定OFFです。rinkaオプションで cookie を許可してください",
	"indexeddb": "rinka: IndexedDBの読み取りは既定OFFです。rinkaオプションで IndexedDB を許可してください",
}

func normalizeKnownValues(value any, allowed map[string]bool) []string {
	items, ok := arrayValues(value)
	if !ok {
		if strings, ok := value.([]string); ok {
			items = make([]any, 0, len(strings))
			for _, item := range strings {
				items = append(items, item)
			}
		} else {
			return []string{}
		}
	}
	out := []string{}
	seen := map[string]bool{}
	for _, item := range items {
		text, ok := asString(item)
		if ok && allowed[text] && !seen[text] {
			seen[text] = true
			out = append(out, text)
		}
	}
	return out
}

func normalizeCapabilities(value any) []string {
	return normalizeKnownValues(value, map[string]bool{"personallyIdentifyingInfo": true, "authenticationInfo": true})
}

func normalizeStorageAreas(value any) []string {
	return normalizeKnownValues(value, map[string]bool{"local": true, "session": true, "cookie": true, "indexeddb": true})
}

func containsString(items []string, wanted string) bool {
	for _, item := range items {
		if item == wanted {
			return true
		}
	}
	return false
}

func requireCapability(backend Backend, capability string) error {
	if !containsString(backend.GetCapabilities(), capability) {
		return fmt.Errorf("%s", capabilityGuide[capability])
	}
	return nil
}

func requireStorageArea(backend Backend, area string) error {
	if _, ok := storageAreaGuide[area]; !ok {
		return fmt.Errorf("rinka: 未知のstorage areaです: %s", area)
	}
	if !containsString(backend.GetStorageAreas(), area) {
		return fmt.Errorf("%s", storageAreaGuide[area])
	}
	return nil
}
