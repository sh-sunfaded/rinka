package jsonv

import (
	"strings"
	"unicode/utf8"
)

// Strings hold WTF-8: valid UTF-8 plus 3-byte encodings of lone UTF-16 surrogates,
// which is how a JS string with a lone surrogate survives in Go.

// DecodeRune decodes one code point including WTF-8 surrogates.
func DecodeRune(s string, i int) (rune, int) {
	r, n := utf8.DecodeRuneInString(s[i:])
	if r != utf8.RuneError || n != 1 {
		return r, n
	}
	if i+2 < len(s) && s[i] == 0xED && s[i+1] >= 0xA0 && s[i+1] <= 0xBF && s[i+2] >= 0x80 && s[i+2] <= 0xBF {
		return rune(0xD000 | rune(s[i+1]&0x3F)<<6 | rune(s[i+2]&0x3F)), 3
	}
	return utf8.RuneError, 1
}

func appendWTF8(b []byte, r rune) []byte {
	if r >= 0xD800 && r <= 0xDFFF {
		return append(b, 0xED, byte(0x80|(r>>6)&0x3F), byte(0x80|r&0x3F))
	}
	return utf8.AppendRune(b, r)
}

// FromUnits builds a string from UTF-16 code units (JS internal form).
func FromUnits(u []uint16) string {
	b := make([]byte, 0, len(u))
	for i := 0; i < len(u); i++ {
		c := rune(u[i])
		if c >= 0xD800 && c <= 0xDBFF && i+1 < len(u) && u[i+1] >= 0xDC00 && u[i+1] <= 0xDFFF {
			b = utf8.AppendRune(b, 0x10000+(c-0xD800)<<10+(rune(u[i+1])-0xDC00))
			i++
			continue
		}
		b = appendWTF8(b, c)
	}
	return string(b)
}

// Units returns the UTF-16 code units of s.
func Units(s string) []uint16 {
	out := make([]uint16, 0, len(s))
	for i := 0; i < len(s); {
		r, n := DecodeRune(s, i)
		i += n
		if r >= 0x10000 {
			r -= 0x10000
			out = append(out, uint16(0xD800+(r>>10)), uint16(0xDC00+(r&0x3FF)))
		} else {
			out = append(out, uint16(r))
		}
	}
	return out
}

// UTF16Len is String.prototype.length.
func UTF16Len(s string) int {
	n := 0
	for i := 0; i < len(s); {
		r, size := DecodeRune(s, i)
		i += size
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// SliceUTF16 is String.prototype.slice(start, end) for 0 <= start <= end.
func SliceUTF16(s string, start, end int) string {
	u := Units(s)
	if end > len(u) {
		end = len(u)
	}
	if start > end {
		start = end
	}
	return FromUnits(u[start:end])
}

// CodePoints is Array.from(s).
func CodePoints(s string) []string {
	var out []string
	for i := 0; i < len(s); {
		_, n := DecodeRune(s, i)
		out = append(out, s[i:i+n])
		i += n
	}
	return out
}

// CodePointLen is Array.from(s).length.
func CodePointLen(s string) int {
	n := 0
	for i := 0; i < len(s); {
		_, size := DecodeRune(s, i)
		i += size
		n++
	}
	return n
}

// EncodeUTF8 is Buffer.from(s, "utf8"): lone surrogates become U+FFFD.
func EncodeUTF8(s string) []byte {
	if utf8.ValidString(s) {
		return []byte(s)
	}
	b := make([]byte, 0, len(s))
	for i := 0; i < len(s); {
		r, n := DecodeRune(s, i)
		i += n
		if r >= 0xD800 && r <= 0xDFFF {
			r = utf8.RuneError
		}
		b = utf8.AppendRune(b, r)
	}
	return b
}

// ByteLength is Buffer.byteLength(s, "utf8").
func ByteLength(s string) int { return len(EncodeUTF8(s)) }

// DecodeUTF8 is Buffer#toString("utf8"): WHATWG decoding with maximal-subpart U+FFFD.
func DecodeUTF8(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	var sb strings.Builder
	for i := 0; i < len(b); {
		r, n := utf8.DecodeRune(b[i:])
		if r != utf8.RuneError || n != 1 {
			sb.WriteRune(r)
			i += n
			continue
		}
		need, lo, hi := 0, byte(0x80), byte(0xBF)
		switch c := b[i]; {
		case c >= 0xC2 && c <= 0xDF:
			need = 1
		case c >= 0xE0 && c <= 0xEF:
			need = 2
			if c == 0xE0 {
				lo = 0xA0
			} else if c == 0xED {
				hi = 0x9F
			}
		case c >= 0xF0 && c <= 0xF4:
			need = 3
			if c == 0xF0 {
				lo = 0x90
			} else if c == 0xF4 {
				hi = 0x8F
			}
		}
		j := i + 1
		for k := 0; k < need && j < len(b); k++ {
			if b[j] < lo || b[j] > hi {
				break
			}
			lo, hi = 0x80, 0xBF
			j++
		}
		sb.WriteRune(utf8.RuneError)
		i = j
	}
	return sb.String()
}

// ToLower is String.prototype.toLowerCase (approximated by Unicode simple folding).
func ToLower(s string) string { return strings.ToLower(s) }
