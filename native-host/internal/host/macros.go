package host

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// Macro storage limits (C6).
const (
	MacroMaxCount = 100
	MacroMaxSteps = 20
	MacroMaxBytes = 1024 * 1024
	MacroMask     = "***"
)

func errCode(err error) string {
	var fe *fsError
	if errors.As(err, &fe) {
		return fe.code
	}
	return ""
}

func exactKeys(o *Object, allowed, required []string) bool {
	for _, k := range o.Keys() {
		if !contains(allowed, k) {
			return false
		}
	}
	for _, k := range required {
		if !o.Has(k) {
			return false
		}
	}
	return true
}

func isValidMacroName(v any) bool {
	s, ok := v.(string)
	if !ok || len(s) < 1 || len(s) > 64 || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// ValidateMacroName enforces ^[a-z][a-z0-9_-]{0,63}$.
func ValidateMacroName(v any) (string, error) {
	if !isValidMacroName(v) {
		return "", fail("rinka: macro 名前は ^[a-z][a-z0-9_-]{0,63}$ に一致させてください")
	}
	return v.(string), nil
}

func isStoredStep(v any) bool {
	o, ok := jsonv.IsRecord(v)
	return isMacroStep(v) && ok && exactKeys(o, []string{"call", "tab", "args", "expect"}, []string{"call", "args"})
}

func isSavedMacro(v any) bool {
	o, ok := jsonv.IsRecord(v)
	if !ok || !exactKeys(o, []string{"name", "steps"}, []string{"name", "steps"}) || !isValidMacroName(o.Get("name")) {
		return false
	}
	steps, ok := o.Get("steps").([]any)
	if !ok || len(steps) < 1 || len(steps) > MacroMaxSteps {
		return false
	}
	for _, s := range steps {
		if !isStoredStep(s) {
			return false
		}
	}
	return true
}

// savedMacro mirrors { name, steps } with the raw step objects preserved.
type savedMacro struct {
	name  string
	steps []any
}

func (m savedMacro) object() *Object { return obj("name", m.name, "steps", m.steps) }

func parseStore(v any) ([]savedMacro, error) {
	o, ok := jsonv.IsRecord(v)
	if !ok || !exactKeys(o, []string{"version", "macros"}, []string{"version", "macros"}) {
		return nil, fail("rinka: macros.json の最上位は version と macros だけにしてください")
	}
	list, isArr := o.Get("macros").([]any)
	if o.Get("version") != 1.0 || !isArr {
		return nil, fail("rinka: macros.json の version は 1、macros は配列にしてください")
	}
	if len(list) > MacroMaxCount {
		return nil, fail("rinka: macro は " + itoa(MacroMaxCount) + " 件までです")
	}
	var names []string
	macros := []savedMacro{}
	for _, raw := range list {
		r, isRec := jsonv.IsRecord(raw)
		steps, stepsArr := r.Get("steps").([]any)
		if isRec && stepsArr && (len(steps) < 1 || len(steps) > MacroMaxSteps) {
			return nil, fail("rinka: steps は1〜" + itoa(MacroMaxSteps) + "件の配列で指定してください")
		}
		if !isSavedMacro(raw) {
			if isRec && stepsArr {
				for i, s := range steps {
					if !isStoredStep(s) {
						return nil, fail("rinka: steps[" + itoa(i) + "] の形が不正です")
					}
				}
			}
			return nil, fail("rinka: macros.json に不正な macro または step があります")
		}
		name := r.Get("name").(string)
		if contains(names, name) {
			return nil, fail("rinka: macros.json に重複した名前があります: " + name)
		}
		names = append(names, name)
		macros = append(macros, savedMacro{name, steps})
	}
	return macros, nil
}

func storeObject(macros []savedMacro) *Object {
	list := make([]any, len(macros))
	for i, m := range macros {
		list[i] = m.object()
	}
	return obj("version", 1.0, "macros", list)
}

// MacroPathForHome is ~/.config/rinka/macros.json.
func MacroPathForHome(home string) string {
	return filepath.Join(home, ".config", "rinka", "macros.json")
}

func ensureDirectory(dir string) error {
	if !filepath.IsAbs(dir) {
		return fail("rinka: macro 保存先は絶対pathにしてください: " + dir)
	}
	current := "/"
	for _, part := range strings.Split(dir[1:], "/") {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		st, err := os.Lstat(current)
		if err != nil {
			if !isNotExist(err) {
				return nodeFsError(err, "lstat", current)
			}
			if err := os.Mkdir(current, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return nodeFsError(err, "mkdir", current)
			}
			if st, err = os.Lstat(current); err != nil {
				return nodeFsError(err, "lstat", current)
			}
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return fail("rinka: symlinkは拒否します: " + current)
		}
		if !st.IsDir() {
			return fail("rinka: macro 保存先の親がdirectoryではありません: " + current)
		}
	}
	return nil
}

func tooBig(path string) error {
	return fail("rinka: macros.json は1MB（" + itoa(MacroMaxBytes) + " bytes）までです: " + path)
}

// inspectFile returns exists=false for a missing file.
func inspectFile(path string) (bool, error) {
	st, err := os.Lstat(path)
	if err != nil {
		if isNotExist(err) {
			return false, nil
		}
		return false, nodeFsError(err, "lstat", path)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return false, fail("rinka: symlinkは拒否します: " + path)
	}
	if !st.Mode().IsRegular() {
		return false, fail("rinka: macro 保存先が通常fileではありません: " + path)
	}
	if st.Mode().Perm() != 0o600 {
		return false, fail("rinka: macro 保存先の権限は0600にしてください: " + path)
	}
	if st.Size() > MacroMaxBytes {
		return false, tooBig(path)
	}
	return true, nil
}

func readFileUTF8(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		var pe *os.PathError
		if errors.As(err, &pe) && pe.Op == "read" {
			return "", nodeFsError(err, "read", "")
		}
		return "", nodeFsError(err, "open", path)
	}
	return jsonv.DecodeUTF8(b), nil
}

