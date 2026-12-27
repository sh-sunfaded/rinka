package host

import (
	"encoding/binary"
	"strconv"
)

// NativeFrameMax is the Native Messaging frame limit (32 MiB).
const NativeFrameMax = 32 * 1024 * 1024

// EncodeNativeFrame prefixes a JSON text with its little-endian uint32 length.
func EncodeNativeFrame(json []byte) ([]byte, error) {
	if len(json) > NativeFrameMax {
		return nil, fail("rinka: フレームが32MB上限を超えました（" + strconv.Itoa(len(json)) + "バイト）")
	}
	out := make([]byte, 4+len(json))
	binary.LittleEndian.PutUint32(out, uint32(len(json)))
	copy(out[4:], json)
	return out, nil
}

// NativeReader accumulates stdin chunks and yields complete frames.
type NativeReader struct{ buf []byte }

// Push appends a chunk and returns every complete frame body.
func (r *NativeReader) Push(chunk []byte) ([][]byte, error) {
	r.buf = append(r.buf, chunk...)
	var out [][]byte
	for len(r.buf) >= 4 {
		n := binary.LittleEndian.Uint32(r.buf)
		if n > NativeFrameMax {
			return out, fail("rinka: フレーム長" + strconv.FormatUint(uint64(n), 10) + "が32MB上限を超えます（壊れた相手と見做して拒否）")
		}
		if uint64(len(r.buf)) < 4+uint64(n) {
			break
		}
		frame := make([]byte, n)
		copy(frame, r.buf[4:4+n])
		out = append(out, frame)
		r.buf = r.buf[4+n:]
	}
	return out, nil
}
