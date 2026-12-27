package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	macroMaxCount = 100
	macroMaxSteps = 20
	macroMaxBytes = 1024 * 1024
	macroMask     = "***"
)

var macroNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)

type SavedMacro struct {
	Name  string           `json:"name"`
	Steps []map[string]any `json:"steps"`
}

type macroStore struct {
	Version int          `json:"version"`
	Macros  []SavedMacro `json:"macros"`
}

type MacroSummary struct {
	Name      string `json:"name"`
	StepCount int    `json:"stepCount"`
	Mode      string `json:"mode"`
}

func validateMacroName(value any) (string, error) {
	name, ok := asString(value)
	if !ok || !macroNamePattern.MatchString(name) {
		return "", fmt.Errorf("rinka: macro 名前は ^[a-z][a-z0-9_-]{0,63}$ に一致させてください")
	}
	return name, nil
}

func exactKeys(record map[string]any, allowed, required []string) bool {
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
		if _, ok := record[key]; !ok {
			return false
		}
	}
	return true
}

func parseMacroSteps(raw any) ([]map[string]any, error) {
	items, ok := raw.([]any)
	if !ok || len(items) < 1 || len(items) > macroMaxSteps {
		return nil, fmt.Errorf("rinka: steps は1〜%d件の配列で指定してください", macroMaxSteps)
	}
	steps := make([]map[string]any, 0, len(items))
	for index, item := range items {
		step, ok := asRecord(item)
		if !ok || !exactKeys(step, []string{"call", "tab", "args", "expect"}, []string{"call", "args"}) {
			return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
		}
		call, callOK := asString(step["call"])
		if !callOK || call == "" {
			return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
		}
		if tab, exists := step["tab"]; exists {
			if _, ok := asString(tab); !ok {
				return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
			}
		}
		if _, ok := asRecord(step["args"]); !ok {
			return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
		}
		if expect, exists := step["expect"]; exists {
			if _, ok := asRecord(expect); !ok {
				return nil, fmt.Errorf("rinka: steps[%d] の形が不正です", index)
			}
		}
		steps = append(steps, step)
	}
	return steps, nil
}

func parseStore(raw any) (macroStore, error) {
	record, ok := asRecord(raw)
	if !ok || !exactKeys(record, []string{"version", "macros"}, []string{"version", "macros"}) {
		return macroStore{}, fmt.Errorf("rinka: macros.json の最上位は version と macros だけにしてください")
	}
	version, versionOK := asInt(record["version"])
	items, itemsOK := record["macros"].([]any)
	if !versionOK || version != 1 || !itemsOK {
		return macroStore{}, fmt.Errorf("rinka: macros.json の version は 1、macros は配列にしてください")
	}
	if len(items) > macroMaxCount {
		return macroStore{}, fmt.Errorf("rinka: macro は %d 件までです", macroMaxCount)
	}
	store := macroStore{Version: 1, Macros: []SavedMacro{}}
	names := map[string]bool{}
	for _, item := range items {
		record, ok := asRecord(item)
		if !ok || !exactKeys(record, []string{"name", "steps"}, []string{"name", "steps"}) {
			return macroStore{}, fmt.Errorf("rinka: macros.json に不正な macro または step があります")
		}
		name, err := validateMacroName(record["name"])
		if err != nil {
			return macroStore{}, fmt.Errorf("rinka: macros.json に不正な macro または step があります")
		}
		if names[name] {
			return macroStore{}, fmt.Errorf("rinka: macros.json に重複した名前があります: %s", name)
		}
		steps, err := parseMacroSteps(record["steps"])
		if err != nil {
			return macroStore{}, err
		}
		names[name] = true
		store.Macros = append(store.Macros, SavedMacro{Name: name, Steps: steps})
	}
	return store, nil
}

func macroPathForHome(homeDir string) string {
	return filepath.Join(homeDir, ".config", "rinka", "macros.json")
}

