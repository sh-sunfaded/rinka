package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/sh-sunfaded/rinka/native-host/internal/app"
	"github.com/sh-sunfaded/rinka/native-host/internal/macros"
)

func main() {
	env := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, found := strings.Cut(entry, "=")
		if found && strings.HasPrefix(key, "RINKA_") {
			env[key] = value
		}
	}
	home := os.Getenv("HOME")
	if home == "" {
		home = "/home"
	}
	if len(os.Args) > 1 && os.Args[1] == "macro" {
		path, pathSet := env["RINKA_MACROS_PATH"]
		if !pathSet {
			path = macros.PathForHome(home)
		}
		output, err := macros.CLI(os.Args[2:], path, os.Stdin)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stdout, output)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := app.Run(ctx, os.Stdin, os.Stdout, env, home); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
