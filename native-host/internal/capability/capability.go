package capability

import "errors"

type Provider interface { GetCapabilities() []string; GetStorageAreas() []string }
func NormalizeCapabilities(any) []string { return nil }
func NormalizeStorageAreas(any) []string { return nil }
func RequireCapability(interface{ GetCapabilities() []string }, string) error { return errors.New("not implemented") }
func RequireStorageArea(interface{ GetStorageAreas() []string }, string) error { return errors.New("not implemented") }
