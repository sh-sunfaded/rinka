package main

import (
	"encoding/binary"
	"fmt"
)

const nativeFrameMax = 32 * 1024 * 1024

func encodeNativeFrame(body []byte) ([]byte, error) {
	if len(body) > nativeFrameMax {
		return nil, fmt.Errorf("rinka: フレームが32MB上限を超えました")
	}
	frame := make([]byte, 4+len(body))
	binary.LittleEndian.PutUint32(frame[:4], uint32(len(body)))
	copy(frame[4:], body)
	return frame, nil
}

type nativeReader struct {
	buffer []byte
}

func newNativeReader() *nativeReader {
	return &nativeReader{}
}

func (reader *nativeReader) push(chunk []byte) ([][]byte, error) {
	reader.buffer = append(reader.buffer, chunk...)
	frames := [][]byte{}
	for len(reader.buffer) >= 4 {
		length := binary.LittleEndian.Uint32(reader.buffer[:4])
		if length > nativeFrameMax {
			return nil, fmt.Errorf("rinka: フレーム長が32MB上限を超えます")
		}
		if len(reader.buffer) < 4+int(length) {
			break
		}
		body := append([]byte(nil), reader.buffer[4:4+int(length)]...)
		frames = append(frames, body)
		reader.buffer = reader.buffer[4+int(length):]
	}
	return frames, nil
}
