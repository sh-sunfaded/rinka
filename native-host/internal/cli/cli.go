// Package cli implements the rinka-host command line (host, token, macro, check, diagnose).
package cli

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/host"
)

// Env gives the CLI its process boundaries; tests inject fakes.
type Env struct {
	Args   []string
	Getenv func(string) (string, bool)
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
	// RunHost starts the native host (no CLI subcommand).
	RunHost func() int
	Net     Network
}

func (e *Env) get(k string) string { v, _ := e.Getenv(k); return v }

// orDefault mirrors bash ${VAR:-default}.
func (e *Env) orDefault(k, def string) string {
	if v := e.get(k); v != "" {
		return v
	}
	return def
}

func (e *Env) tokenPath() string {
	return e.orDefault("RINKA_TOKEN_PATH", e.get("HOME")+"/.config/rinka/token")
}

// Main dispatches like the former launcher: unknown arguments (Firefox passes the
// manifest path and extension id) start the host.
func Main(e *Env) int {
	sub := ""
	if len(e.Args) > 0 {
		sub = e.Args[0]
	}
	switch sub {
	case "token":
		return token(e)
	case "macro":
		return macro(e, e.Args[1:])
	case "check":
		return check(e, e.Args[1:])
	case "diagnose":
		return diagnose(e, e.Args[1:])
	}
	return e.RunHost()
}

func token(e *Env) int {
	path := e.tokenPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		fmt.Fprintln(e.Stderr, "rinka: "+err.Error())
		return 1
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		fmt.Fprintln(e.Stderr, "rinka: "+err.Error())
		return 1
	}
	data := base64.StdEncoding.EncodeToString(raw[:]) + "\n"
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		fmt.Fprintln(e.Stderr, "rinka: "+err.Error())
		return 1
	}
	if err := os.Chmod(path, 0o600); err != nil {
		fmt.Fprintln(e.Stderr, "rinka: "+err.Error())
		return 1
	}
	fmt.Fprintln(e.Stdout, "rinka: トークンを "+path+" に生成しました（0600）")
	return 0
}

func macro(e *Env, args []string) int {
	home := e.get("HOME")
	if home == "" {
		fmt.Fprintln(e.Stderr, "rinka: HOMEが未設定です")
		return 1
	}
	path, ok := e.Getenv("RINKA_MACROS_PATH")
	if !ok {
		path = host.MacroPathForHome(home)
	}
	if !filepath.IsAbs(path) {
		fmt.Fprintln(e.Stderr, "rinka: macro 保存先は絶対pathにしてください")
		return 1
	}
	out, err := host.MacroCLI(args, path, e.Stdin)
	if err != nil {
		fmt.Fprintln(e.Stderr, err.Error())
		return 1
	}
	fmt.Fprintln(e.Stdout, out)
	return 0
}

// resolveToken mirrors the launcher: RINKA_TOKEN, else the token file with blanks removed.
func resolveToken(e *Env) (tok, src string, exists bool) {
	if t := e.get("RINKA_TOKEN"); t != "" {
		return t, "環境変数 RINKA_TOKEN", true
	}
	path := e.tokenPath()
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() {
		return "", path, false
	}
	b, _ := os.ReadFile(path)
	t := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, string(b))
	return t, path, true
}

func localURL(e *Env) string {
	h := e.orDefault("RINKA_HOST", "127.0.0.1")
	if strings.Contains(h, ":") {
		h = "[" + h + "]"
	}
	return "http://" + h + ":" + e.orDefault("RINKA_PORT", "8765") + "/mcp"
}
