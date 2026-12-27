package host

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

func parse(t *testing.T, s string) any {
	t.Helper()
	v, err := jsonv.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

const simpleSteps = `[{"call":"list_tabs","args":{}}]`
const secretSteps = `[{"call":"open_tab","tab":"t1","args":{"url":"https://example.invalid/"}},` +
	`{"call":"page_fill","tab":"t1","args":{"fields":[{"selector":"#q","value":"fill-secret-value"}]}},` +
	`{"call":"fetch_url","args":{"url":"https://example.invalid/","headers":[{"name":"Authorization","value":"header-secret-value"}]}}]`

func macroPath(t *testing.T) string {
	return MacroPathForHome(t.TempDir())
}

func mustErr(t *testing.T, err error, contains string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), contains) {
		t.Fatalf("error %v, want %q", err, contains)
	}
}

func listJSON(t *testing.T, path string) string {
	t.Helper()
	l, err := ListMacros(path)
	if err != nil {
		t.Fatal(err)
	}
	return jsonv.MustStringify(l)
}

func TestMacroCRUD(t *testing.T) {
	path := macroPath(t)
	if got := listJSON(t, path); got != "[]" {
		t.Fatal(got)
	}
	s, err := AddMacro(path, "demo", parse(t, simpleSteps))
	if err != nil || jsonv.MustStringify(s) != `{"name":"demo","stepCount":1,"mode":"0600"}` {
		t.Fatalf("%v %v", s, err)
	}
	st, _ := os.Stat(path)
	dirSt, _ := os.Stat(filepath.Dir(path))
	if st.Mode().Perm() != 0o600 || dirSt.Mode().Perm()&0o077 != 0 {
		t.Fatalf("modes %v %v", st.Mode(), dirSt.Mode())
	}
	if got := listJSON(t, path); got != `[{"name":"demo","stepCount":1,"mode":"0600"}]` {
		t.Fatal(got)
	}
	shown, _ := ShowMacro(path, "demo", true)
	if jsonv.MustStringify(shown) != `{"name":"demo","steps":`+simpleSteps+`}` {
		t.Fatal(jsonv.MustStringify(shown))
	}
	b, _ := os.ReadFile(path)
	if string(b) != "{\n  \"version\": 1,\n  \"macros\": [\n    {\n      \"name\": \"demo\",\n      \"steps\": [\n        {\n          \"call\": \"list_tabs\",\n          \"args\": {}\n        }\n      ]\n    }\n  ]\n}\n" {
		t.Fatalf("file text %q", b)
	}
	_, err = AddMacro(path, "demo", parse(t, simpleSteps))
	requireMacroCategory(t, err, "MACRO_INVALID")
	for _, name := range []string{"", "1demo", "Demo", "-demo", "_demo", strings.Repeat("a", 65), "a b", "a/b", "dé"} {
		_, err := AddMacro(path, name, parse(t, simpleSteps))
		requireMacroCategory(t, err, "MACRO_INVALID")
	}
	for _, name := range []string{strings.Repeat("a", 64), "a_b-c9"} {
		if got, err := ValidateMacroName(name); err != nil || got != name {
			t.Fatal(name)
		}
	}
	if err := DeleteMacro(path, "demo"); err != nil {
		t.Fatal(err)
	}
	if got := listJSON(t, path); got != "[]" {
		t.Fatal(got)
	}
	_, err = ShowMacro(path, "demo", false)
	mustErr(t, err, "見つかりません")
	mustErr(t, DeleteMacro(path, "demo"), "見つかりません")
}

func TestMacroMask(t *testing.T) {
	path := macroPath(t)
	if _, err := AddMacro(path, "secret", parse(t, secretSteps)); err != nil {
		t.Fatal(err)
	}
	masked, _ := ShowMacro(path, "secret", false)
	want := `{"name":"secret","steps":[{"call":"open_tab","tab":"t1","args":{"url":"https://example.invalid/"}},` +
		`{"call":"page_fill","tab":"t1","args":{"fields":[{"selector":"#q","value":"***"}]}},` +
		`{"call":"fetch_url","args":{"url":"https://example.invalid/","headers":[{"name":"Authorization","value":"***"}]}}]}`
	if got := jsonv.MustStringify(masked); got != want {
		t.Fatalf("masked %s", got)
	}
	if strings.Contains(listJSON(t, path), "secret-value") {
		t.Fatal("list leaked a value")
	}
	revealed, _ := ShowMacro(path, "secret", true)
	if jsonv.MustStringify(revealed) != `{"name":"secret","steps":`+secretSteps+`}` {
		t.Fatal("reveal must return the stored steps")
	}
}

