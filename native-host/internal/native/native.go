// Package native implements Firefox Native Messaging framing.
package native

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
)

const MaxFrame = 32 * 1024 * 1024

type Reader struct {
	buf []byte
}

func NewReader() *Reader { return &Reader{} }

func EncodeFrame(body []byte) ([]byte, error) {
	if len(body) > MaxFrame {
		return nil, fmt.Errorf("rinka: frame exceeds 32MB: %d bytes", len(body))
	}
	frame := make([]byte, 4+len(body))
	binary.LittleEndian.PutUint32(frame[:4], uint32(len(body)))
	copy(frame[4:], body)
	return frame, nil
}

func MarshalFrame(value any) ([]byte, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return EncodeFrame(body)
}

func (r *Reader) Push(chunk []byte) ([][]byte, error) {
	r.buf = append(r.buf, chunk...)
	var frames [][]byte
	for len(r.buf) >= 4 {
		length := uint64(binary.LittleEndian.Uint32(r.buf[:4]))
		if length > MaxFrame {
			return nil, fmt.Errorf("rinka: incoming frame exceeds 32MB: %d bytes", length)
		}
		if uint64(len(r.buf)) < 4+length {
			break
		}
		body := append([]byte(nil), r.buf[4:4+int(length)]...)
		frames = append(frames, body)
		r.buf = r.buf[4+int(length):]
	}
	return frames, nil
}
