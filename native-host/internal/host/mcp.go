package host

import (
	"fmt"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

// MCP protocol constants.
const (
	SupportedProtocol = "2025-06-18"
	ServerName        = "rinka"
	ServerVersion     = "0.5.0"
)

func rpcOK(id any, result *Object) *Object {
	return obj("jsonrpc", "2.0", "id", id, "result", result)
}

func rpcErr(id any, code float64, message string) *Object {
	return obj("jsonrpc", "2.0", "id", id, "error", obj("code", code, "message", message))
}

// HandleRPC maps one JSON-RPC message to a response, or nil for a notification.
func HandleRPC(raw any, d *ToolDeps) (resp *Object) {
	msg, ok := jsonv.IsRecord(raw)
	if !ok {
		return rpcErr(nil, -32600, "rinka: リクエストはJSONオブジェクトである必要があります")
	}
	var id any = jsonv.Undefined{}
	if msg.Has("id") {
		id = msg.Get("id")
	}
	isNotification := jsonv.IsUndefined(id) || id == nil
	method, isStr := msg.Get("method").(string)
	if msg.Get("jsonrpc") != "2.0" || !isStr {
		eid := id
		if jsonv.IsUndefined(eid) {
			eid = nil
		}
		return rpcErr(eid, -32600, `rinka: jsonrpc:"2.0" と method は必須です`)
	}
	if isNotification {
		return nil
	}
	defer func() {
		if r := recover(); r != nil {
			resp = rpcErr(id, -32603, "rinka: 内部エラー: "+fmt.Sprint(r))
		}
	}()
	switch method {
	case "initialize":
		return rpcOK(id, obj("protocolVersion", SupportedProtocol,
			"capabilities", obj("tools", obj("listChanged", false)),
			"serverInfo", obj("name", ServerName, "version", ServerVersion)))
	case "ping":
		return rpcOK(id, obj())
	case "tools/list":
		tools := make([]any, len(Tools))
		for i, t := range Tools {
			to := t.(*Object)
			tools[i] = obj("name", to.Get("name"), "description", to.Get("description"), "inputSchema", to.Get("inputSchema"))
		}
		return rpcOK(id, obj("tools", tools))
	case "tools/call":
		p, ok := jsonv.IsRecord(msg.Get("params"))
		if !ok {
			p = obj()
		}
		name, _ := p.Get("name").(string)
		if !IsKnownTool(name) {
			shown := name
			if shown == "" {
				shown = "(なし)"
			}
			return rpcErr(id, -32602, "rinka: 未知のツールです: "+shown)
		}
		args, ok := jsonv.IsRecord(p.Get("arguments"))
		if !ok {
			args = obj()
		}
		result, err := CallTool(name, args, d)
		if err != nil {
			structured := ToStructuredError(err)
			message := err.Error()
			if structured != nil {
				message = str(structured.Get("message"))
			}
			r := obj("content", []any{obj("type", "text", "text", "rinka tool error: "+message)}, "isError", true)
			if structured != nil {
				r.Set("structuredContent", obj("error", structured))
			}
			return rpcOK(id, r)
		}
		return rpcOK(id, obj("content", []any{obj("type", "text", "text", jsonv.MustStringify(result))},
			"structuredContent", result, "isError", false))
	}
	return rpcErr(id, -32601, "rinka: サポートしないメソッドです: "+method)
}
