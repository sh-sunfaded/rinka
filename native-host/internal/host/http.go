package host

import (
	"crypto/subtle"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

const bodyMax = 1024 * 1024

var allowedOrigins = []*regexp.Regexp{
	regexp.MustCompile(`^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$`),
	regexp.MustCompile(`^https://(chat|vibe)\.mistral\.ai$`),
}

// asciiLower lowercases only ASCII letters, matching a non-unicode JS /i regex.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 32
		}
	}
	return string(b)
}

func originAllowed(origin string) bool {
	o := asciiLower(origin)
	for _, re := range allowedOrigins {
		if re.MatchString(o) {
			return true
		}
	}
	return false
}

// TokenMatches compares the bearer token in constant time.
func TokenMatches(received *string, expected string) bool {
	if received == nil || *received == "" {
		return false
	}
	a, b := []byte(*received), []byte(expected)
	if len(a) != len(b) {
		subtle.ConstantTimeCompare(a, a)
		return false
	}
	return subtle.ConstantTimeCompare(a, b) == 1
}

func readBearer(h http.Header) *string {
	v := h.Values("Authorization")
	if len(v) == 0 || !strings.HasPrefix(v[0], "Bearer ") {
		return nil
	}
	t := jsTrim(v[0][len("Bearer "):])
	return &t
}

func sendJSON(w http.ResponseWriter, status int, body *Object) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if body != nil {
		io.WriteString(w, jsonv.MustStringify(body))
	}
}

// Handler serves POST /mcp.
func Handler(d *ToolDeps) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.RequestURI != "/mcp" {
			sendJSON(w, 404, obj("error", "rinka: POST /mcp のみ受け付けます"))
			return
		}
		if origins := r.Header.Values("Origin"); len(origins) > 0 && !originAllowed(strings.Join(origins, ", ")) {
			sendJSON(w, 403, obj("error", "rinka: 許可しない Origin です"))
			return
		}
		if !TokenMatches(readBearer(r.Header), d.Config.Token) {
			sendJSON(w, 401, obj("error", "rinka: Bearer トークンが不正です"))
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, bodyMax+1))
		if err != nil {
			sendJSON(w, 500, obj("error", "rinka: 内部エラー: "+err.Error()))
			return
		}
		if len(body) > bodyMax {
			sendJSON(w, 413, obj("error", "rinka: リクエストが大きすぎます"))
			return
		}
		parsed, perr := jsonv.Parse(jsonv.DecodeUTF8(body))
		if perr != nil {
			sendJSON(w, 400, obj("jsonrpc", "2.0", "id", nil, "error", obj("code", -32700.0, "message", "rinka: JSONパース失敗（Parse error）")))
			return
		}
		resp := HandleRPC(parsed, d)
		if resp == nil {
			sendJSON(w, 202, nil)
			return
		}
		sendJSON(w, 200, resp)
	})
}

// Server is a running loopback HTTP server.
type Server struct {
	srv  *http.Server
	ln   net.Listener
	Port int
}

// StartServer listens on config host:port.
func StartServer(d *ToolDeps) (*Server, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(d.Config.Host, itoa(d.Config.Port)))
	if err != nil {
		return nil, err
	}
	srv := &http.Server{Handler: Handler(d), ReadHeaderTimeout: 30 * time.Second}
	go srv.Serve(ln)
	return &Server{srv: srv, ln: ln, Port: ln.Addr().(*net.TCPAddr).Port}, nil
}

// Close stops the server and drops open connections.
func (s *Server) Close() error { return s.srv.Close() }
