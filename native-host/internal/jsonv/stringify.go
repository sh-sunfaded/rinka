package jsonv

import (
	"math"
	"strconv"
	"strings"
)

// FormatNumber is Number.prototype.toString().
func FormatNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expPart, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	exp, _ := strconv.Atoi(expPart)
	k, n := len(digits), exp+1
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	es := "+"
	if n-1 < 0 {
		es = "-"
	}
	ev := strconv.Itoa(abs(n - 1))
	if k == 1 {
		return sign + digits + "e" + es + ev
	}
	return sign + digits[:1] + "." + digits[1:] + "e" + es + ev
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

const hexDigits = "0123456789abcdef"

func quote(sb *strings.Builder, s string) {
	sb.WriteByte('"')
	for i := 0; i < len(s); {
		r, n := DecodeRune(s, i)
		switch {
		case r == '"':
			sb.WriteString(`\"`)
		case r == '\\':
			sb.WriteString(`\\`)
		case r == '\b':
			sb.WriteString(`\b`)
		case r == '\f':
			sb.WriteString(`\f`)
		case r == '\n':
			sb.WriteString(`\n`)
		case r == '\r':
			sb.WriteString(`\r`)
		case r == '\t':
			sb.WriteString(`\t`)
		case r < 0x20 || (r >= 0xD800 && r <= 0xDFFF):
			sb.WriteString(`\u`)
			sb.WriteByte(hexDigits[r>>12&0xF])
			sb.WriteByte(hexDigits[r>>8&0xF])
			sb.WriteByte(hexDigits[r>>4&0xF])
			sb.WriteByte(hexDigits[r&0xF])
		default:
			sb.WriteString(s[i : i+n])
		}
		i += n
	}
	sb.WriteByte('"')
}

// Quote returns the JSON.stringify form of a string.
func Quote(s string) string {
	var sb strings.Builder
	quote(&sb, s)
	return sb.String()
}

func skippable(v any) bool {
	switch v.(type) {
	case Undefined, Function:
		return true
	}
	return false
}

func write(sb *strings.Builder, v any, indent, cur string) {
	switch x := v.(type) {
	case nil:
		sb.WriteString("null")
	case bool:
		if x {
			sb.WriteString("true")
		} else {
			sb.WriteString("false")
		}
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			sb.WriteString("null")
		} else {
			sb.WriteString(FormatNumber(x))
		}
	case int:
		sb.WriteString(strconv.Itoa(x))
	case string:
		quote(sb, x)
	case []any:
		if len(x) == 0 {
			sb.WriteString("[]")
			return
		}
		inner := cur + indent
		sb.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				sb.WriteByte(',')
			}
			if indent != "" {
				sb.WriteString("\n" + inner)
			}
			if skippable(e) {
				sb.WriteString("null")
			} else {
				write(sb, e, indent, inner)
			}
		}
		if indent != "" {
			sb.WriteString("\n" + cur)
		}
		sb.WriteByte(']')
	case *Object:
		inner := cur + indent
		sb.WriteByte('{')
		first := true
		for _, k := range x.Keys() {
			e := x.vals[k]
			if skippable(e) {
				continue
			}
			if !first {
				sb.WriteByte(',')
			}
			first = false
			if indent != "" {
				sb.WriteString("\n" + inner)
			}
			quote(sb, k)
			sb.WriteByte(':')
			if indent != "" {
				sb.WriteByte(' ')
			}
			write(sb, e, indent, inner)
		}
		if !first && indent != "" {
			sb.WriteString("\n" + cur)
		}
		sb.WriteByte('}')
	default:
		sb.WriteString("null")
	}
}

// Stringify is JSON.stringify(v); ok is false where JS returns undefined.
func Stringify(v any) (string, bool) {
	return StringifyIndent(v, 0)
}

// StringifyIndent is JSON.stringify(v, null, n).
func StringifyIndent(v any, n int) (string, bool) {
	if skippable(v) {
		return "", false
	}
	var sb strings.Builder
	write(&sb, v, strings.Repeat(" ", n), "")
	return sb.String(), true
}

// MustStringify is Stringify for values known to be serializable.
func MustStringify(v any) string {
	s, _ := Stringify(v)
	return s
}

// MustStringifyIndent is JSON.stringify(v, null, n) for values known to serialize.
func MustStringifyIndent(v any, n int) string {
	s, _ := StringifyIndent(v, n)
	return s
}