func readStoreUnlocked(path string) ([]savedMacro, bool, error) {
	exists, err := inspectFile(path)
	if err != nil || !exists {
		return []savedMacro{}, false, err
	}
	text, err := readFileUTF8(path)
	if err != nil {
		return nil, false, err
	}
	if jsonv.ByteLength(text) > MacroMaxBytes {
		return nil, false, tooBig(path)
	}
	parsed, err := jsonv.Parse(text)
	if err != nil {
		return nil, false, fail("rinka: macros.json のJSONを解釈できません: " + err.Error())
	}
	macros, err := parseStore(parsed)
	return macros, true, err
}

func randomUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func writeStoreUnlocked(path string, value *Object) error {
	macros, err := parseStore(value)
	if err != nil {
		return err
	}
	text := jsonv.MustStringifyIndent(storeObject(macros), 2) + "\n"
	data := jsonv.EncodeUTF8(text)
	if len(data) > MacroMaxBytes {
		return fail("rinka: macros.json は1MB（" + itoa(MacroMaxBytes) + " bytes）までです")
	}
	dir := filepath.Dir(path)
	if err := ensureDirectory(dir); err != nil {
		return err
	}
	tmp := filepath.Join(dir, "."+filepath.Base(path)+"."+itoa(os.Getpid())+"."+randomUUID()+".tmp")
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nodeFsError(err, "open", tmp)
	}
	defer os.Remove(tmp)
	_, werr := f.Write(data)
	if werr == nil {
		werr = f.Sync()
	}
	cerr := f.Close()
	if werr != nil {
		return nodeFsError(werr, "write", "")
	}
	if cerr != nil {
		return nodeFsError(cerr, "close", "")
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return nodeFsError(err, "chmod", tmp)
	}
	if err := os.Rename(tmp, path); err != nil {
		var le *os.LinkError
		if errors.As(err, &le) {
			return nodeFsError(le.Err, "rename", tmp+"' -> '"+path)
		}
		return err
	}
	st, err := os.Lstat(path)
	if err != nil {
		return nodeFsError(err, "lstat", path)
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() || st.Mode().Perm() != 0o600 {
		return fail("rinka: 原子的置き換え後のfile検査に失敗しました: " + path)
	}
	return nil
}

