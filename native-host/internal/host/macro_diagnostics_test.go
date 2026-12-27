package host

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

func macroDiagnosticDeps(t *testing.T, mode string, admin bool) *ToolDeps {
	t.Helper()
	d := testDeps(t)
	d.Config.MacrosPath = macroPath(t)
	d.Config.MacroAdmin = admin
	d.Backend.(*stubBackend).mode = mode
	return d
}

func macroDiagnosticArgs(t *testing.T) *Object {
	t.Helper()
	return obj("name", "demo", "steps", parse(t, simpleSteps))
}

func requireMacroCategory(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected %s", want)
	}
	structured := ToStructuredError(err)
	if structured == nil {
		t.Fatalf("error is not classified as %s", want)
	}
	if got := str(structured.Get("code")); got != want {
		t.Fatalf("category %q, want %q", got, want)
	}
	wantMessage := categoryErrorMessages[want]
	if got := str(structured.Get("message")); got != wantMessage {
		t.Fatalf("message %q, want fixed message %q", got, wantMessage)
	}
	if err.Error() != wantMessage {
		t.Fatalf("error text %q, want fixed message %q", err.Error(), wantMessage)
	}
	if structured.Has("rawCause") {
		t.Fatal("classified macro error exposed a raw cause")
	}
}

func TestMacroWriteModeCategory(t *testing.T) {
	d := macroDiagnosticDeps(t, "read", true)
	_, err := CallTool("macro_add", macroDiagnosticArgs(t), d)
	requireMacroCategory(t, err, "MACRO_WRITE_REQUIRED")
}

func TestMacroAdminCategory(t *testing.T) {
	d := macroDiagnosticDeps(t, "write", false)
	_, err := CallTool("macro_add", macroDiagnosticArgs(t), d)
	requireMacroCategory(t, err, "MACRO_ADMIN_DENIED")
}

func TestMacroInvalidCategory(t *testing.T) {
	d := macroDiagnosticDeps(t, "write", true)
	args := macroDiagnosticArgs(t)
	args.Set("name", "Bad")
	_, err := CallTool("macro_add", args, d)
	requireMacroCategory(t, err, "MACRO_INVALID")
}

func macroStoreReadDeps(t *testing.T) *ToolDeps {
	t.Helper()
	d := macroDiagnosticDeps(t, "write", true)
	path := filepath.Join(t.TempDir(), "path-secret", "macros.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{\"version\":1,\"macros\":[]}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	d.Config.MacrosPath = path
	return d
}

func TestMacroStoreReadCategory(t *testing.T) {
	d := macroStoreReadDeps(t)
	_, err := CallTool("macro_add", macroDiagnosticArgs(t), d)
	requireMacroCategory(t, err, "MACRO_STORE_READ")
}

func TestMacroErrorRPCOmitsRawCause(t *testing.T) {
	d := macroStoreReadDeps(t)
	resp := HandleRPC(obj(
		"jsonrpc", "2.0",
		"id", 1.0,
		"method", "tools/call",
		"params", obj("name", "macro_add", "arguments", macroDiagnosticArgs(t)),
	), d)
	text := jsonv.MustStringify(resp)
	if !strings.Contains(text, `"code":"MACRO_STORE_READ"`) {
		t.Fatal("RPC response omitted the macro error category")
	}
	if strings.Contains(text, "path-secret") || strings.Contains(text, "rawCause") {
		t.Fatal("RPC response exposed raw error details")
	}
}

func TestMacroStoreWriteCategory(t *testing.T) {
	d := macroDiagnosticDeps(t, "write", true)
	steps := parse(t, `[{"call":"list_tabs","args":{"padding":"`+strings.Repeat("x", 1024*1024)+`"}}]`)
	_, err := CallTool("macro_add", obj("name", "big", "steps", steps), d)
	requireMacroCategory(t, err, "MACRO_STORE_WRITE")
}

func TestMacroStoreLockCategory(t *testing.T) {
	d := macroDiagnosticDeps(t, "write", true)
	if err := os.MkdirAll(filepath.Dir(d.Config.MacrosPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(d.Config.MacrosPath+".lock", []byte("held"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := CallTool("macro_add", macroDiagnosticArgs(t), d)
	requireMacroCategory(t, err, "MACRO_STORE_LOCK")
}

func TestMacroDiagnosticSuccessAndCleanup(t *testing.T) {
	d := macroDiagnosticDeps(t, "write", true)
	if _, err := CallTool("macro_add", macroDiagnosticArgs(t), d); err != nil {
		t.Fatal(err)
	}
	if _, err := CallTool("macro_show", obj("name", "demo"), d); err != nil {
		t.Fatal(err)
	}
	if _, err := CallTool("macro_delete", obj("name", "demo"), d); err != nil {
		t.Fatal(err)
	}
	macros, err := ListMacros(d.Config.MacrosPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(macros) != 0 {
		t.Fatal("macro cleanup left saved entries")
	}
}
