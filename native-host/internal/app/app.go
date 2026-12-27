// Package app wires configuration, native messaging, HTTP, and shutdown.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/audit"
	"github.com/sh-sunfaded/rinka/native-host/internal/backend"
	"github.com/sh-sunfaded/rinka/native-host/internal/config"
	"github.com/sh-sunfaded/rinka/native-host/internal/mcp"
	"github.com/sh-sunfaded/rinka/native-host/internal/native"
	"github.com/sh-sunfaded/rinka/native-host/internal/tools"
)

func writeAll(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		written, err := writer.Write(data)
		if err != nil {
			return err
		}
		if written <= 0 {
			return io.ErrShortWrite
		}
		data = data[written:]
	}
	return nil
}

func readNative(input io.Reader, reader *native.Reader, addon *backend.AddonBackend) error {
	buffer := make([]byte, 32*1024)
	for {
		count, readErr := input.Read(buffer)
		if count > 0 {
			frames, err := reader.Push(buffer[:count])
			if err != nil {
				return err
			}
			for _, frame := range frames {
				var message any
				if err := json.Unmarshal(frame, &message); err != nil {
					return fmt.Errorf("rinka: stdin frame JSONを解釈できません: %w", err)
				}
				addon.OnMessage(message)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			// The TypeScript host treats stdin errors like add-on disconnects.
			return nil
		}
	}
}

// Run starts the host and blocks until add-on disconnect, cancellation, or a fatal error.
func Run(ctx context.Context, input io.Reader, output io.Writer, env map[string]string, homeDir string) error {
	cfg, err := config.ValidateEnvironment(env, homeDir)
	if err != nil {
		return err
	}
	var sendMu sync.Mutex
	send := func(value map[string]any) error {
		frame, err := native.MarshalFrame(value)
		if err != nil {
			return err
		}
		sendMu.Lock()
		defer sendMu.Unlock()
		return writeAll(output, frame)
	}
	addon := backend.NewAddonBackend(send)
	started := time.Now()
	deps := tools.Deps{
		Config: cfg,
		Audit: audit.New(cfg.AuditPath, func() string {
			return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		}),
		Backend: addon,
		Now: func() int64 {
			return time.Since(started).Milliseconds()
		},
	}

	listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))
	if err != nil {
		return fmt.Errorf("rinka: listenに失敗しました: %w", err)
	}
	defer listener.Close()
	server := &http.Server{Handler: mcp.NewHandler(deps)}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- server.Serve(listener)
	}()
	readDone := make(chan error, 1)
	go func() {
		readDone <- readNative(input, native.NewReader(), addon)
	}()

	port := listener.Addr().(*net.TCPAddr).Port
	if err := send(map[string]any{"t": "ready", "port": port}); err != nil {
		_ = server.Close()
		return err
	}
	if err := send(map[string]any{"t": "cfg", "writeTimeoutSec": cfg.WriteTimeoutSec}); err != nil {
		_ = server.Close()
		return err
	}

	var runErr error
	select {
	case err := <-readDone:
		runErr = err
	case <-ctx.Done():
		runErr = nil
	case err := <-serveDone:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			runErr = fmt.Errorf("rinka: HTTP serverが停止しました: %w", err)
		}
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = server.Shutdown(shutdownCtx)
	_ = server.Close()
	return runErr
}
