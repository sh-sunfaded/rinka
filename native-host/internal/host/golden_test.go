package host

// Golden parity: every trace in testdata/golden.jsonl.gz was recorded from the former
// TypeScript host while the existing suites ran. Each is replayed against the Go code:
//   tool/rpc  - CallTool/HandleRPC with a scripted backend, clock and audit (strict call order)
//   backend   - AddonBackend at frame level with injected timers
//   config    - ValidateEnvironment / LoadToken against a recreated token file

import (
	"bufio"
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

func loadGolden(t *testing.T) []*Object {
	t.Helper()
	f, err := os.Open("../../testdata/golden.jsonl.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(zr)
	sc.Buffer(make([]byte, 0, 1<<20), 64<<20)
	var out []*Object
	for sc.Scan() {
		v, err := jsonv.Parse(sc.Text())
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, v.(*Object))
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// enc tags JS-only values the way the recorder did.
func enc(v any) any {
	switch x := v.(type) {
	case jsonv.Undefined:
		return obj("$js", "undefined")
	case []string:
		out := make([]any, len(x))
		for i, s := range x {
			out[i] = s
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = enc(e)
		}
		return out
	case *Object:
		o := obj()
		for _, k := range x.Keys() {
			o.Set(k, enc(x.Get(k)))
		}
		return o
	}
	return v
}

// dec reverses enc for values handed to the Go code.
func dec(v any) any {
	switch x := v.(type) {
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = dec(e)
		}
		return out
	case *Object:
		if x.Len() == 1 && x.Has("$js") {
			if x.Get("$js") == "undefined" {
				return jsonv.Undefined{}
			}
			panic("unsupported tag " + jsonv.MustStringify(x))
		}
		o := obj()
		for _, k := range x.Keys() {
			o.Set(k, dec(x.Get(k)))
		}
		return o
	}
	return v
}

func js(v any) string { return jsonv.MustStringify(enc(v)) }

// rootOf returns /tmp/<dir> of a recorded temp path.
func rootOf(p string) string {
	parts := strings.SplitN(p, "/", 4)
	if len(parts) < 3 {
		return ""
	}
	return "/" + parts[1] + "/" + parts[2]
}

type subst struct{ from, to string }

func (s subst) apply(text string) string {
	if s.from == "" {
		return text
	}
	return strings.ReplaceAll(text, s.from, s.to)
}

func (s subst) value(v any) any {
	switch x := v.(type) {
	case string:
		return s.apply(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = s.value(e)
		}
		return out
	case *Object:
		o := obj()
		for _, k := range x.Keys() {
			o.Set(k, s.value(x.Get(k)))
		}
		return o
	}
	return v
}

func configFrom(o *Object) *Config {
	c := &Config{
		Host: str(o.Get("host")), Port: int(num(o.Get("port"))), Token: str(o.Get("token")),
		ReadMaxBytes: int(num(o.Get("readMaxBytes"))), SliceChars: int(num(o.Get("sliceChars"))),
		ScreenshotMaxBytes: int(num(o.Get("screenshotMaxBytes"))), HistoryMaxRows: int(num(o.Get("historyMaxRows"))),
		AuditPath: str(o.Get("auditPath")), MacrosPath: str(o.Get("macrosPath")), MacroAdmin: o.Get("macroAdmin") == true,
		WriteTimeoutSec: int(num(o.Get("writeTimeoutSec"))), SudoFill: o.Get("sudoFill") == true,
		FillMaxBytes: int(num(o.Get("fillMaxBytes"))), MacroBudgetSec: int(num(o.Get("macroBudgetSec"))),
	}
	for _, u := range o.Get("sudoFillUrls").([]any) {
		c.SudoFillURLs = append(c.SudoFillURLs, u.(string))
	}
	if n, ok := o.Get("macroMaxResponseBytes").(float64); ok {
		m := int(n)
		c.MacroMaxResponseBytes = &m
	}
	return c
}

func writeSnapshot(t *testing.T, path string, snap *Object) {
	t.Helper()
	switch snap.Get("kind") {
	case "missing":
	case "file":
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		mode := os.FileMode(num(snap.Get("mode")))
		if err := os.WriteFile(path, []byte(str(snap.Get("content"))), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatalf("unsupported snapshot %s", jsonv.MustStringify(snap))
	}
}

func readSnapshot(path string) *Object {
	st, err := os.Lstat(path)
	if err != nil {
		return obj("kind", "missing")
	}
	b, _ := os.ReadFile(path)
	return obj("kind", "file", "mode", float64(st.Mode().Perm()), "content", jsonv.DecodeUTF8(b))
}

// ---- scripted dependencies for tool/rpc traces ----

type script struct {
	t      *testing.T
	events []any
	i      int
	audit  []string
}

func (s *script) next(m string) *Object {
	s.t.Helper()
	if s.i >= len(s.events) {
		s.t.Fatalf("unexpected call %s after the recorded events", m)
	}
	e := s.events[s.i].(*Object)
	s.i++
	if e.Get("m") != m {
		s.t.Fatalf("event %d: Go called %s, TS called %s", s.i-1, m, jsonv.MustStringify(e))
	}
	return e
}

func (s *script) method(m string, args ...any) (any, error) {
	s.t.Helper()
	e := s.next(m)
	if got, want := js(args), jsonv.MustStringify(e.Get("args")); got != want {
		s.t.Fatalf("%s args:\n Go %s\n TS %s", m, got, want)
	}
	if errObj, ok := e.Get("err").(*Object); ok {
		if code, ok := errObj.Get("code").(string); ok {
			return nil, &StructuredError{Message: str(errObj.Get("message")), Code: code, RawCause: str(errObj.Get("rawCause"))}
		}
		return nil, fail(str(errObj.Get("message")))
	}
	return dec(e.Get("ret")), nil
}

func (s *script) obj(m string, args ...any) (*Object, error) {
	v, err := s.method(m, args...)
	if err != nil {
		return nil, err
	}
	o, _ := v.(*Object)
	return o, nil
}

func strs(v any) []string {
	out := []string{}
	for _, e := range v.([]any) {
		out = append(out, e.(string))
	}
	return out
}

func (s *script) GetMode() string            { return str(s.next("getMode").Get("ret")) }
func (s *script) GetCapabilities() []string  { return strs(s.next("getCapabilities").Get("ret")) }
func (s *script) GetStorageAreas() []string  { return strs(s.next("getStorageAreas").Get("ret")) }
func (s *script) ListTabs() (*Object, error) { return s.obj("listTabs") }
func (s *script) ReadTab(id float64, p *PageRequest) (*Object, error) {
	return s.obj("readTab", id, p.object())
}
func (s *script) Screenshot(id float64) (*Object, error) { return s.obj("screenshot", id) }
func (s *script) SearchHistory(q string, l float64) ([]any, error) {
	v, err := s.method("searchHistory", q, l)
	if err != nil {
		return nil, err
	}
	return v.([]any), nil
}
func (s *script) SelectOptions(id float64, sel string) (*Object, error) {
	return s.obj("selectOptions", id, sel)
}
func (s *script) PageProbe(id float64, sel string, l float64) (*Object, error) {
	return s.obj("pageProbe", id, sel, l)
}
func (s *script) TableRead(id float64, sel string, l float64) (*Object, error) {
	return s.obj("tableRead", id, sel, l)
}
func (s *script) WaitTab(id float64, u, x any, sec float64) (*Object, error) {
	return s.obj("waitTab", id, u, x, sec)
}
func (s *script) FetchURL(u, m string, h []any, p *PageRequest) (*Object, error) {
	return s.obj("fetchUrl", u, m, h, p.object())
}
func (s *script) FetchPage(id float64, u, m string, p *PageRequest) (*Object, error) {
	return s.obj("fetchPage", id, u, m, p.object())
}
func (s *script) ReadStorage(id float64, k, a string, db, st any, p *PageRequest) (*Object, error) {
	return s.obj("readStorage", id, k, a, db, st, p.object())
}
func (s *script) OpenTab(u string, a bool) (*Object, error) { return s.obj("openTab", u, a) }
func (s *script) CloseTab(id float64) (*Object, error)      { return s.obj("closeTab", id) }
func (s *script) ActivateTab(id float64) (*Object, error)   { return s.obj("activateTab", id) }
func (s *script) NavigateTab(id float64, u string) (*Object, error) {
	return s.obj("navigateTab", id, u)
}
func (s *script) ReloadTab(id float64, b bool) (*Object, error) { return s.obj("reloadTab", id, b) }
func (s *script) GoTab(id float64, d string) (*Object, error)   { return s.obj("goTab", id, d) }
func (s *script) PageClick(id float64, target *Object) (*Object, error) {
	return s.obj("pageClick", id, target)
}
func (s *script) PageFill(id float64, f []any, sudo bool, urls []string) (*Object, error) {
	return s.obj("pageFill", id, f, obj("fill", sudo, "urls", enc(urls)))
}
func (s *script) PageScroll(id float64, d string, a float64) (*Object, error) {
	return s.obj("pageScroll", id, d, a)
}
func (s *script) PageKey(id float64, k string, n float64) (*Object, error) {
	return s.obj("pageKey", id, k, n)
}

func (s *script) Record(tool string, args *Object, tag *AuditTag) {
	s.t.Helper()
	if e := s.next("audit"); e.Get("tool") != tool {
		s.t.Fatalf("audit tool: Go %s, TS %s", tool, jsonv.MustStringify(e))
	}
	s.audit = append(s.audit, AuditEntry("TS", tool, args, tag))
}

func (s *script) now() float64 { return num(s.next("now").Get("ret")) }

const oldTokenHint = "rinka-host.sh token"

// macroAddGuardCategory derives intentional Go diagnostic categories for recorded guard calls.
// Other traces retain strict TypeScript parity unless separately reviewed.
func macroAddGuardCategory(tr *Object) string {
	input := record(tr.Get("input"))
	if str(tr.Get("kind")) != "tool" || str(input.Get("name")) != "macro_add" {
		return ""
	}
	events, ok := tr.Get("events").([]any)
	if !ok {
		return ""
	}
	for _, raw := range events {
		event := record(raw)
		if event.Get("m") != "getMode" {
			continue
		}
		if str(event.Get("ret")) != "write" {
			return "MACRO_WRITE_REQUIRED"
		}
		if record(tr.Get("config")).Get("macroAdmin") != true {
			return "MACRO_ADMIN_DENIED"
		}
		return ""
	}
	return ""
}

func replayCall(t *testing.T, tr *Object) {
	kind := tr.Get("kind")
	cfg := configFrom(tr.Get("config").(*Object))
	sub := subst{}
	macrosPath, hasMacros := tr.Get("macrosPath").(string)
	if hasMacros {
		sub = subst{rootOf(macrosPath), t.TempDir()}
		cfg.MacrosPath = sub.apply(macrosPath)
		writeSnapshot(t, cfg.MacrosPath, tr.Get("macrosBefore").(*Object))
	}
	s := &script{t: t, events: tr.Get("events").([]any)}
	deps := &ToolDeps{Config: cfg, Audit: s, Backend: s, Now: s.now}
	input := sub.value(dec(tr.Get("input")))

	var got string
	var gotErr error
	if kind == "tool" {
		in := input.(*Object)
		r, err := CallTool(str(in.Get("name")), in.Get("args"), deps)
		if err == nil {
			got = jsonv.MustStringify(r)
		}
		gotErr = err
	} else {
		r := HandleRPC(input, deps)
		if r == nil {
			got = "null"
		} else {
			got = jsonv.MustStringify(r)
		}
	}
	if s.i != len(s.events) {
		t.Fatalf("Go stopped after %d of %d events; next TS event %s", s.i, len(s.events), jsonv.MustStringify(s.events[s.i]))
	}
	if want, ok := tr.Get("result").(string); ok {
		if gotErr != nil {
			t.Fatalf("Go error %q, TS result %s", gotErr.Error(), want)
		}
		if want = sub.apply(want); got != want {
			t.Fatalf("result:\n Go %s\n TS %s", got, want)
		}
	} else {
		e := tr.Get("error").(*Object)
		if gotErr == nil {
			t.Fatalf("Go result %s, TS error %s", got, jsonv.MustStringify(e))
		}
		if category := macroAddGuardCategory(tr); category != "" {
			requireMacroCategory(t, gotErr, category)
		} else {
			if want := sub.apply(str(e.Get("message"))); gotErr.Error() != want {
				t.Fatalf("error:\n Go %s\n TS %s", gotErr.Error(), want)
			}
			gotS := "null"
			if se := ToStructuredError(gotErr); se != nil {
				gotS = jsonv.MustStringify(se)
			}
			if want := jsonv.MustStringify(tr.Get("structured")); gotS != want {
				t.Fatalf("structured:\n Go %s\n TS %s", gotS, want)
			}
		}
	}
	wantAudit := []string{}
	for _, l := range tr.Get("audit").([]any) {
		wantAudit = append(wantAudit, sub.apply(l.(string)))
	}
	if strings.Join(s.audit, "\n") != strings.Join(wantAudit, "\n") {
		t.Fatalf("audit:\n Go %v\n TS %v", s.audit, wantAudit)
	}
	if hasMacros {
		want := jsonv.MustStringify(sub.value(tr.Get("macrosAfter")))
		if got := jsonv.MustStringify(readSnapshot(cfg.MacrosPath)); got != want {
			t.Fatalf("macros file after:\n Go %s\n TS %s", got, want)
		}
	}
}

// ---- frame-level backend replay ----

type callResult struct {
	v   any
	err error
}

func replayBackend(t *testing.T, tr *Object) {
	sends := make(chan string, 16)
	var sendErr error
	var timers []func()
	after := func(d time.Duration, f func()) func() {
		if d != BackendCallTimeout {
			t.Fatalf("timer %v, want %v", d, BackendCallTimeout)
		}
		timers = append(timers, f)
		return func() {}
	}
	var b *AddonBackend
	b = NewAddonBackend(func(o *Object) error {
		sends <- jsonv.MustStringify(o)
		return sendErr
	}, after)
	events := tr.Get("events").([]any)
	done := map[float64]chan callResult{}
	var pending []string
	for n, ev := range events {
		e := ev.(*Object)
		switch e.Get("ev") {
		case "call":
			i := num(e.Get("i"))
			sendErr = nil
			// a "send" with "threw" makes the next send fail
			if n+1 < len(events) {
				if th, ok := events[n+1].(*Object).Get("threw").(*Object); ok {
					sendErr = fail(str(th.Get("message")))
				}
			}
			ch := make(chan callResult, 1)
			done[i] = ch
			args := dec(e.Get("args")).([]any)
			go func() { v, err := invokeBackend(b, str(e.Get("m")), args); ch <- callResult{v, err} }()
			select {
			case f := <-sends:
				pending = append(pending, f)
			case r := <-ch:
				ch <- r
			case <-time.After(5 * time.Second):
				t.Fatalf("call %v neither sent nor returned", i)
			}
		case "send":
			if len(pending) == 0 {
				t.Fatalf("event %d: TS sent %s, Go sent nothing", n, str(e.Get("frame")))
			}
			if got, want := pending[0], str(e.Get("frame")); got != want {
				t.Fatalf("frame:\n Go %s\n TS %s", got, want)
			}
			pending = pending[1:]
		case "recv":
			b.OnMessage(dec(e.Get("msg")))
		case "timeout":
			id := int(num(e.Get("id")))
			if id < 1 || id > len(timers) {
				t.Fatalf("no timer for request %d", id)
			}
			timers[id-1]()
		case "get":
			var got any
			switch str(e.Get("m")) {
			case "getMode":
				got = b.GetMode()
			case "getCapabilities":
				got = b.GetCapabilities()
			case "getStorageAreas":
				got = b.GetStorageAreas()
			}
			if g, w := js(got), jsonv.MustStringify(e.Get("ret")); g != w {
				t.Fatalf("event %d %s: Go %s, TS %s", n, str(e.Get("m")), g, w)
			}
		case "ret", "err":
			var r callResult
			select {
			case r = <-done[num(e.Get("i"))]:
			case <-time.After(5 * time.Second):
				t.Fatalf("call %v did not finish", e.Get("i"))
			}
			if e.Get("ev") == "ret" {
				if r.err != nil {
					t.Fatalf("call %v: Go error %q, TS %s", e.Get("i"), r.err.Error(), jsonv.MustStringify(e.Get("value")))
				}
				if g, w := js(r.v), jsonv.MustStringify(e.Get("value")); g != w {
					t.Fatalf("call %v:\n Go %s\n TS %s", e.Get("i"), g, w)
				}
			} else {
				if r.err == nil {
					t.Fatalf("call %v: Go %s, TS error %s", e.Get("i"), js(r.v), jsonv.MustStringify(e))
				}
				g := obj("message", r.err.Error())
				if se, ok := r.err.(*StructuredError); ok {
					g.Set("code", se.Code).Set("rawCause", se.RawCause)
				}
				w := obj("message", e.Get("message"))
				if e.Has("code") {
					w.Set("code", e.Get("code")).Set("rawCause", e.Get("rawCause"))
				}
				if js(g) != js(w) {
					t.Fatalf("call %v error:\n Go %s\n TS %s", e.Get("i"), js(g), js(w))
				}
			}
		default:
			t.Fatalf("unknown event %s", jsonv.MustStringify(e))
		}
	}
	if len(pending) != 0 {
		t.Fatalf("Go sent unexpected frames %v", pending)
	}
}

func pageArg(v any) *PageRequest {
	o, ok := v.(*Object)
	if !ok {
		return nil
	}
	return &PageRequest{num(o.Get("offset")), num(o.Get("limit")), o.Get("explicit") == true}
}

func argAt(args []any, i int) any {
	if i < len(args) {
		return args[i]
	}
	return jsonv.Undefined{}
}

func invokeBackend(b *AddonBackend, m string, a []any) (any, error) {
	at := func(i int) any { return argAt(a, i) }
	switch m {
	case "listTabs":
		return b.ListTabs()
	case "readTab":
		return b.ReadTab(num(at(0)), pageArg(at(1)))
	case "screenshot":
		return b.Screenshot(num(at(0)))
	case "searchHistory":
		return b.SearchHistory(str(at(0)), num(at(1)))
	case "selectOptions":
		return b.SelectOptions(num(at(0)), str(at(1)))
	case "pageProbe":
		return b.PageProbe(num(at(0)), str(at(1)), num(at(2)))
	case "tableRead":
		return b.TableRead(num(at(0)), str(at(1)), num(at(2)))
	case "waitTab":
		return b.WaitTab(num(at(0)), at(1), at(2), num(at(3)))
	case "fetchUrl":
		h, _ := at(2).([]any)
		return b.FetchURL(str(at(0)), str(at(1)), h, pageArg(at(3)))
	case "fetchPage":
		return b.FetchPage(num(at(0)), str(at(1)), str(at(2)), pageArg(at(3)))
	case "readStorage":
		return b.ReadStorage(num(at(0)), str(at(1)), str(at(2)), at(3), at(4), pageArg(at(5)))
	case "openTab":
		return b.OpenTab(str(at(0)), at(1) == true)
	case "closeTab":
		return b.CloseTab(num(at(0)))
	case "activateTab":
		return b.ActivateTab(num(at(0)))
	case "navigateTab":
		return b.NavigateTab(num(at(0)), str(at(1)))
	case "reloadTab":
		return b.ReloadTab(num(at(0)), at(1) == true)
	case "goTab":
		return b.GoTab(num(at(0)), str(at(1)))
	case "pageClick":
		return b.PageClick(num(at(0)), at(1).(*Object))
	case "pageFill":
		f, _ := at(1).([]any)
		sudo := at(2).(*Object)
		var urls []string
		for _, u := range sudo.Get("urls").([]any) {
			urls = append(urls, u.(string))
		}
		return b.PageFill(num(at(0)), f, sudo.Get("fill") == true, urls)
	case "pageScroll":
		return b.PageScroll(num(at(0)), str(at(1)), num(at(2)))
	case "pageKey":
		return b.PageKey(num(at(0)), str(at(1)), num(at(2)))
	}
	panic("unknown backend method " + m)
}

// ---- config replay ----

func replayConfig(t *testing.T, tr *Object) {
	sub := subst{rootOf(str(tr.Get("home"))), t.TempDir()}
	env := Env{}
	envObj := tr.Get("env").(*Object)
	for _, k := range envObj.Keys() {
		env.Set(k, sub.apply(str(envObj.Get(k))))
	}
	home := sub.apply(str(tr.Get("home")))
	writeSnapshot(t, sub.apply(str(tr.Get("tokenPath"))), tr.Get("token").(*Object))
	var got any
	var err error
	if tr.Get("kind") == "config" {
		var c *Config
		if c, err = ValidateEnvironment(env, home); err == nil {
			got = c.Object()
		}
	} else {
		got, err = LoadToken(env, home)
	}
	if want, ok := tr.Get("error").(*Object); ok {
		w := strings.ReplaceAll(sub.apply(str(want.Get("message"))), oldTokenHint, "rinka-host token")
		if err == nil || err.Error() != w {
			t.Fatalf("error:\n Go %v\n TS %s", err, w)
		}
		return
	}
	if err != nil {
		t.Fatalf("Go error %q", err.Error())
	}
	if g, w := js(got), jsonv.MustStringify(sub.value(tr.Get("result"))); g != w {
		t.Fatalf("result:\n Go %s\n TS %s", g, w)
	}
}

func TestGoldenParity(t *testing.T) {
	traces := loadGolden(t)
	if len(traces) < 400 {
		t.Fatalf("only %d traces", len(traces))
	}
	counts := map[string]int{}
	for i, tr := range traces {
		kind := str(tr.Get("kind"))
		counts[kind]++
		name := kind + "/" + itoa(counts[kind])
		t.Run(name, func(t *testing.T) {
			switch kind {
			case "tool", "rpc":
				replayCall(t, tr)
			case "backend":
				replayBackend(t, tr)
			case "config", "loadToken":
				replayConfig(t, tr)
			default:
				t.Fatalf("trace %d: unknown kind %s", i, kind)
			}
		})
	}
}
