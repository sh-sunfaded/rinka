package host

// CapabilityGuide is shown when an optional data collection consent is missing.
var CapabilityGuide = map[string]string{
	"personallyIdentifyingInfo": "rinka: page_fillは既定OFFです。Firefoxのrinkaオプションで personallyIdentifyingInfo（フォーム入力）を許可してください",
	"authenticationInfo":        "rinka: 認証情報の利用は既定OFFです。Firefoxのrinkaオプションで authenticationInfo（Authorization header・password fill・fetch_page）を許可してください",
}

// StorageAreaGuide is shown when a storage area consent is missing.
var StorageAreaGuide = map[string]string{
	"local":     "rinka: localStorageの読み取りは既定OFFです。rinkaオプションで localStorage を許可してください",
	"session":   "rinka: sessionStorageの読み取りは既定OFFです。rinkaオプションで sessionStorage を許可してください",
	"cookie":    "rinka: document.cookieの読み取りは既定OFFです。rinkaオプションで cookie を許可してください",
	"indexeddb": "rinka: IndexedDBの読み取りは既定OFFです。rinkaオプションで IndexedDB を許可してください",
}

func isCapability(v any) bool {
	s, ok := v.(string)
	return ok && (s == "personallyIdentifyingInfo" || s == "authenticationInfo")
}

func isStorageArea(v any) bool {
	s, ok := v.(string)
	return ok && (s == "local" || s == "session" || s == "cookie" || s == "indexeddb")
}

func normalizeList(v any, ok func(any) bool) []string {
	arr, isArr := v.([]any)
	out := []string{}
	if !isArr {
		return out
	}
	for _, item := range arr {
		if !ok(item) {
			continue
		}
		s := item.(string)
		if !contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

// NormalizeCapabilities keeps known, deduplicated capability names only.
func NormalizeCapabilities(v any) []string { return normalizeList(v, isCapability) }

// NormalizeStorageAreas keeps known, deduplicated storage areas only.
func NormalizeStorageAreas(v any) []string { return normalizeList(v, isStorageArea) }

func requireCapability(b Backend, capability string) error {
	if !contains(b.GetCapabilities(), capability) {
		return fail(CapabilityGuide[capability])
	}
	return nil
}

func requireStorageArea(b Backend, area string) error {
	if !isStorageArea(area) {
		return fail("rinka: 未知のstorage areaです: " + area)
	}
	if !contains(b.GetStorageAreas(), area) {
		return fail(StorageAreaGuide[area])
	}
	return nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