func TestMacroLimits(t *testing.T) {
	path := macroPath(t)
	_, err := AddMacro(path, "empty", parse(t, "[]"))
	requireMacroCategory(t, err, "MACRO_INVALID")
	_, err = AddMacro(path, "many", parse(t, "["+strings.Repeat(`{"call":"list_tabs","args":{}},`, 20)+`{"call":"list_tabs","args":{}}]`))
	requireMacroCategory(t, err, "MACRO_INVALID")
	_, err = AddMacro(path, "bad", parse(t, `[{"call":"list_tabs"}]`))
	requireMacroCategory(t, err, "MACRO_INVALID")
	for i := 0; i < 100; i++ {
		if _, err := AddMacro(path, "m"+itoa(i), parse(t, simpleSteps)); err != nil {
			t.Fatal(err)
		}
	}
	l, _ := ListMacros(path)
	if len(l) != 100 {
		t.Fatal(len(l))
	}
	_, err = AddMacro(path, "overflow", parse(t, simpleSteps))
	requireMacroCategory(t, err, "MACRO_INVALID")
	big := macroPath(t)
	_, err = AddMacro(big, "big", parse(t, `[{"call":"list_tabs","args":{"padding":"`+strings.Repeat("x", 1024*1024)+`"}}]`))
	requireMacroCategory(t, err, "MACRO_STORE_WRITE")
	if _, err := os.Stat(big); err == nil {
		t.Fatal("oversized store must not be written")
	}
}

func TestMacroRefusesSymlinksAndModes(t *testing.T) {
	home := t.TempDir()
	path := MacroPathForHome(home)
	outside := filepath.Join(home, "outside.json")
	os.WriteFile(outside, []byte("{\"version\":1,\"macros\":[]}\n"), 0o600)
	os.MkdirAll(filepath.Dir(path), 0o700)
	os.Symlink(outside, path)
	_, err := ListMacros(path)
	mustErr(t, err, "symlink")
	_, err = AddMacro(path, "demo", parse(t, simpleSteps))
	requireMacroCategory(t, err, "MACRO_STORE_READ")
	if b, _ := os.ReadFile(outside); string(b) != "{\"version\":1,\"macros\":[]}\n" {
		t.Fatal("symlink target changed")
	}

	modePath := macroPath(t)
	os.MkdirAll(filepath.Dir(modePath), 0o700)
	os.WriteFile(modePath, []byte("{\"version\":1,\"macros\":[]}\n"), 0o644)
	os.Chmod(modePath, 0o644)
	_, err = ListMacros(modePath)
	mustErr(t, err, "0600")
	_, err = AddMacro(modePath, "demo", parse(t, simpleSteps))
	requireMacroCategory(t, err, "MACRO_STORE_READ")

	parentHome := t.TempDir()
	real := filepath.Join(parentHome, "real")
	os.MkdirAll(real, 0o700)
	os.MkdirAll(filepath.Join(parentHome, ".config"), 0o700)
	os.Symlink(real, filepath.Join(parentHome, ".config", "rinka"))
	_, err = ListMacros(MacroPathForHome(parentHome))
	mustErr(t, err, "symlink")

	_, err = ListMacros("relative/macros.json")
	mustErr(t, err, "絶対path")
}

func TestMacroCorruptFilesAreKept(t *testing.T) {
	path := macroPath(t)
	os.MkdirAll(filepath.Dir(path), 0o700)
	cases := []struct{ content, msg string }{
		{"{not json\n", "rinka: macros.json のJSONを解釈できません: Expected property name or '}' in JSON at position 1 (line 1 column 2)"},
		{`{"version":2,"macros":[]}` + "\n", "rinka: macros.json の version は 1、macros は配列にしてください"},
		{`{"version":1,"macros":[],"extra":true}` + "\n", "rinka: macros.json の最上位は version と macros だけにしてください"},
		{`{"version":1,"macros":[{"name":"Bad","steps":` + simpleSteps + `}]}` + "\n", "rinka: macros.json に不正な macro または step があります"},
		{`{"version":1,"macros":[{"name":"dup","steps":` + simpleSteps + `},{"name":"dup","steps":` + simpleSteps + `}]}` + "\n", "rinka: macros.json に重複した名前があります: dup"},
		{`{"version":1,"macros":[{"name":"empty","steps":[]}]}` + "\n", "rinka: steps は1〜20件の配列で指定してください"},
	}
	for _, c := range cases {
		os.WriteFile(path, []byte(c.content), 0o600)
		_, err := ListMacros(path)
		if err == nil || err.Error() != c.msg {
			t.Fatalf("list %q: %v", c.content, err)
		}
		_, err1 := ShowMacro(path, "demo", false)
		err2 := DeleteMacro(path, "demo")
		_, err3 := AddMacro(path, "new", parse(t, simpleSteps))
		if err1 == nil || err2 == nil || err3 == nil {
			t.Fatalf("corrupt %q accepted", c.content)
		}
		if b, _ := os.ReadFile(path); string(b) != c.content {
			t.Fatal("corrupt file changed")
		}
	}
	big := `{"version":1,"macros":[],"padding":"` + strings.Repeat("x", 1024*1024) + `"}`
	os.WriteFile(path, []byte(big), 0o600)
	_, err := ListMacros(path)
	mustErr(t, err, "1MB")
}

