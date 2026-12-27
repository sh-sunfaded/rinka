package main

import "fmt"

const supportedProtocol = "2025-06-18"

var serverInfo = map[string]any{"name": "rinka", "version": "0.5.0"}

func rpcOK(id any, result map[string]any) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "result": result}
}

func rpcError(id any, code int, message string) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": message}}
}

func handleRPCMessage(raw any, deps *ToolDeps) (map[string]any, error) {
	message, ok := asRecord(raw)
	if !ok {
		return rpcError(nil, -32600, "rinka: リクエストはJSONオブジェクトである必要があります"), nil
	}
	id := message["id"]
	_, hasID := message["id"]
	notification := !hasID || id == nil
	method, methodOK := asString(message["method"])
	if !stringEquals(message["jsonrpc"], "2.0") || !methodOK {
		if !hasID || id == nil {
			id = nil
		}
		return rpcError(id, -32600, "rinka: jsonrpc:\"2.0\" と method は必須です"), nil
	}
	if notification {
		return nil, nil
	}
	switch method {
	case "initialize":
		return rpcOK(id, map[string]any{
			"protocolVersion": supportedProtocol,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      serverInfo,
		}), nil
	case "ping":
		return rpcOK(id, map[string]any{}), nil
	case "tools/list":
		definitions, err := loadToolDefinitions()
		if err != nil {
			return rpcError(id, -32603, fmt.Sprintf("rinka: 内部エラー: %v", err)), nil
		}
		tools := make([]any, 0, len(definitions))
		for _, definition := range definitions {
			tools = append(tools, map[string]any{"name": definition.Name, "description": definition.Description, "inputSchema": definition.InputSchema})
		}
		return rpcOK(id, map[string]any{"tools": tools}), nil
	case "tools/call":
		params, _ := asRecord(message["params"])
		name := validatedString(params, "name")
		if !isKnownTool(name) {
			if name == "" {
				name = "(なし)"
			}
			return rpcError(id, -32602, fmt.Sprintf("rinka: 未知のツールです: %s", name)), nil
		}
		arguments := params["arguments"]
		if _, ok := asRecord(arguments); !ok {
			arguments = map[string]any{}
		}
		result, err := callTool(name, arguments, deps)
		if err != nil {
			toolResult := map[string]any{
				"content": []any{map[string]any{"type": "text", "text": fmt.Sprintf("rinka tool error: %v", err)}},
				"isError": true,
			}
			if structured := toStructuredError(err); structured != nil {
				toolResult["content"] = []any{map[string]any{"type": "text", "text": "rinka tool error: " + structured.Message}}
				toolResult["structuredContent"] = map[string]any{"error": map[string]any{"code": structured.Code, "message": structured.Message, "rawCause": clipRawCause(structured.RawCause)}}
			}
			return rpcOK(id, toolResult), nil
		}
		encoded, marshalErr := marshalJSON(result)
		if marshalErr != nil {
			return rpcError(id, -32603, fmt.Sprintf("rinka: 内部エラー: %v", marshalErr)), nil
		}
		return rpcOK(id, map[string]any{
			"content":           []any{map[string]any{"type": "text", "text": string(encoded)}},
			"structuredContent": result,
			"isError":           false,
		}), nil
	default:
		return rpcError(id, -32601, fmt.Sprintf("rinka: サポートしないメソッドです: %s", method)), nil
	}
}
