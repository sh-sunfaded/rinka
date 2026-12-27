package app

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/sh-sunfaded/rinka/native-host/internal/native"
)

func TestRunSendsReadyAndConfigThenStopsOnEOF(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{
		"RINKA_TOKEN": strings.Repeat("x", 40),
		"RINKA_PORT": "0",
	}
	var stdout bytes.Buffer
	if err := Run(context.Background(), strings.NewReader(""), &stdout, env, home); err != nil {
		t.Fatal(err)
	}
	frames, err := native.NewReader().Push(stdout.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) != 2 {
		t.Fatalf("frames=%d", len(frames))
	}
	var ready map[string]any
	if err := json.Unmarshal(frames[0], &ready); err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(frames[1], &cfg); err != nil {
		t.Fatal(err)
	}
	if ready["t"] != "ready" || ready["port"] == float64(0) || cfg["t"] != "cfg" || cfg["writeTimeoutSec"] != float64(1800) {
		t.Fatalf("ready=%v cfg=%v", ready, cfg)
	}
}

func TestRunRejectsUnknownEnvironment(t *testing.T) {
	env := map[string]string{"RINKA_TOKEN": strings.Repeat("x", 40), "RINKA_EVIL": "1"}
	var stdout bytes.Buffer
	if err := Run(context.Background(), strings.NewReader(""), &stdout, env, t.TempDir()); err == nil {
		t.Fatal("unknown environment was accepted")
	}
}
