package backend

import (
	"errors"
	"time"
)

type Backend interface {
	GetMode() string
	GetCapabilities() []string
	GetStorageAreas() []string
	Call(string, map[string]any, string) (map[string]any, error)
}
type AddonBackend struct{}
func NewAddonBackend(func(map[string]any) error, ...time.Duration) *AddonBackend { return &AddonBackend{} }
func (b *AddonBackend) GetMode() string { return "read" }
func (b *AddonBackend) GetCapabilities() []string { return nil }
func (b *AddonBackend) GetStorageAreas() []string { return nil }
func (b *AddonBackend) Call(string, map[string]any, string) (map[string]any, error) { return nil, errors.New("not implemented") }
func (b *AddonBackend) OnMessage(any) {}