func ensureMacroDirectory(directory string) error {
	if !filepath.IsAbs(directory) {
		return fmt.Errorf("rinka: macro 保存先は絶対pathにしてください: %s", directory)
	}
	clean := filepath.Clean(directory)
	volume := filepath.VolumeName(clean)
	remainder := strings.TrimPrefix(clean, volume)
	current := volume + string(os.PathSeparator)
	for _, part := range strings.Split(remainder, string(os.PathSeparator)) {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if mkdirErr := os.Mkdir(current, 0o700); mkdirErr != nil && !os.IsExist(mkdirErr) {
				return mkdirErr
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

func inspectMacroFile(path string) (os.FileInfo, error) {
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
	if info.Size() > macroMaxBytes {
		return nil, fmt.Errorf("rinka: macros.json は1MBまでです: %s", path)
	}
	return info, nil
}

func readStoreUnlocked(path string) (macroStore, error) {
	info, err := inspectMacroFile(path)
	if err != nil {
		return macroStore{}, err
	}
	if info == nil {
		return macroStore{Version: 1, Macros: []SavedMacro{}}, nil
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return macroStore{}, err
	}
	if len(content) > macroMaxBytes {
		return macroStore{}, fmt.Errorf("rinka: macros.json は1MBまでです: %s", path)
	}
	var raw any
	if err := json.Unmarshal(content, &raw); err != nil {
		return macroStore{}, fmt.Errorf("rinka: macros.json のJSONを解釈できません: %v", err)
	}
	return parseStore(raw)
}

func writeStoreUnlocked(path string, store macroStore) error {
	validated, err := storeToRaw(store)
	if err != nil {
		return err
	}
	if _, err := parseStore(validated); err != nil {
		return err
	}
	content, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return err
	}
	content = append(content, '\n')
	if len(content) > macroMaxBytes {
		return fmt.Errorf("rinka: macros.json は1MBまでです")
	}
	directory := filepath.Dir(path)
	if err := ensureMacroDirectory(directory); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(directory, "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if err := temporary.Chmod(0o600); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.Write(content); err != nil {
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
		return fmt.Errorf("rinka: 原子的置き換え後のfile検査に失敗しました: %s", path)
	}
	return nil
}

func storeToRaw(store macroStore) (any, error) {
	content, err := marshalJSON(store)
	if err != nil {
		return nil, err
	}
	var raw any
	if err := json.Unmarshal(content, &raw); err != nil {
		return nil, err
	}
	return raw, nil
}

func withMacroLock(path string, action func() error) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("rinka: macro 保存先は絶対pathにしてください: %s", path)
	}
	if err := ensureMacroDirectory(filepath.Dir(path)); err != nil {
		return err
	}
	lockPath := path + ".lock"
	var lock *os.File
	var err error
	for attempt := 0; attempt < 500; attempt++ {
		lock, err = os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			break
		}
		if !os.IsExist(err) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
	if lock == nil {
		return fmt.Errorf("rinka: macro lockの待機が上限に達しました: %s", lockPath)
	}
	defer func() {
		lock.Close()
		os.Remove(lockPath)
	}()
	return action()
}

func maskMacro(macro SavedMacro) (SavedMacro, error) {
	masked := SavedMacro{Name: macro.Name, Steps: make([]map[string]any, 0, len(macro.Steps))}
	for _, step := range macro.Steps {
		stepCopy := mergeRecords(map[string]any{}, step)
		args, ok := asRecord(step["args"])
		if !ok {
			return SavedMacro{}, fmt.Errorf("rinka: macro stepのargsが不正です")
		}
		argsCopy := mergeRecords(map[string]any{}, args)
		for _, key := range []string{"fields", "headers"} {
			raw, exists := args[key]
			if !exists {
				continue
			}
			items, ok := raw.([]any)
			if !ok {
				return SavedMacro{}, fmt.Errorf("rinka: mask対象の %s は配列にしてください", key)
			}
			maskedItems := make([]any, 0, len(items))
			for _, item := range items {
				record, ok := asRecord(item)
				if !ok {
					return SavedMacro{}, fmt.Errorf("rinka: mask対象の %s が不正です", key)
				}
				if _, ok := asString(record["value"]); !ok {
					return SavedMacro{}, fmt.Errorf("rinka: mask対象の %s が不正です", key)
				}
				copy := mergeRecords(map[string]any{}, record)
				copy["value"] = macroMask
				maskedItems = append(maskedItems, copy)
			}
			argsCopy[key] = maskedItems
		}
		stepCopy["args"] = argsCopy
		masked.Steps = append(masked.Steps, stepCopy)
	}
	return masked, nil
}

func listMacros(path string) ([]MacroSummary, error) {
	summaries := []MacroSummary{}
	err := withMacroLock(path, func() error {
		store, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range store.Macros {
			summaries = append(summaries, MacroSummary{Name: macro.Name, StepCount: len(macro.Steps), Mode: "0600"})
		}
		return nil
	})
	return summaries, err
}

