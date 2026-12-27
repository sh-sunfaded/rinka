// Package macros implements private, atomically replaced local macro storage.
package macros

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

const (
	Mask           = "***"
	maxCount       = 100
	maxSteps       = 20
	maxBytes       = 1024 * 1024
)

var namePattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)

type SavedMacro struct {
	Name  string           `json:"name"`
	Steps []model.MacroStep `json:"steps"`
}

type Summary struct {
	Name      string `json:"name"`
	StepCount int    `json:"stepCount"`
	Mode      string `json:"mode"`
}

type store struct {
	Version int          `json:"version"`
	Macros  []SavedMacro `json:"macros"`
}

func ValidateName(value any) (string, error) {
	name, ok := value.(string)
	if !ok || !namePattern.MatchString(name) {
		return "", errors.New("rinka: macro 名前は ^[a-z][a-z0-9_-]{0,63}$ に一致させてください")
	}
	return name, nil
}

func PathForHome(home string) string {
	return filepath.Join(home, ".config", "rinka", "macros.json")
}

func exactKeys(record map[string]any, allowed []string, required []string) bool {
	allowedSet := map[string]bool{}
	for _, key := range allowed {
		allowedSet[key] = true
	}
	for key := range record {
		if !allowedSet[key] {
			return false
		}
	}
	for _, key := range required {
		if _, exists := record[key]; !exists {
			return false
		}
	}
	return true
}

func parseSteps(value any) ([]model.MacroStep, error) {
	var raw []any
	switch typed := value.(type) {
	case []any:
		raw = typed
	case []model.MacroStep:
		raw = make([]any, 0, len(typed))
		for _, step := range typed {
			item := map[string]any{"call": step.Call, "args": step.Args}
			if step.TabSet || step.Tab != "" {
				item["tab"] = step.Tab
			}
			if step.ExpectSet || step.Expect != nil {
				item["expect"] = step.Expect
			}
			raw = append(raw, item)
		}
	default:
		return nil, fmt.Errorf("rinka: steps は1〜%d件の配列で指定してください", maxSteps)
	}
	if len(raw) < 1 || len(raw) > maxSteps {
		return nil, fmt.Errorf("rinka: steps は1〜%d件の配列で指定してください", maxSteps)
	}
	steps := make([]model.MacroStep, 0, len(raw))
	for index, item := range raw {
		record, ok := model.IsRecord(item)
		if !ok || !exactKeys(record, []string{"call", "tab", "args", "expect"}, []string{"call", "args"}) {
			return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
		}
		step, valid := model.ParseMacroStep(item)
		if !valid {
			return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
		}
		steps = append(steps, step)
	}
	return steps, nil
}

// Steps normalizes both JSON-derived []any and saved []model.MacroStep values.
func Steps(value any) ([]model.MacroStep, error) {
	return parseSteps(value)
}

func emptyStore() store { return store{Version: 1, Macros: []SavedMacro{}} }

func parseStore(data []byte) (store, error) {
	if len(data) > maxBytes {
		return store{}, errors.New("rinka: macros.json は1MBまでです")
	}
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return store{}, fmt.Errorf("rinka: macros.json のJSONを解釈できません: %w", err)
	}
	record, ok := model.IsRecord(value)
	if !ok || !exactKeys(record, []string{"version", "macros"}, []string{"version", "macros"}) {
		return store{}, errors.New("rinka: macros.json の最上位は version と macros だけにしてください")
	}
	version, valid := model.Number(record["version"])
	rawMacros, macrosOK := record["macros"].([]any)
	if !valid || version != 1 || !macrosOK || len(rawMacros) > maxCount {
		return store{}, errors.New("rinka: macros.json の version または macros が不正です")
	}
	result := emptyStore()
	seen := map[string]bool{}
	for _, rawMacro := range rawMacros {
		macroRecord, ok := model.IsRecord(rawMacro)
		if !ok || !exactKeys(macroRecord, []string{"name", "steps"}, []string{"name", "steps"}) {
			return store{}, errors.New("rinka: macros.json に不正な macro があります")
		}
		name, err := ValidateName(macroRecord["name"])
		if err != nil {
			return store{}, err
		}
		if seen[name] {
			return store{}, fmt.Errorf("rinka: macros.json に重複した名前があります: %s", name)
		}
		seen[name] = true
		steps, err := parseSteps(macroRecord["steps"])
		if err != nil {
			return store{}, err
		}
		result.Macros = append(result.Macros, SavedMacro{Name: name, Steps: steps})
	}
	return result, nil
}

