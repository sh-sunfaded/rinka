package native

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestFrameRoundTripWithSingleByteChunks(t *testing.T) {
	body := []byte(`{"t":"ready","port":8765}`)
	frame, err := EncodeFrame(body)
	if err != nil {
		t.Fatal(err)
	}
	reader := NewReader()
	var got [][]byte
	for _, b := range frame {
		frames, err := reader.Push([]byte{b})
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, frames...)
	}
	if len(got) != 1 || !bytes.Equal(got[0], body) {
		t.Fatalf("frame mismatch: %q", got)
	}
}

func TestReaderReturnsMultipleFrames(t *testing.T) {
	first, _ := EncodeFrame([]byte("1"))
	second, _ := EncodeFrame([]byte("2"))
	third, _ := EncodeFrame([]byte("3"))
	reader := NewReader()
	got, err := reader.Push(bytes.Join([][]byte{first, second, third}, nil))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || string(got[0]) != "1" || string(got[1]) != "2" || string(got[2]) != "3" {
		t.Fatalf("unexpected frames: %q", got)
	}
}

func TestFrameLimitIsFailClosed(t *testing.T) {
	if _, err := EncodeFrame(make([]byte, MaxFrame+1)); err == nil {
		t.Fatal("oversized outgoing frame was accepted")
	}
	head := make([]byte, 4)
	binary.LittleEndian.PutUint32(head, uint32(MaxFrame+1))
	if _, err := NewReader().Push(head); err == nil {
		t.Fatal("oversized incoming frame was accepted")
	}
}

func TestMarshalFrameUsesJSON(t *testing.T) {
	frame, err := MarshalFrame(map[string]any{"t": "cfg", "writeTimeoutSec": 1800})
	if err != nil {
		t.Fatal(err)
	}
	got, err := NewReader().Push(frame)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || !bytes.Contains(got[0], []byte(`"writeTimeoutSec":1800`)) {
		t.Fatalf("unexpected JSON frame: %q", got)
	}
}