func withLock[T any](path string, action func() (T, error)) (T, error) {
	var zero T
	if !filepath.IsAbs(path) {
		return zero, fail("rinka: macro 保存先は絶対pathにしてください: " + path)
	}
	if err := ensureDirectory(filepath.Dir(path)); err != nil {
		return zero, err
	}
	lockPath := path + ".lock"
	var lock *os.File
	for attempt := 0; attempt < 500 && lock == nil; attempt++ {
		f, err := os.OpenFile(lockPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			lock = f
			break
		}
		if !errors.Is(err, os.ErrExist) {
			return zero, nodeFsError(err, "open", lockPath)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if lock == nil {
		return zero, fail("rinka: macro lockの待機が上限に達しました: " + lockPath)
	}
	defer func() {
		lock.Close()
		os.Remove(lockPath)
	}()
	return action()
}

func maskList(v any, notArray, bad string) ([]any, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, fail(notArray)
	}
	out := make([]any, len(list))
	for i, item := range list {
		o, ok := jsonv.IsRecord(item)
		if !ok || !isStr(o.Get("value")) {
			return nil, fail(bad)
		}
		out[i] = o.Clone().Set("value", MacroMask)
	}
	return out, nil
}

func maskMacro(m savedMacro) (savedMacro, error) {
	steps := make([]any, len(m.steps))
	for i, raw := range m.steps {
		step := raw.(*Object)
		args := step.Get("args").(*Object).Clone()
		if args.Has("fields") {
			f, err := maskList(args.Get("fields"), "rinka: mask対象の fields は配列にしてください", "rinka: mask対象の fill field が不正です")
			if err != nil {
				return m, err
			}
			args.Set("fields", f)
		}
		if args.Has("headers") {
			h, err := maskList(args.Get("headers"), "rinka: mask対象の headers は配列にしてください", "rinka: mask対象の header が不正です")
			if err != nil {
				return m, err
			}
			args.Set("headers", h)
		}
		steps[i] = step.Clone().Set("args", args)
	}
	return savedMacro{m.name, steps}, nil
}

func summary(name string, stepCount int) *Object {
	return obj("name", name, "stepCount", float64(stepCount), "mode", "0600")
}

// ListMacros returns [{name, stepCount, mode}].
func ListMacros(path string) ([]any, error) {
	return withLock(path, func() ([]any, error) {
		macros, _, err := readStoreUnlocked(path)
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, m := range macros {
			out = append(out, summary(m.name, len(m.steps)))
		}
		return out, nil
	})
}

func loadMacro(path string, name any) (savedMacro, error) {
	valid, err := ValidateMacroName(name)
	if err != nil {
		return savedMacro{}, err
	}
	return withLock(path, func() (savedMacro, error) {
		macros, _, err := readStoreUnlocked(path)
		if err != nil {
			return savedMacro{}, err
		}
		for _, m := range macros {
			if m.name == valid {
				return m, nil
			}
		}
		return savedMacro{}, fail("rinka: macro が見つかりません: " + valid)
	})
}

// ShowMacro returns the macro, masking fill/header values unless reveal.
func ShowMacro(path string, name any, reveal bool) (*Object, error) {
	m, err := loadMacro(path, name)
	if err != nil {
		return nil, err
	}
	if !reveal {
		if m, err = maskMacro(m); err != nil {
			return nil, err
		}
	}
	return m.object(), nil
}

// AddMacro validates and appends a macro.
func AddMacro(path string, name, steps any) (*Object, error) {
	valid, err := ValidateMacroName(name)
	if err != nil {
		return nil, categorizeMacro("MACRO_INVALID", err)
	}
	parsed, err := parseStore(obj("version", 1.0, "macros", []any{obj("name", valid, "steps", steps)}))
	if err != nil {
		return nil, categorizeMacro("MACRO_INVALID", err)
	}
	candidate := parsed[0]
	result, err := withLock(path, func() (*Object, error) {
		macros, _, err := readStoreUnlocked(path)
		if err != nil {
			return nil, categorizeMacro("MACRO_STORE_READ", err)
		}
		for _, m := range macros {
			if m.name == valid {
				return nil, categorizeMacro("MACRO_INVALID", fail("rinka: macro は既にあります"))
			}
		}
		if len(macros) >= MacroMaxCount {
			return nil, categorizeMacro("MACRO_INVALID", fail("rinka: macro 保存件数が上限です"))
		}
		if err := writeStoreUnlocked(path, storeObject(append(macros, candidate))); err != nil {
			return nil, categorizeMacro("MACRO_STORE_WRITE", err)
		}
		return summary(valid, len(candidate.steps)), nil
	})
	if err != nil {
		var ce *CategoryError
		if !errors.As(err, &ce) {
			return nil, categorizeMacro("MACRO_STORE_LOCK", err)
		}
	}
	return result, err
}

// DeleteMacro removes a macro by name.
func DeleteMacro(path string, name any) error {
	valid, err := ValidateMacroName(name)
	if err != nil {
		return err
	}
	_, err = withLock(path, func() (bool, error) {
		macros, _, err := readStoreUnlocked(path)
		if err != nil {
			return false, err
		}
		kept := []savedMacro{}
		found := false
		for _, m := range macros {
			if m.name == valid {
				found = true
			} else {
				kept = append(kept, m)
			}
		}
		if !found {
			return false, fail("rinka: macro が見つかりません: " + valid)
		}
		return true, writeStoreUnlocked(path, storeObject(kept))
	})
	return err
}

func readMacroInput(path string, stdin io.Reader) (string, error) {
	limitErr := fail("rinka: macro 入力は1MB（" + itoa(MacroMaxBytes) + " bytes）までです")
	if path != "-" {
		text, err := readFileUTF8(path)
		if err != nil {
			return "", err
		}
		if jsonv.ByteLength(text) > MacroMaxBytes {
			return "", limitErr
		}
		return text, nil
	}
	b, err := io.ReadAll(io.LimitReader(stdin, MacroMaxBytes+4))
	if err != nil {
		return "", err
	}
	text := jsonv.DecodeUTF8(b)
	if jsonv.ByteLength(text) > MacroMaxBytes {
		return "", limitErr
	}
	return text, nil
}

func parseStepsInput(text string) (any, error) {
	parsed, err := jsonv.Parse(text)
	if err != nil {
		return nil, fail("rinka: macro 入力のJSONを解釈できません: " + err.Error())
	}
	if _, ok := parsed.([]any); ok {
		return parsed, nil
	}
	if o, ok := jsonv.IsRecord(parsed); ok && exactKeys(o, []string{"steps"}, []string{"steps"}) {
		return o.Get("steps"), nil
	}
	return nil, fail(`rinka: macro 入力は steps 配列または {"steps": [...]} にしてください`)
}

// MacroCLI runs `macro add|list|show|delete` and returns the JSON output (indent 2).
func MacroCLI(args []string, path string, stdin io.Reader) (string, error) {
	usage := fail("rinka: usage: macro add NAME [JSON_FILE|-] | macro list | macro show NAME [--reveal] | macro delete NAME")
	cmd := ""
	if len(args) > 0 {
		cmd = args[0]
	}
	out := func(v any, err error) (string, error) {
		if err != nil {
			return "", err
		}
		return jsonv.MustStringifyIndent(v, 2), nil
	}
	switch {
	case cmd == "list" && len(args) == 1:
		return out(ListMacros(path))
	case cmd == "add" && (len(args) == 2 || len(args) == 3):
		name, err := ValidateMacroName(args[1])
		if err != nil {
			return "", err
		}
		input := "-"
		if len(args) == 3 {
			input = args[2]
		}
		text, err := readMacroInput(input, stdin)
		if err != nil {
			return "", err
		}
		steps, err := parseStepsInput(text)
		if err != nil {
			return "", err
		}
		return out(AddMacro(path, name, steps))
	case cmd == "show" && (len(args) == 2 || len(args) == 3):
		if len(args) == 3 && args[2] != "--reveal" {
			return "", usage
		}
		return out(ShowMacro(path, args[1], len(args) == 3))
	case cmd == "delete" && len(args) == 2:
		name, err := ValidateMacroName(args[1])
		if err != nil {
			return "", err
		}
		if err := DeleteMacro(path, name); err != nil {
			return "", err
		}
		return out(obj("deleted", name), nil)
	}
	return "", usage
}
