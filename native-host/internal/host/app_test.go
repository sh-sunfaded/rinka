package host

import (
	"encoding/binary"
	"io"
	"net/http"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

type frameReader struct {
	t *testing.T
	r io.Reader
}

func (f frameReader) next() *Object {
	f.t.Helper()
	head := make([]byte, 4)
	if _, err := io.ReadFull(f.r, head); err != nil {
		f.t.Fatal(err)
	}
	body := make([]byte, binary.LittleEndian.Uint32(head))
	if _, err := io.ReadFull(f.r, body); err != nil {
		f.t.Fatal(err)
	}
	v, err := jsonv.Parse(string(body))
	if err != nil {
		f.t.Fatal(err)
	}
	return v.(*Object)
}

func startRun(t *testing.T, env Env) (stdin *io.PipeWriter, frames frameReader, stderr *strings.Builder, stop chan os.Signal, exit chan int) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	stderr = &strings.Builder{}
	stop = make(chan os.Signal, 1)
	exit = make(chan int, 1)
	go func() {
		exit <- Run(RunOptions{Env: env, Home: t.TempDir(), Stdin: inR, Stdout: outW, Stderr: stderr, Stop: stop})
		outW.Close()
	}()
	return inW, frameReader{t, outR}, stderr, stop, exit
}

func waitExit(t *testing.T, exit chan int) int {
	select {
	case c := <-exit:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("host did not exit")
	}
	return -1
}

func TestRunReadyCfgAndEOF(t *testing.T) {
	stdin, frames, _, _, exit := startRun(t, NewEnv("RINKA_TOKEN", testToken, "RINKA_PORT", "0", "RINKA_WRITE_TIMEOUT_SECONDS", "60"))
	ready := frames.next()
	port := num(ready.Get("port"))
	if ready.Get("t") != "ready" || port <= 0 || ready.Len() != 2 {
		t.Fatal(jsonv.MustStringify(ready))
	}
	if cfg := frames.next(); jsonv.MustStringify(cfg) != `{"t":"cfg","writeTimeoutSec":60}` {
		t.Fatal(jsonv.MustStringify(cfg))
	}
	// a tools/call is forwarded to the addon as a req frame and answered from stdin
	done := make(chan string, 1)
	go func() {
		req, _ := http.NewRequest("POST", "http://127.0.0.1:"+fmtNum(port)+"/mcp",
			strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}`))
		req.Header.Set("Authorization", "Bearer "+testToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			done <- err.Error()
			return
		}
		b, _ := io.ReadAll(resp.Body)
		done <- string(b)
	}()
	req := frames.next()
	if jsonv.MustStringify(req) != `{"t":"req","id":1,"cmd":"tabs/list","args":{}}` {
		t.Fatal(jsonv.MustStringify(req))
	}
	resp := `{"t":"resp","id":1,"ok":true,"result":{"tabs":[{"tabId":3,"url":"https://e.invalid/","title":"E","active":true}]}}`
	frame, _ := EncodeNativeFrame([]byte(resp))
	stdin.Write(frame)
	if got := <-done; !strings.Contains(got, `"structuredContent":{"tabs":[{"tabId":3,`) {
		t.Fatal(got)
	}
	stdin.Close()
	if c := waitExit(t, exit); c != 0 {
		t.Fatalf("stdin EOF exit %d", c)
	}
}

func TestRunStopsOnSignal(t *testing.T) {
	_, frames, _, stop, exit := startRun(t, NewEnv("RINKA_TOKEN", testToken, "RINKA_PORT", "0"))
	frames.next()
	frames.next()
	stop <- syscall.SIGTERM
	if c := waitExit(t, exit); c != 0 {
		t.Fatalf("SIGTERM exit %d", c)
	}
}

func TestRunRejectsBadFrames(t *testing.T) {
	stdin, frames, stderr, _, exit := startRun(t, NewEnv("RINKA_TOKEN", testToken, "RINKA_PORT", "0"))
	frames.next()
	frames.next()
	frame, _ := EncodeNativeFrame([]byte(`{"secret":"FRAME-SECRET"`))
	stdin.Write(frame)
	if c := waitExit(t, exit); c != 1 {
		t.Fatalf("broken frame exit %d", c)
	}
	if strings.Contains(stderr.String(), "FRAME-SECRET") || !strings.Contains(stderr.String(), "フレーム解釈エラー") {
		t.Fatalf("stderr %q", stderr.String())
	}
}

func TestRunRefusesBadEnvironment(t *testing.T) {
	_, _, stderr, _, exit := startRun(t, NewEnv("RINKA_TOKEN", testToken, "RINKA_EVIL", "1"))
	if c := waitExit(t, exit); c != 1 || !strings.Contains(stderr.String(), "RINKA_EVIL") || strings.Contains(stderr.String(), testToken) {
		t.Fatalf("exit %d stderr %q", c, stderr.String())
	}
}
