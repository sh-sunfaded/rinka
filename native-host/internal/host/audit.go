package host

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

const auditRotateBytes = 64 * 1024

// AuditTag marks write tools and their pre-operation URL.
type AuditTag struct {
	Write bool
	URL   string
}

// Audit records tool calls without page content or secret values.
type Audit interface {
	Record(tool string, args *Object, tag *AuditTag)
}

// Clock returns an ISO 8601 timestamp; it is injected for determinism.
type Clock func() string

type fileAudit struct {
	mu     sync.Mutex
	path   string
	now    Clock
	stderr io.Writer
}

// NewAudit opens (and if needed creates, 0600) the JSONL audit log.
func NewAudit(path string, now Clock, stderr io.Writer) Audit {
	a := &fileAudit{path: path, now: now, stderr: stderr}
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		a.warn("rinka: 監査ログの初期化に失敗しました（本体は続行）:", err)
		return a
	}
	if _, err := os.Stat(path); isNotExist(err) {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err == nil {
			f.Close()
			err = os.Chmod(path, 0o600)
		}
		if err != nil {
			a.warn("rinka: 監査ログの初期化に失敗しました（本体は続行）:", err)
		}
	}
	return a
}

func (a *fileAudit) warn(prefix string, err error) {
	if a.stderr != nil {
		fmt.Fprintln(a.stderr, prefix, err.Error())
	}
}

func clip200(s string) string {
	if jsonv.UTF16Len(s) > 200 {
		return jsonv.SliceUTF16(s, 0, 200) + "…"
	}
	return s
}

func safeValue(v any) any {
	switch x := v.(type) {
	case float64, bool, nil, jsonv.Undefined:
		return v
	case string:
		return clip200(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = safeValue(e)
			if jsonv.IsUndefined(out[i]) {
				return jsonv.Undefined{}
			}
		}
		return out
	}
	return jsonv.Undefined{}
}

// AuditEntry builds the JSON line (without newline) for one record.
func AuditEntry(ts, tool string, args *Object, tag *AuditTag) string {
	safe := obj()
	for _, k := range args.Keys() {
		v := args.Get(k)
		sv := safeValue(v)
		if !jsonv.IsUndefined(sv) || v == nil {
			safe.Set(k, sv)
		}
	}
	entry := obj("ts", ts, "tool", tool, "args", safe)
	if tag != nil && tag.Write {
		entry.Set("write", 1.0)
	}
	if tag != nil && tag.URL != "" {
		entry.Set("url", clip200(tag.URL))
	}
	return jsonv.MustStringify(entry)
}

func (a *fileAudit) Record(tool string, args *Object, tag *AuditTag) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if st, err := os.Stat(a.path); err == nil && st.Size() >= auditRotateBytes {
		if err := os.Rename(a.path, a.path+".1"); err != nil {
			a.warn("rinka: 監査ログの書込に失敗しました（本体は続行）:", nodeFsError(err, "rename", a.path))
			return
		}
	}
	line := AuditEntry(a.now(), tool, args, tag) + "\n"
	f, err := os.OpenFile(a.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err == nil {
		_, err = f.Write(jsonv.EncodeUTF8(line))
		if cerr := f.Close(); err == nil {
			err = cerr
		}
	}
	if err != nil {
		a.warn("rinka: 監査ログの書込に失敗しました（本体は続行）:", nodeFsError(err, "open", a.path))
	}
}
