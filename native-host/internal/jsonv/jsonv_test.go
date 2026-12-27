package jsonv

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"testing"
)

type corpus struct {
	Numbers []struct{ Bits, JSON, Str string }
	Strings []struct{ In, JSON string }
	Parse   []struct {
		In  string
		OK  *string
		Err *string
	}
}

func loadCorpus(t *testing.T) corpus {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/jscorpus.json")
	if err != nil {
		t.Fatal(err)
	}
	var c corpus
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestNumberFormattingMatchesV8(t *testing.T) {
	for _, n := range loadCorpus(t).Numbers {
		b, _ := hex.DecodeString(n.Bits)
		f := math.Float64frombits(binary.LittleEndian.Uint64(b))
		if got := FormatNumber(f); got != n.Str {
			t.Errorf("FormatNumber(%v)=%q want %q", f, got, n.Str)
		}
		if got, _ := Stringify(f); got != n.JSON {
			t.Errorf("Stringify(%v)=%q want %q", f, got, n.JSON)
		}
	}
}

func TestStringEscapingMatchesJSONStringify(t *testing.T) {
	for _, s := range loadCorpus(t).Strings {
		in := s.In
		if in == "\ufffdx" { // encoding/json replaced the lone surrogate; rebuild it as WTF-8
			in = "\xed\xa0\x80x"
		}
		if got, _ := Stringify(in); got != s.JSON {
			t.Errorf("Stringify(%q)=%q want %q", in, got, s.JSON)
		}
	}
}

func TestParseMatchesV8(t *testing.T) {
	for _, p := range loadCorpus(t).Parse {
		v, err := Parse(p.In)
		switch {
		case p.Err != nil:
			if err == nil || err.Error() != *p.Err {
				t.Errorf("Parse(%q) err=%v want %q", p.In, err, *p.Err)
			}
		case err != nil:
			t.Errorf("Parse(%q) unexpected err %v", p.In, err)
		default:
			got, _ := Stringify(v)
			if p.In == `"\ud800"` {
				continue // lone surrogate survives as WTF-8 and is re-escaped below
			}
			if got != *p.OK {
				t.Errorf("Parse(%q)=%s want %s", p.In, got, *p.OK)
			}
		}
	}
	v, err := Parse(`"\ud800"`)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := Stringify(v); got != `"\ud800"` {
		t.Errorf("lone surrogate round trip: %s", got)
	}
}

func TestObjectKeyOrderFollowsJS(t *testing.T) {
	v, err := Parse(`{"b":1,"2":2,"a":3,"1":4,"b":5,"01":6,"4294967295":7,"4294967294":8}`)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := Stringify(v)
	want := `{"1":4,"2":2,"4294967294":8,"b":5,"a":3,"01":6,"4294967295":7}`
	if got != want {
		t.Errorf("got %s want %s", got, want)
	}
}

func TestUndefinedAndFunctionsFollowJSONStringify(t *testing.T) {
	o := O("a", Undefined{}, "b", []any{Undefined{}, Function{}, math.NaN()}, "c", Function{}, "d", nil)
	got, ok := Stringify(o)
	if !ok || got != `{"b":[null,null,null],"d":null}` {
		t.Errorf("got %s", got)
	}
	if _, ok := Stringify(Undefined{}); ok {
		t.Error("top-level undefined must not stringify")
	}
	pretty, _ := StringifyIndent(O("x", []any{1.0, O()}, "y", []any{}), 2)
	if pretty != "{\n  \"x\": [\n    1,\n    {}\n  ],\n  \"y\": []\n}" {
		t.Errorf("pretty %q", pretty)
	}
}

func TestUTF16AndCodePointHelpers(t *testing.T) {
	s := "a😀b"
	if UTF16Len(s) != 4 || CodePointLen(s) != 3 {
		t.Errorf("len16=%d cp=%d", UTF16Len(s), CodePointLen(s))
	}
	if got := SliceUTF16(s, 0, 2); got != "a\xed\xa0\xbd" {
		t.Errorf("slice splits pair into lone high surrogate: %q", got)
	}
	if got, _ := Stringify(SliceUTF16(s, 0, 2)); got != `"a\ud83d"` {
		t.Errorf("stringify lone: %s", got)
	}
	if got := DecodeUTF8([]byte("a\xe3\x81")); got != "a\ufffd" {
		t.Errorf("WHATWG maximal subpart: %q", got)
	}
	if got := DecodeUTF8([]byte("\xff\xfe")); got != "\ufffd\ufffd" {
		t.Errorf("invalid bytes: %q", got)
	}
	if got := EncodeUTF8("x\xed\xa0\x80"); string(got) != "x\ufffd" {
		t.Errorf("Buffer.from replaces lone surrogates: %q", got)
	}
}