func loadMacro(path string, nameValue any) (SavedMacro, error) {
	name, err := validateMacroName(nameValue)
	if err != nil {
		return SavedMacro{}, err
	}
	found := SavedMacro{}
	err = withMacroLock(path, func() error {
		store, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range store.Macros {
			if macro.Name == name {
				found = macro
				return nil
			}
		}
		return fmt.Errorf("rinka: macro が見つかりません: %s", name)
	})
	return found, err
}

func showMacro(path string, name any, reveal bool) (SavedMacro, error) {
	macro, err := loadMacro(path, name)
	if err != nil || reveal {
		return macro, err
	}
	return maskMacro(macro)
}

func addMacro(path string, nameValue any, steps any) (MacroSummary, error) {
	name, err := validateMacroName(nameValue)
	if err != nil {
		return MacroSummary{}, err
	}
	candidate, err := parseStore(map[string]any{"version": 1, "macros": []any{map[string]any{"name": name, "steps": steps}}})
	if err != nil {
		return MacroSummary{}, err
	}
	summary := MacroSummary{Name: name, StepCount: len(candidate.Macros[0].Steps), Mode: "0600"}
	err = withMacroLock(path, func() error {
		store, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		for _, macro := range store.Macros {
			if macro.Name == name {
				return fmt.Errorf("rinka: macro は既にあります: %s", name)
			}
		}
		if len(store.Macros) >= macroMaxCount {
			return fmt.Errorf("rinka: macro は %d 件までです", macroMaxCount)
		}
		store.Macros = append(store.Macros, candidate.Macros[0])
		return writeStoreUnlocked(path, store)
	})
	return summary, err
}

func deleteMacro(path string, nameValue any) error {
	name, err := validateMacroName(nameValue)
	if err != nil {
		return err
	}
	return withMacroLock(path, func() error {
		store, err := readStoreUnlocked(path)
		if err != nil {
			return err
		}
		index := -1
		for i, macro := range store.Macros {
			if macro.Name == name {
				index = i
				break
			}
		}
		if index < 0 {
			return fmt.Errorf("rinka: macro が見つかりません: %s", name)
		}
		store.Macros = append(store.Macros[:index], store.Macros[index+1:]...)
		return writeStoreUnlocked(path, store)
	})
}

func parseStepsInput(text string) (any, error) {
	var parsed any
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		return nil, fmt.Errorf("rinka: macro 入力のJSONを解釈できません: %v", err)
	}
	if _, ok := parsed.([]any); ok {
		return parsed, nil
	}
	if record, ok := asRecord(parsed); ok && exactKeys(record, []string{"steps"}, []string{"steps"}) {
		return record["steps"], nil
	}
	return nil, fmt.Errorf("rinka: macro 入力は steps 配列または {\"steps\": [...]} にしてください")
}

func macroCLI(args []string, path string) (string, error) {
	usage := fmt.Errorf("rinka: usage: macro add NAME [JSON_FILE|-] | macro list | macro show NAME [--reveal] | macro delete NAME")
	if len(args) == 1 && args[0] == "list" {
		value, err := listMacros(path)
		if err != nil {
			return "", err
		}
		encoded, err := json.MarshalIndent(value, "", "  ")
		return string(encoded), err
	}
	if len(args) >= 2 && len(args) <= 3 && args[0] == "add" {
		inputPath := "-"
		if len(args) == 3 {
			inputPath = args[2]
		}
		var content []byte
		var err error
		if inputPath == "-" {
			content, err = io.ReadAll(io.LimitReader(os.Stdin, macroMaxBytes+1))
		} else {
			content, err = os.ReadFile(inputPath)
		}
		if err != nil {
			return "", err
		}
		if len(content) > macroMaxBytes {
			return "", fmt.Errorf("rinka: macro 入力は1MBまでです")
		}
		steps, err := parseStepsInput(string(content))
		if err != nil {
			return "", err
		}
		summary, err := addMacro(path, args[1], steps)
		if err != nil {
			return "", err
		}
		encoded, err := json.MarshalIndent(summary, "", "  ")
		return string(encoded), err
	}
	if len(args) >= 2 && len(args) <= 3 && args[0] == "show" {
		if len(args) == 3 && args[2] != "--reveal" {
			return "", usage
		}
		macro, err := showMacro(path, args[1], len(args) == 3)
		if err != nil {
			return "", err
		}
		encoded, err := json.MarshalIndent(macro, "", "  ")
		return string(encoded), err
	}
	if len(args) == 2 && args[0] == "delete" {
		if err := deleteMacro(path, args[1]); err != nil {
			return "", err
		}
		encoded, _ := json.MarshalIndent(map[string]any{"deleted": args[1]}, "", "  ")
		return string(encoded), nil
	}
	return "", usage
}