func ensureDirectory(directory string) error {
	if !filepath.IsAbs(directory) {
		return fmt.Errorf("rinka: macro 保存先は絶対pathにしてください: %s", directory)
	}
	clean := filepath.Clean(directory)
	volume := filepath.VolumeName(clean)
	rest := strings.TrimPrefix(clean, volume)
	current := volume + string(os.PathSeparator)
	for _, part := range strings.Split(rest, string(os.PathSeparator)) {
		if part == "" || part == "." {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if err := os.Mkdir(current, 0o700); err != nil && !os.IsExist(err) {
				return err
			}
			info, err = os.Lstat(current)
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("rinka: symlinkは拒否します: %s", current)
		}
		if !info.IsDir() {
			return fmt.Errorf("rinka: macro 保存先の親がdirectoryではありません: %s", current)
		}
	}
	return nil
}

func inspectFile(path string) (os.FileInfo, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("rinka: symlinkは拒否します: %s", path)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("rinka: macro 保存先が通常fileではありません: %s", path)
	}
	if info.Mode().Perm() != 0o600 {
		return nil, fmt.Errorf("rinka: macro 保存先の権限は0600にしてください: %s", path)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("rinka: macros.json は1MBまでです: %s", path)
	}
	return info, nil
}

func readStoreUnlocked(path string) (store, string, error) {
	info, err := inspectFile(path)
	if err != nil {
		return store{}, "", err
	}
	if info == nil {
		return emptyStore(), "0600", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return store{}, "", err
	}
	parsed, err := parseStore(data)
	return parsed, "0600", err
}

func validateStore(value store) error {
	if value.Version != 1 || len(value.Macros) > maxCount {
		return errors.New("rinka: macro storeが不正です")
	}
	seen := map[string]bool{}
	for _, macro := range value.Macros {
		if _, err := ValidateName(macro.Name); err != nil || seen[macro.Name] || len(macro.Steps) < 1 || len(macro.Steps) > maxSteps {
			return errors.New("rinka: macro storeに不正な macro があります")
		}
		seen[macro.Name] = true
		for _, step := range macro.Steps {
			if step.Call == "" || step.Args == nil {
				return errors.New("rinka: macro storeに不正な step があります")
			}
		}
	}
	return nil
}

func writeStoreUnlocked(path string, value store) error {
	if err := validateStore(value); err != nil {
		return err
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if len(data) > maxBytes {
		return errors.New("rinka: macros.json は1MBまでです")
	}
	directory := filepath.Dir(path)
	if err := ensureDirectory(directory); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(directory, ".macros-*.tmp")
	if err != nil {
		return err
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if err := temporary.Chmod(0o600); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporaryPath, path); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return errors.New("rinka: 原子的置き換え後のfile検査に失敗しました")
	}
	return nil
}

func acquireLock(path string) (*os.File, error) {
	if err := ensureDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	lockPath := path + ".lock"
	for attempt := 0; attempt < 500; attempt++ {
		file, err := os.OpenFile(lockPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			return file, nil
		}
		if !os.IsExist(err) {
			return nil, err
		}
		time.Sleep(10 * time.Millisecond)
	}
	return nil, fmt.Errorf("rinka: macro lockの待機が上限に達しました: %s", lockPath)
}

func withLock(path string, action func() error) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("rinka: macro 保存先は絶対pathにしてください: %s", path)
	}
	lock, err := acquireLock(path)
	if err != nil {
		return err
	}
	defer func() {
		lock.Close()
		os.Remove(path + ".lock")
	}()
	return action()
}

func List(path string) ([]Summary, error) {
	result := []Summary{}
	err := withLock(path, func() error {
		loaded, mode, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range loaded.Macros {
			result = append(result, Summary{Name: macro.Name, StepCount: len(macro.Steps), Mode: mode})
		}
		return nil
	})
	return result, err
}

func Load(path string, value any) (SavedMacro, error) {
	name, err := ValidateName(value)
	if err != nil {
		return SavedMacro{}, err
	}
	var result SavedMacro
	err = withLock(path, func() error {
		loaded, _, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range loaded.Macros {
			if macro.Name == name {
				result = macro
				return nil
			}
		}
		return fmt.Errorf("rinka: macro が見つかりません: %s", name)
	})
	return result, err
}

func maskArray(value any) (any, error) {
	items, ok := value.([]any)
	if !ok {
		return nil, errors.New("rinka: mask対象は配列にしてください")
	}
	out := make([]any, 0, len(items))
	for _, item := range items {
		record, ok := model.IsRecord(item)
		if !ok {
			return nil, errors.New("rinka: mask対象の要素が不正です")
		}
		if _, ok := record["value"].(string); !ok {
			return nil, errors.New("rinka: mask対象のvalueが不正です")
		}
		copyRecord := map[string]any{}
		for key, entry := range record {
			copyRecord[key] = entry
		}
		copyRecord["value"] = Mask
		out = append(out, copyRecord)
	}
	return out, nil
}

