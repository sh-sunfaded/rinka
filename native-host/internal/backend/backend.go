// Package backend multiplexes requests over the add-on Native Messaging port.
package backend

import (
	"fmt"
	"sync"
	"time"

	"github.com/sh-sunfaded/rinka/native-host/internal/capability"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
	"github.com/sh-sunfaded/rinka/native-host/internal/rinkerr"
)

const defaultTimeout = 15 * time.Second

type Backend interface {
	GetMode() string
	GetCapabilities() []string
	GetStorageAreas() []string
	Call(string, map[string]any, string) (map[string]any, error)
}

type response struct {
	result map[string]any
	err    error
}

type AddonBackend struct {
	send    func(map[string]any) error
	timeout time.Duration

	mu       sync.Mutex
	idSeq    int64
	pending  map[int64]chan response
	mode     string
	caps     []string
	areas    []string
}

func NewAddonBackend(send func(map[string]any) error, timeouts ...time.Duration) *AddonBackend {
	timeout := defaultTimeout
	if len(timeouts) > 0 && timeouts[0] > 0 {
		timeout = timeouts[0]
	}
	return &AddonBackend{
		send: send, timeout: timeout, pending: map[int64]chan response{},
		mode: "read", caps: []string{}, areas: []string{},
	}
}

func (b *AddonBackend) GetMode() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.mode
}

func (b *AddonBackend) GetCapabilities() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.caps...)
}

func (b *AddonBackend) GetStorageAreas() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.areas...)
}

func (b *AddonBackend) removePending(id int64, target chan response) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.pending[id] == target {
		delete(b.pending, id)
	}
}

func (b *AddonBackend) Call(cmd string, args map[string]any, failClosed string) (map[string]any, error) {
	b.mu.Lock()
	b.idSeq++
	id := b.idSeq
	channel := make(chan response, 1)
	b.pending[id] = channel
	b.mu.Unlock()

	request := map[string]any{"t": "req", "id": id, "cmd": cmd, "args": args}
	if err := b.send(request); err != nil {
		b.removePending(id, channel)
		return nil, rinkerr.New(rinkerr.NativeHostUnavailable, fmt.Sprintf("rinka: アドオンへの送信に失敗: %v", err))
	}
	timer := time.NewTimer(b.timeout)
	defer timer.Stop()
	select {
	case answer := <-channel:
		return answer.result, answer.err
	case <-timer.C:
		b.removePending(id, channel)
		return nil, rinkerr.New(rinkerr.NativeHostUnavailable, failClosed)
	}
}

func responseID(value any) (int64, bool) {
	return model.Int64(value)
}

func (b *AddonBackend) OnMessage(value any) {
	record, ok := model.IsRecord(value)
	if !ok {
		return
	}
	switch record["t"] {
	case "capabilities":
		caps := capability.NormalizeCapabilities(record["dataCollection"])
		areas := capability.NormalizeStorageAreas(record["storageAreas"])
		b.mu.Lock()
		b.caps = caps
		b.areas = areas
		b.mu.Unlock()
		return
	case "mode":
		mode := "read"
		if record["v"] == "write" {
			mode = "write"
		}
		b.mu.Lock()
		b.mode = mode
		b.mu.Unlock()
		return
	case "resp":
		id, valid := responseID(record["id"])
		if !valid {
			return
		}
		b.mu.Lock()
		channel := b.pending[id]
		if channel != nil {
			delete(b.pending, id)
		}
		b.mu.Unlock()
		if channel == nil {
			return
		}
		if record["ok"] != true {
			channel <- response{err: rinkerr.FromAddon(record["error"], record["errorCode"], record["rawCause"])}
			return
		}
		result, ok := model.IsRecord(record["result"])
		if !ok {
			result = map[string]any{}
		}
		channel <- response{result: result}
	}
}

