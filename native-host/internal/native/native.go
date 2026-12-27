package native

import "errors"

const MaxFrame = 32 * 1024 * 1024

type Reader struct{}

func NewReader() *Reader { return &Reader{} }
func EncodeFrame([]byte) ([]byte, error) { return nil, errors.New("not implemented") }
func MarshalFrame(any) ([]byte, error) { return nil, errors.New("not implemented") }
func (r *Reader) Push([]byte) ([][]byte, error) { return nil, errors.New("not implemented") }
