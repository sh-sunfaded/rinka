package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const token = "e2e-token-0123456789abcdef0123456789abcdef"

func build(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "rinka-host")
	cmd := exec.Command("go", "build", "-trimpath", "-o", bin, ".")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	return bin
}

func readFrame(t *testing.T, r io.Reader) map[string]any {
	t.Helper()
	head := make([]byte, 4)
	if _, err := io.ReadFull(r, head); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, binary.LittleEndian.Uint32(head))
	if _, err := io.ReadFull(r, body); err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("stdout carried a non-JSON frame %q", body)
	}
	return m
}

func writeFrame(w io.Writer, s string) {
	head := make([]byte, 4)
	binary.LittleEndian.PutUint32(head, uint32(len(s)))
	w.Write(append(head, s...))
}

func rpc(t *testing.T, port int, auth, body string) (int, string) {
	req, _ := http.NewRequest("POST", "http://127.0.0.1:"+strconv.Itoa(port)+"/mcp", strings.NewReader(body))
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

type proc struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.Reader
	stderr *bytes.Buffer
	port   int
}

func start(t *testing.T, bin string, args ...string) *proc {
	home := t.TempDir()
	cmd := exec.Command(bin, args...)
	// no Node on PATH: the host must not need it
	cmd.Env = []string{"HOME=" + home, "PATH=/nonexistent", "RINKA_TOKEN=" + token, "RINKA_PORT=0"}
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	h := &proc{cmd: cmd, stdin: stdin, stdout: stdout, stderr: &bytes.Buffer{}}
	cmd.Stderr = h.stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill() })
	ready := readFrame(t, stdout)
	if ready["t"] != "ready" {
		t.Fatal(ready)
	}
	h.port = int(ready["port"].(float64))
	if cfg := readFrame(t, stdout); cfg["t"] != "cfg" || cfg["writeTimeoutSec"] != 1800.0 {
		t.Fatal(cfg)
	}
	return h
}

func (h *proc) wait(t *testing.T) int {
	done := make(chan error, 1)
	go func() { done <- h.cmd.Wait() }()
	select {
	case <-done:
		return h.cmd.ProcessState.ExitCode()
	case <-time.After(5 * time.Second):
		t.Fatal("host did not exit")
	}
	return -1
}

func TestEndToEnd(t *testing.T) {
	bin := build(t)
	h := start(t, bin, "/path/to/rinka.json", "{05d1c7e7-a96a-4750-9202-388d104b2ab6}")
	if s, _ := rpc(t, h.port, "wrong", `{"jsonrpc":"2.0","id":1,"method":"ping"}`); s != 401 {
		t.Fatal(s)
	}
	if s, body := rpc(t, h.port, token, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`); s != 200 || !strings.Contains(body, `"version":"0.5.0"`) {
		t.Fatal(s, body)
	}
	// READ mode refuses writes before touching the addon
	if _, body := rpc(t, h.port, token, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"open_tab","arguments":{"url":"https://e.invalid/"}}}`); !strings.Contains(body, "WRITE") {
		t.Fatal(body)
	}
	writeFrame(h.stdin, `{"t":"mode","v":"write"}`)
	time.Sleep(100 * time.Millisecond)
	done := make(chan string, 1)
	go func() {
		_, body := rpc(t, h.port, token, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"open_tab","arguments":{"url":"https://e.invalid/"}}}`)
		done <- body
	}()
	req := readFrame(t, h.stdout)
	if req["t"] != "req" || req["cmd"] != "tabs/open" {
		t.Fatal(req)
	}
	writeFrame(h.stdin, `{"t":"resp","id":`+strconv.Itoa(int(req["id"].(float64)))+`,"ok":true,"result":{"tab":{"tabId":5,"url":"https://e.invalid/","title":"E","active":true}}}`)
	if body := <-done; !strings.Contains(body, `"isError":false`) || !strings.Contains(body, `"tabId":5`) {
		t.Fatal(body)
	}
	h.stdin.Close()
	if code := h.wait(t); code != 0 {
		t.Fatalf("stdin EOF exit %d: %s", code, h.stderr)
	}
	if strings.Contains(h.stderr.String(), token) {
		t.Fatal("token logged")
	}
}

func TestSignalsExitZero(t *testing.T) {
	bin := build(t)
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT} {
		h := start(t, bin)
		h.cmd.Process.Signal(sig)
		if code := h.wait(t); code != 0 {
			t.Fatalf("%v exit %d", sig, code)
		}
	}
}

func TestCLIMacroWithoutNode(t *testing.T) {
	bin := build(t)
	cmd := exec.Command(bin, "macro", "list")
	cmd.Env = []string{"HOME=" + t.TempDir(), "PATH=/nonexistent"}
	out, err := cmd.Output()
	if err != nil || string(out) != "[]\n" {
		t.Fatalf("%q %v", out, err)
	}
}