func MaskMacro(macro SavedMacro) (SavedMacro, error) {
	result := SavedMacro{Name: macro.Name, Steps: make([]model.MacroStep, 0, len(macro.Steps))}
	for _, step := range macro.Steps {
		copyStep := step
		copyStep.Args = map[string]any{}
		for key, value := range step.Args {
			copyStep.Args[key] = value
		}
		for _, key := range []string{"fields", "headers"} {
			if value, exists := step.Args[key]; exists {
				masked, err := maskArray(value)
				if err != nil {
					return SavedMacro{}, err
				}
				copyStep.Args[key] = masked
			}
		}
		result.Steps = append(result.Steps, copyStep)
	}
	return result, nil
}

func Show(path string, value any, reveal bool) (SavedMacro, error) {
	macro, err := Load(path, value)
	if err != nil || reveal {
		return macro, err
	}
	return MaskMacro(macro)
}

func Add(path string, nameValue, stepsValue any) (Summary, error) {
	name, err := ValidateName(nameValue)
	if err != nil {
		return Summary{}, err
	}
	steps, err := parseSteps(stepsValue)
	if err != nil {
		return Summary{}, err
	}
	result := Summary{Name: name, StepCount: len(steps), Mode: "0600"}
	err = withLock(path, func() error {
		loaded, _, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range loaded.Macros {
			if macro.Name == name {
				return fmt.Errorf("rinka: macro は既にあります: %s", name)
			}
		}
		if len(loaded.Macros) >= maxCount {
			return fmt.Errorf("rinka: macro は%d件までです", maxCount)
		}
		loaded.Macros = append(loaded.Macros, SavedMacro{Name: name, Steps: steps})
		return writeStoreUnlocked(path, loaded)
	})
	return result, err
}

func Delete(path string, value any) error {
	name, err := ValidateName(value)
	if err != nil {
		return err
	}
	return withLock(path, func() error {
		loaded, _, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		found := false
		remaining := make([]SavedMacro, 0, len(loaded.Macros))
		for _, macro := range loaded.Macros {
			if macro.Name == name {
				found = true
				continue
			}
			remaining = append(remaining, macro)
		}
		if !found {
			return fmt.Errorf("rinka: macro が見つかりません: %s", name)
		}
		loaded.Macros = remaining
		return writeStoreUnlocked(path, loaded)
	})
}

func readInput(path string, stdin io.Reader) ([]byte, error) {
	var data []byte
	var err error
	if path == "-" {
		data, err = io.ReadAll(io.LimitReader(stdin, maxBytes+1))
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, errors.New("rinka: macro 入力は1MBまでです")
	}
	return data, nil
}

func parseStepsInput(data []byte) (any, error) {
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return nil, fmt.Errorf("rinka: macro 入力のJSONを解釈できません: %w", err)
	}
	if _, ok := value.([]any); ok {
		return value, nil
	}
	if record, ok := model.IsRecord(value); ok && exactKeys(record, []string{"steps"}, []string{"steps"}) {
		return record["steps"], nil
	}
	return nil, errors.New("rinka: macro 入力は steps 配列または {\"steps\": [...]} にしてください")
}

func marshalOutput(value any) (string, error) {
	data, err := json.MarshalIndent(value, "", "  ")
	return string(data), err
}

func CLI(args []string, path string, stdin io.Reader) (string, error) {
	if len(args) == 1 && args[0] == "list" {
		value, err := List(path)
		if err != nil {
			return "", err
		}
		return marshalOutput(value)
	}
	if (len(args) == 2 || len(args) == 3) && args[0] == "add" {
		inputPath := "-"
		if len(args) == 3 {
			inputPath = args[2]
		}
		data, err := readInput(inputPath, stdin)
		if err != nil {
			return "", err
		}
		steps, err := parseStepsInput(data)
		if err != nil {
			return "", err
		}
		value, err := Add(path, args[1], steps)
		if err != nil {
			return "", err
		}
		return marshalOutput(value)
	}
	if (len(args) == 2 || len(args) == 3) && args[0] == "show" {
		if len(args) == 3 && args[2] != "--reveal" {
			return "", errors.New("rinka: usage: macro show NAME [--reveal]")
		}
		value, err := Show(path, args[1], len(args) == 3)
		if err != nil {
			return "", err
		}
		return marshalOutput(value)
	}
	if len(args) == 2 && args[0] == "delete" {
		if err := Delete(path, args[1]); err != nil {
			return "", err
		}
		return marshalOutput(map[string]any{"deleted": args[1]})
	}
	return "", errors.New("rinka: usage: macro add NAME [JSON_FILE|-] | macro list | macro show NAME [--reveal] | macro delete NAME")
}
