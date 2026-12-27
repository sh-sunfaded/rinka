package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

const httpBodyMax = 1024 * 1024

type HTTPDeps struct {
	Config  Config
	Audit   *Audit
	Backend Backend
	Now     func() int64
}

type RunningServer struct {
	Port     int
	server   *http.Server
	listener net.Listener
}

func (running *RunningServer) Close() error {
	return running.server.Close()
}

var allowedOriginPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$`),
	regexp.MustCompile(`(?i)^https://(chat|vibe)\.mistral\.ai$`),
}

func originAllowed(origin string) bool {
	for _, pattern := range allowedOriginPatterns {
		if pattern.MatchString(origin) {
			return true
		}
	}
	return false
}

func tokenMatches(received, expected string) bool {
	if received == "" {
		return false
	}
	a := []byte(received)
	b := []byte(expected)
	if len(a) != len(b) {
		subtle.ConstantTimeCompare(a, a)
		return false
	}
	return subtle.ConstantTimeCompare(a, b) == 1
}

func readBearer(request *http.Request) string {
	header := request.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
}

func sendHTTPJSON(writer http.ResponseWriter, status int, body any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(status)
	if body != nil {
		encoded, err := marshalJSON(body)
		if err == nil {
			_, _ = writer.Write(encoded)
		}
	}
}

func startServer(deps HTTPDeps) (*RunningServer, error) {
	toolDeps := &ToolDeps{Config: deps.Config, Audit: deps.Audit, Backend: deps.Backend, Now: deps.Now}
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp", func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.RequestURI() != "/mcp" {
			sendHTTPJSON(writer, http.StatusNotFound, map[string]any{"error": "rinka: POST /mcp のみ受け付けます"})
			return
		}
		if origin := request.Header.Get("Origin"); origin != "" && !originAllowed(origin) {
			sendHTTPJSON(writer, http.StatusForbidden, map[string]any{"error": "rinka: 許可しない Origin です"})
			return
		}
		if !tokenMatches(readBearer(request), deps.Config.Token) {
			sendHTTPJSON(writer, http.StatusUnauthorized, map[string]any{"error": "rinka: Bearer トークンが不正です"})
			return
		}
		body, err := io.ReadAll(io.LimitReader(request.Body, httpBodyMax+1))
		if err != nil {
			sendHTTPJSON(writer, http.StatusBadRequest, map[string]any{"error": "rinka: リクエストを読めません"})
			return
		}
		if len(body) > httpBodyMax {
			sendHTTPJSON(writer, http.StatusRequestEntityTooLarge, map[string]any{"error": "rinka: リクエストが大きすぎます"})
			return
		}
		var parsed any
		if err := json.Unmarshal(body, &parsed); err != nil {
			sendHTTPJSON(writer, http.StatusBadRequest, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "rinka: JSONパース失敗（Parse error）"}})
			return
		}
		response, err := handleRPCMessage(parsed, toolDeps)
		if err != nil {
			sendHTTPJSON(writer, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("rinka: 内部エラー: %v", err)})
			return
		}
		if response == nil {
			sendHTTPJSON(writer, http.StatusAccepted, nil)
			return
		}
		sendHTTPJSON(writer, http.StatusOK, response)
	})
	server := &http.Server{Handler: mux}
	address := net.JoinHostPort(deps.Config.Host, strconv.Itoa(deps.Config.Port))
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	running := &RunningServer{server: server, listener: listener}
	if tcpAddress, ok := listener.Addr().(*net.TCPAddr); ok {
		running.Port = tcpAddress.Port
	} else {
		listener.Close()
		return nil, fmt.Errorf("rinka: listen アドレスが不明です")
	}
	go func() {
		_ = server.Serve(listener)
	}()
	return running, nil
}
