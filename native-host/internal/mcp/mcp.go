package mcp

import (
	"errors"
	"net/http"
	"github.com/sh-sunfaded/rinka/native-host/internal/tools"
)

const SupportedProtocol = "2025-06-18"
func HandleRPCMessage(any, tools.Deps) (map[string]any, error) { return nil, errors.New("not implemented") }
func TokenMatches(string, string) bool { return false }
func OriginAllowed(string) bool { return false }
func NewHandler(tools.Deps) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) }) }
