package host

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func TestNativeFrameRoundTrip(t *testing.T) {
	frame, err := EncodeNativeFrame([]byte(`{"t":"ready","port":1}`))
	if err != nil {
		t.Fatal(err)
	}
	if binary.LittleEndian.Uint32(frame) != 22 {
		t.Fatalf("length prefix %v", frame[:4])
	}
	r := &NativeReader{}
	got, err := r.Push(frame)
	if err != nil || len(got) != 1 || string(got[0]) != `{"t":"ready","port":1}` {
		t.Fatalf("got %q %v", got, err)
	}
}

func TestNativeFrameSplitAndConsecutive(t *testing.T) {
	a, _ := EncodeNativeFrame([]byte(`{"a":"日本"}`))
	b, _ := EncodeNativeFrame([]byte(`{"b":2}`))
	all := append(append([]byte{}, a...), b...)
	r := &NativeReader{}
	var frames [][]byte
	for i := range all { // one byte at a time, including inside the prefix and a UTF-8 sequence
		got, err := r.Push(all[i : i+1])
		if err != nil {
			t.Fatal(err)
		}
		frames = append(frames, got...)
	}
	if len(frames) != 2 || string(frames[0]) != `{"a":"日本"}` || string(frames[1]) != `{"b":2}` {
		t.Fatalf("frames %q", frames)
	}
}

func TestNativeFrameLimit(t *testing.T) {
	if _, err := EncodeNativeFrame(make([]byte, NativeFrameMax+1)); err == nil || !strings.Contains(err.Error(), "32MB") {
		t.Fatalf("encode over limit: %v", err)
	}
	if _, err := EncodeNativeFrame(make([]byte, NativeFrameMax)); err != nil {
		t.Fatalf("encode at limit: %v", err)
	}
	head := make([]byte, 4)
	binary.LittleEndian.PutUint32(head, NativeFrameMax+1)
	if _, err := (&NativeReader{}).Push(head); err == nil || !strings.Contains(err.Error(), "32MB") {
		t.Fatalf("decode over limit: %v", err)
	}
	binary.LittleEndian.PutUint32(head, NativeFrameMax)
	if got, err := (&NativeReader{}).Push(head); err != nil || len(got) != 0 {
		t.Fatalf("decode at limit must wait for the body: %v %v", got, err)
	}
	if !bytes.Equal(head[:0], []byte{}) {
		t.Fatal()
	}
}
