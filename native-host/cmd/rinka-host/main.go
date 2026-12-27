// Command rinka-host is the rinka Native Messaging host and its local CLI.
//
//	rinka-host                    start the host (Firefox spawns it; stdout carries frames only)
//	rinka-host token              write a 0600 token to ~/.config/rinka/token
//	rinka-host macro add|list|show|delete …
//	rinka-host check [URL]
//	rinka-host diagnose [--tailscale] [URL]
package main

import (
	"os"
	"os/signal"
	"syscall"

	"github.com/sh-sunfaded/rinka/native-host/internal/cli"
	"github.com/sh-sunfaded/rinka/native-host/internal/host"
)

func main() {
	env := &cli.Env{
		Args:   os.Args[1:],
		Getenv: os.LookupEnv,
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: os.Stderr,
		Net:    cli.RealNetwork{},
	}
	env.RunHost = func() int {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
		home, ok := os.LookupEnv("HOME")
		if !ok {
			home = "/home"
		}
		return host.Run(host.RunOptions{
			Env: host.EnvFromOS(), Home: home,
			Stdin: os.Stdin, Stdout: os.Stdout, Stderr: os.Stderr, Stop: stop,
		})
	}
	os.Exit(cli.Main(env))
}
