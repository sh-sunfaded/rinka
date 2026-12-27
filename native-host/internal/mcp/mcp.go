// Package mcp implements the sessionless Streamable HTTP JSON-RPC boundary.
package mcp

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/sh-sunfaded/rinka/native-host/internal/model"
	"github.com/sh-sunfaded/rinka/native-host/internal/rinkerr"
	"github.com/sh-sunfaded/rinka/native-host/internal/tools"
)

const (
	SupportedProtocol = "2025-06-18"
	bodyMax           = 1024 * 1024
)

var originPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$`),
	regexp.MustCompile(`(?i)^https://(chat|vibe)\.mistral\.ai$`),
}

func rpcOK(id any, result map[string]any) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "result": result}
}

func rpcError(id any, code int, message string) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": float64(code), "message": message}}
}

func responseID(record map[string]any) any {
	id, exists := record["id"]
	if !exists || id == nil {
		return nil
	}
	return id
}

func textContent(text string) []any {
	return []any{map[string]any{"type": "text", "text": text}}
}

// HandleRPCMessage maps one decoded JSON value to one response, or nil for a notification.
func HandleRPCMessage(raw any, deps tools.Deps) (map[string]any, error) {
	record, ok := model.IsRecord(raw)
	if !ok {
		return rpcError(nil, -32600, "rinka: リクエストはJSONオブジェクトである必要があります"), nil
	}
	id := responseID(record)
	_, hasID := record["id"]
	isNotification := !hasID || record["id"] == nil
	method, methodOK := record["method"].(string)
	if record["jsonrpc"] != "2.0" || !methodOK {
		return rpcError(id, -32600, "rinka: jsonrpc:\"2.0\" と method は必須です"), nil
	}
	if isNotification {
		return nil, nil
	}

	switch method {
	case "initialize":
		return rpcOK(id, map[string]any{
			"protocolVersion": SupportedProtocol,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "rinka", "version": "0.5.0"},
		}), nil
	case "ping":
		return rpcOK(id, map[string]any{}), nil
	case "tools/list":
		return rpcOK(id, map[string]any{"tools": tools.Definitions()}), nil
	case "tools/call":
		params, _ := model.IsRecord(record["params"])
		name, _ := params["name"].(string)
		if !tools.IsKnownTool(name) {
			display := name
			if display == "" {
				display = "(なし)"
			}
			return rpcError(id, -32602, fmt.Sprintf("rinka: 未知のツールです: %s", display)), nil
		}
		arguments, _ := model.IsRecord(params["arguments"])
		if arguments == nil {
			arguments = map[string]any{}
		}
		result, err := tools.CallTool(name, arguments, deps)
		if err != nil {
			message := err.Error()
			structured := rinkerr.ToStructured(err)
			if structured != nil {
				message = structured.Message
			}
			toolResult := map[string]any{
				"content": textContent("rinka tool error: " + message),
				"isError": true,
			}
			if structured != nil {
				toolResult["structuredContent"] = map[string]any{"error": map[string]any{
					"code": string(structured.Code), "message": structured.Message, "rawCause": structured.RawCause,
				}}
			}
			return rpcOK(id, toolResult), nil
		}
		encoded, err := model.Marshal(result)
		if err != nil {
			return rpcError(id, -32603, fmt.Sprintf("rinka: 内部エラー: %v", err)), nil
		}
		return rpcOK(id, map[string]any{
			"content": textContent(string(encoded)), "structuredContent": result, "isError": false,
		}), nil
	default:
		return rpcError(id, -32601, fmt.Sprintf("rinka: サポートしないメソッドです: %s", method)), nil
	}
}

// TokenMatches compares bearer tokens without returning early on equal-length mismatches.
func TokenMatches(received, expected string) bool {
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

func OriginAllowed(origin string) bool {
	for _, pattern := range originPatterns {
		if pattern.MatchString(origin) {
			return true
		}
	}
	return false
}

func bearerToken(request *http.Request) string {
	authorization := request.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "Bearer ") {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(authorization, "Bearer "))
}

func sendJSON(writer http.ResponseWriter, status int, body any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(status)
	if body == nil {
		return
	}
	encoded, err := model.Marshal(body)
	if err != nil {
		return
	}
	_, _ = writer.Write(encoded)
}

// NewHandler exposes only authenticated POST /mcp requests.
func NewHandler(deps tools.Deps) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.RequestURI() != "/mcp" {
			sendJSON(writer, http.StatusNotFound, map[string]any{"error": "rinka: POST /mcp のみ受け付けます"})
			return
		}
		originValues, hasOrigin := request.Header[http.CanonicalHeaderKey("Origin")]
		if hasOrigin && (len(originValues) != 1 || !OriginAllowed(originValues[0])) {
			sendJSON(writer, http.StatusForbidden, map[string]any{"error": "rinka: 許可しない Origin です"})
			return
		}
		if !TokenMatches(bearerToken(request), deps.Config.Token) {
			sendJSON(writer, http.StatusUnauthorized, map[string]any{"error": "rinka: Bearer トークンが不正です"})
			return
		}
		body, err := io.ReadAll(io.LimitReader(request.Body, bodyMax+1))
		if err != nil {
			sendJSON(writer, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("rinka: 内部エラー: %v", err)})
			return
		}
		if len(body) > bodyMax {
			sendJSON(writer, http.StatusRequestEntityTooLarge, map[string]any{"error": "rinka: リクエストが大きすぎます"})
			return
		}
		var parsed any
		if err := json.Unmarshal(body, &parsed); err != nil {
			sendJSON(writer, http.StatusBadRequest, map[string]any{
				"jsonrpc": "2.0", "id": nil,
				"error": map[string]any{"code": float64(-32700), "message": "rinka: JSONパース失敗（Parse error）"},
			})
			return
		}
		response, err := HandleRPCMessage(parsed, deps)
		if err != nil {
			sendJSON(writer, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("rinka: 内部エラー: %v", err)})
			return
		}
		if response == nil {
			sendJSON(writer, http.StatusAccepted, nil)
			return
		}
		sendJSON(writer, http.StatusOK, response)
	})
}
