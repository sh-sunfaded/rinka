// Package audit writes metadata-only JSONL audit records.
package audit

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"unicode/utf8"
)

const rotateBytes = 64 * 1024

type Clock func() string

type WriteTag struct {
	Write bool
	URL   string
}

type Audit struct {
	path   string
	now    Clock
	stderr io.Writer
	mu     sync.Mutex
}

func New(path string, now Clock, writers ...io.Writer) *Audit {
	stderr := io.Writer(os.Stderr)
	if len(writers) > 0 && writers[0] != nil {
		stderr = writers[0]
	}
	a := &Audit{path: path, now: now, stderr: stderr}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		a.report("初期化", err)
		return a
	}
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		file, createErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if createErr != nil {
			a.report("初期化", createErr)
			return a
		}
		if err := file.Chmod(0o600); err != nil {
			a.report("初期化", err)
		}
		if err := file.Close(); err != nil {
			a.report("初期化", err)
		}
	} else if err != nil {
		a.report("初期化", err)
	}
	return a
}

func (a *Audit) report(operation string, err error) {
	if a.stderr != nil {
		fmt.Fprintf(a.stderr, "rinka: 監査ログの%sに失敗しました（本体は続行）: %v\n", operation, err)
	}
}

func clip(value string) string {
	if utf8.RuneCountInString(value) <= 200 {
		return value
	}
	return string([]rune(value)[:200]) + "…"
}

func safeValue(value any) (any, bool) {
	if value == nil {
		return nil, true
	}
	switch typed := value.(type) {
	case string:
		return clip(typed), true
	case bool,
		int, int8, int16, int32, int64,
		uint, uint8, uint16, uint32, uint64,
		float32, float64:
		return value, true
	}
	reflected := reflect.ValueOf(value)
	if reflected.Kind() != reflect.Slice && reflected.Kind() != reflect.Array {
		return nil, false
	}
	out := make([]any, reflected.Len())
	for index := 0; index < reflected.Len(); index++ {
		safe, ok := safeValue(reflected.Index(index).Interface())
		if !ok {
			return nil, false
		}
		if reflected.Index(index).Kind() == reflect.Slice || reflected.Index(index).Kind() == reflect.Array || reflected.Index(index).Kind() == reflect.Map {
			return nil, false
		}
		out[index] = safe
	}
	return out, true
}

func (a *Audit) Record(tool string, args map[string]any, tags ...WriteTag) {
	a.mu.Lock()
	defer a.mu.Unlock()
	try := func() error {
		if info, err := os.Stat(a.path); err == nil && info.Size() >= rotateBytes {
			if err := os.Rename(a.path, a.path+".1"); err != nil {
				return err
			}
		} else if err != nil && !os.IsNotExist(err) {
			return err
		}
		safe := map[string]any{}
		for key, value := range args {
			if key == "text" {
				continue
			}
			if normalized, ok := safeValue(value); ok {
				safe[key] = normalized
			}
		}
		entry := map[string]any{"ts": a.now(), "tool": tool, "args": safe}
		if len(tags) > 0 {
			if tags[0].Write {
				entry["write"] = 1
			}
			if tags[0].URL != "" {
				entry["url"] = clip(tags[0].URL)
			}
		}
		encoded, err := json.Marshal(entry)
		if err != nil {
			return err
		}
		file, err := os.OpenFile(a.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		if _, err := file.Write(append(encoded, '\n')); err != nil {
			_ = file.Close()
			return err
		}
		return file.Close()
	}
	if err := try(); err != nil {
		a.report("書込", err)
	}
}
