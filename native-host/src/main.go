package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

func environmentMap() map[string]string {
	env := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, found := strings.Cut(entry, "=")
		if found {
			env[key] = value
		}
	}
	return env
}

func runMacroCLI(env map[string]string, home string) error {
	path := macroPathForHome(home)
	if configured := env["RINKA_MACROS_PATH"]; configured != "" {
		path = configured
	}
	output, err := macroCLI(os.Args[2:], path)
	if err != nil {
		return err
	}
	fmt.Fprintln(os.Stdout, output)
	return nil
}

func run() error {
	env := environmentMap()
	home := env["HOME"]
	if home == "" {
		home = "/home"
	}
	if len(os.Args) > 1 && os.Args[1] == "macro" {
		return runMacroCLI(env, home)
	}
	config, err := validateEnvironment(env, home)
	if err != nil {
		return err
	}
	audit := createAudit(config.AuditPath, func() string {
		return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	})
	started := time.Now()
	var sendMu sync.Mutex
	send := func(message map[string]any) error {
		encoded, err := marshalJSON(message)
		if err != nil {
			return err
		}
		frame, err := encodeNativeFrame(encoded)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		_, err = os.Stdout.Write(frame)
		return err
	}
	backend := newAddonBackend(send)
	running, err := startServer(HTTPDeps{Config: config, Audit: audit, Backend: backend, Now: func() int64 { return time.Since(started).Milliseconds() }})
	if err != nil {
		return err
	}
	defer running.Close()
	if err := send(map[string]any{"t": "ready", "port": running.Port}); err != nil {
		return err
	}
	if err := send(map[string]any{"t": "cfg", "writeTimeoutSec": config.WriteTimeoutSec}); err != nil {
		return err
	}
	stdinDone := make(chan error, 1)
	go func() {
		reader := newNativeReader()
		buffer := make([]byte, 32*1024)
		for {
			count, readErr := os.Stdin.Read(buffer)
			if count > 0 {
				frames, err := reader.push(buffer[:count])
				if err != nil {
					stdinDone <- err
					return
				}
				for _, frame := range frames {
					var message any
					if err := json.Unmarshal(frame, &message); err != nil {
						stdinDone <- fmt.Errorf("rinka: stdin フレーム解釈エラー: %w", err)
						return
					}
					backend.onMessage(message)
				}
			}
			if readErr != nil {
				if readErr == io.EOF {
					stdinDone <- nil
				} else {
					stdinDone <- readErr
				}
				return
			}
		}
	}()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)
	select {
	case err := <-stdinDone:
		return err
	case <-signals:
		return nil
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
