package host

import (
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// RunOptions are the process boundaries injected into Run.
type RunOptions struct {
	Env    Env
	Home   string
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
	// Stop is closed (or sent to) on SIGTERM/SIGINT.
	Stop <-chan os.Signal
}

// Run starts the native host and returns the process exit code.
// stdout carries Native Messaging frames only; diagnostics go to stderr.
func Run(o RunOptions) int {
	config, err := ValidateEnvironment(o.Env, o.Home)
	if err != nil {
		fmt.Fprintln(o.Stderr, err.Error())
		return 1
	}
	wall := func() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
	audit := NewAudit(config.AuditPath, wall, o.Stderr)
	start := time.Now()
	mono := func() float64 { return float64(time.Since(start).Nanoseconds()) / 1e6 }

	var outMu sync.Mutex
	send := func(msg *Object) error {
		frame, err := EncodeNativeFrame(jsonv.EncodeUTF8(jsonv.MustStringify(msg)))
		if err != nil {
			return err
		}
		outMu.Lock()
		defer outMu.Unlock()
		_, err = o.Stdout.Write(frame)
		return err
	}
	backend := NewAddonBackend(send, nil)
	deps := &ToolDeps{Config: config, Audit: audit, Backend: backend, Now: mono}

	server, err := StartServer(deps)
	if err != nil {
		fmt.Fprintln(o.Stderr, err.Error())
		return 1
	}
	if err := send(obj("t", "ready", "port", float64(server.Port))); err != nil {
		fmt.Fprintln(o.Stderr, err.Error())
		server.Close()
		return 1
	}
	if err := send(obj("t", "cfg", "writeTimeoutSec", float64(config.WriteTimeoutSec))); err != nil {
		fmt.Fprintln(o.Stderr, err.Error())
		server.Close()
		return 1
	}

	done := make(chan int, 1)
	go func() {
		reader := &NativeReader{}
		buf := make([]byte, 64*1024)
		for {
			n, err := o.Stdin.Read(buf)
			if n > 0 {
				frames, ferr := reader.Push(buf[:n])
				for _, f := range frames {
					if ferr != nil {
						break
					}
					v, perr := jsonv.Parse(jsonv.DecodeUTF8(f))
					if perr != nil {
						ferr = fail("rinka: JSONを解釈できません")
						break
					}
					backend.OnMessage(v)
				}
				if ferr != nil {
					// Frame contents are never logged.
					fmt.Fprintln(o.Stderr, "rinka: stdin フレーム解釈エラー", ferr.Error())
					done <- 1
					return
				}
			}
			if err != nil {
				done <- 0
				return
			}
		}
	}()

	code := 0
	select {
	case code = <-done:
	case <-o.Stop:
	}
	server.Close()
	return code
}