func TestMacroConcurrentAdds(t *testing.T) {
	path := macroPath(t)
	var wg sync.WaitGroup
	errs := make([]error, 18)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); _, errs[i] = AddMacro(path, "m"+itoa(i), parse(t, simpleSteps)) }(i)
	}
	for i := 16; i < 18; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); _, errs[i] = AddMacro(path, "same", parse(t, simpleSteps)) }(i)
	}
	wg.Wait()
	for i := 0; i < 16; i++ {
		if errs[i] != nil {
			t.Fatal(errs[i])
		}
	}
	if (errs[16] == nil) == (errs[17] == nil) {
		t.Fatalf("exactly one duplicate add must win: %v %v", errs[16], errs[17])
	}
	l, _ := ListMacros(path)
	var names []string
	for _, m := range l {
		names = append(names, str(record(m).Get("name")))
	}
	sort.Strings(names)
	if len(names) != 17 {
		t.Fatal(names)
	}
	entries, _ := os.ReadDir(filepath.Dir(path))
	if len(entries) != 1 || entries[0].Name() != "macros.json" {
		t.Fatalf("leftover files %v", entries)
	}
}

func TestMacroCLI(t *testing.T) {
	path := macroPath(t)
	out, err := MacroCLI([]string{"add", "secret", "-"}, path, strings.NewReader(`{"steps":`+secretSteps+`}`))
	if err != nil || out != "{\n  \"name\": \"secret\",\n  \"stepCount\": 3,\n  \"mode\": \"0600\"\n}" {
		t.Fatalf("%q %v", out, err)
	}
	file := filepath.Join(t.TempDir(), "steps.json")
	os.WriteFile(file, []byte(simpleSteps), 0o600)
	if _, err := MacroCLI([]string{"add", "simple", file}, path, nil); err != nil {
		t.Fatal(err)
	}
	out, _ = MacroCLI([]string{"show", "secret"}, path, nil)
	if strings.Contains(out, "secret-value") || !strings.Contains(out, `"value": "***"`) {
		t.Fatal(out)
	}
	out, _ = MacroCLI([]string{"show", "secret", "--reveal"}, path, nil)
	if !strings.Contains(out, "fill-secret-value") {
		t.Fatal(out)
	}
	out, _ = MacroCLI([]string{"list"}, path, nil)
	if !strings.Contains(out, `"name": "simple"`) {
		t.Fatal(out)
	}
	out, err = MacroCLI([]string{"delete", "simple"}, path, nil)
	if err != nil || out != "{\n  \"deleted\": \"simple\"\n}" {
		t.Fatal(out, err)
	}
	usage := "rinka: usage: macro add NAME [JSON_FILE|-] | macro list | macro show NAME [--reveal] | macro delete NAME"
	for _, args := range [][]string{{}, {"list", "x"}, {"show", "a", "--x"}, {"nope"}} {
		if _, err := MacroCLI(args, path, nil); err == nil || err.Error() != usage {
			t.Fatalf("%v: %v", args, err)
		}
	}
	_, err = MacroCLI([]string{"add", "x", "-"}, path, strings.NewReader(`{"other":1}`))
	mustErr(t, err, "steps 配列")
	_, err = MacroCLI([]string{"add", "x", "-"}, path, strings.NewReader(`[`))
	if err == nil || err.Error() != "rinka: macro 入力のJSONを解釈できません: Unexpected end of JSON input" {
		t.Fatal(err)
	}
	_, err = MacroCLI([]string{"add", "x", filepath.Join(t.TempDir(), "missing.json")}, path, nil)
	mustErr(t, err, "ENOENT: no such file or directory, open '")
}
