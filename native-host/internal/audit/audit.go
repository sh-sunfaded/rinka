package audit

import "io"

type Clock func() string
type WriteTag struct { Write bool; URL string }
type Audit struct{}
func New(string, Clock, ...io.Writer) *Audit { return &Audit{} }
func (a *Audit) Record(string, map[string]any, ...WriteTag) {}
