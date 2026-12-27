package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

const auditRotateBytes = 64 * 1024

type AuditWriteTag struct {
	Write bool
	URL   string
}

type Audit struct {
	path string
	now  func() string
	mu   sync.Mutex
}

func createAudit(path string, now func() string) *Audit {
	audit := &Audit{path: path, now: now}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		fmt.Fprintf(os.Stderr, "rinka: 監査ログの初期化に失敗しました（本体は続行）: %v\n", err)
		return audit
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if !os.IsExist(err) {
			fmt.Fprintf(os.Stderr, "rinka: 監査ログの初期化に失敗しました（本体は続行）: %v\n", err)
		}
		return audit
	}
	if chmodErr := file.Chmod(0o600); chmodErr != nil {
		fmt.Fprintf(os.Stderr, "rinka: 監査ログの権限設定に失敗しました（本体は続行）: %v\n", chmodErr)
	}
	if closeErr := file.Close(); closeErr != nil {
		fmt.Fprintf(os.Stderr, "rinka: 監査ログの初期化に失敗しました（本体は続行）: %v\n", closeErr)
	}
	return audit
}

func auditSafeValue(value any) (any, bool) {
	switch typed := value.(type) {
	case nil, bool, int, int64, float64, float32:
		return typed, true
	case string:
		runes := []rune(typed)
		if len(runes) > 200 {
			return string(runes[:200]) + "…", true
		}
		return typed, true
	case []any:
		out := make([]any, 0, len(typed))
		for _, item := range typed {
			safe, ok := auditSafeValue(item)
			if !ok {
				return nil, false
			}
			out = append(out, safe)
		}
		return out, true
	case []string:
		out := make([]any, 0, len(typed))
		for _, item := range typed {
			safe, _ := auditSafeValue(item)
			out = append(out, safe)
		}
		return out, true
	case []int:
		out := make([]any, 0, len(typed))
		for _, item := range typed {
			out = append(out, item)
		}
		return out, true
	default:
		return nil, false
	}
}

func (audit *Audit) record(tool string, args map[string]any, tag *AuditWriteTag) {
	audit.mu.Lock()
	defer audit.mu.Unlock()
	fail := func(err error) {
		fmt.Fprintf(os.Stderr, "rinka: 監査ログの書込に失敗しました（本体は続行）: %v\n", err)
	}
	if info, err := os.Stat(audit.path); err == nil && info.Size() >= auditRotateBytes {
		if err := os.Rename(audit.path, audit.path+".1"); err != nil {
			fail(err)
			return
		}
	}
	safe := map[string]any{}
	for key, value := range args {
		if normalized, ok := auditSafeValue(value); ok {
			safe[key] = normalized
		}
	}
	entry := map[string]any{"ts": audit.now(), "tool": tool, "args": safe}
	if tag != nil && tag.Write {
		entry["write"] = 1
	}
	if tag != nil && tag.URL != "" {
		runes := []rune(tag.URL)
		if len(runes) > 200 {
			entry["url"] = string(runes[:200]) + "…"
		} else {
			entry["url"] = tag.URL
		}
	}
	encoded, err := marshalJSON(entry)
	if err != nil {
		fail(err)
		return
	}
	file, err := os.OpenFile(audit.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		fail(err)
		return
	}
	defer file.Close()
	if _, err := file.Write(append(encoded, '\n')); err != nil {
		fail(err)
	}
}

func marshalJSON(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'}), nil
}
