package jsonv

import (
	"errors"
	"strconv"
	"strings"
)

type parser struct {
	src   string
	units []uint16
	pos   int // index in UTF-16 units
}

// Parse is JSON.parse with V8 (Node 22) error messages.
func Parse(src string) (any, error) {
	p := &parser{src: src, units: Units(src)}
	p.ws()
	v, err := p.value()
	if err != nil {
		return nil, err
	}
	p.ws()
	if p.pos < len(p.units) {
		return nil, p.atSep("Unexpected non-whitespace character after JSON", "")
	}
	return v, nil
}

func (p *parser) at(msg string) error { return p.atSep(msg, " in JSON") }

func (p *parser) atSep(msg, sep string) error {
	line, col := 1, 1
	for i := 0; i < p.pos && i < len(p.units); i++ {
		if p.units[i] == '\n' {
			line, col = line+1, 1
		} else {
			col++
		}
	}
	return errors.New(msg + sep + " at position " + strconv.Itoa(p.pos) + " (line " + strconv.Itoa(line) + " column " + strconv.Itoa(col) + ")")
}

func (p *parser) eof() error { return errors.New("Unexpected end of JSON input") }

func (p *parser) unexpected() error {
	if p.pos >= len(p.units) {
		return p.eof()
	}
	tok := FromUnits(p.units[p.pos : p.pos+1])
	switch p.src {
	case "NaN", "Infinity", "undefined", "[object Object]":
		return errors.New(`"` + p.src + `" is not valid JSON`)
	}
	n := len(p.units)
	const ctx = 10
	var snippet string
	switch {
	case n < 2*ctx+1:
		snippet = `"` + p.src + `"`
	case p.pos < ctx:
		snippet = `"` + FromUnits(p.units[:p.pos+ctx]) + `"...`
	case p.pos < n-ctx:
		snippet = `..."` + FromUnits(p.units[p.pos-ctx:p.pos+ctx]) + `"...`
	default:
		snippet = `..."` + FromUnits(p.units[p.pos-ctx:]) + `"`
	}
	return errors.New("Unexpected token '" + tok + "', " + snippet + " is not valid JSON")
}

func (p *parser) peek() int {
	if p.pos >= len(p.units) {
		return -1
	}
	return int(p.units[p.pos])
}

func (p *parser) ws() {
	for p.pos < len(p.units) {
		switch p.units[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *parser) value() (any, error) {
	switch c := p.peek(); {
	case c == -1:
		return nil, p.eof()
	case c == '{':
		return p.object()
	case c == '[':
		return p.array()
	case c == '"':
		return p.str()
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	case c == 't':
		return p.literal("true", true)
	case c == 'f':
		return p.literal("false", false)
	case c == 'n':
		return p.literal("null", nil)
	}
	return nil, p.unexpected()
}

func (p *parser) literal(word string, v any) (any, error) {
	for i := 0; i < len(word); i++ {
		if p.pos >= len(p.units) {
			return nil, p.eof()
		}
		if p.units[p.pos] != uint16(word[i]) {
			return nil, p.unexpected()
		}
		p.pos++
	}
	return v, nil
}

func (p *parser) object() (any, error) {
	p.pos++
	o := O()
	p.ws()
	if p.peek() == '}' {
		p.pos++
		return o, nil
	}
	if p.peek() != '"' {
		return nil, p.at("Expected property name or '}'")
	}
	for {
		k, err := p.str()
		if err != nil {
			return nil, err
		}
		p.ws()
		if p.peek() != ':' {
			return nil, p.at("Expected ':' after property name")
		}
		p.pos++
		p.ws()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		o.Set(k, v)
		p.ws()
		switch p.peek() {
		case '}':
			p.pos++
			return o, nil
		case ',':
			p.pos++
			p.ws()
			if p.peek() != '"' {
				return nil, p.at("Expected double-quoted property name")
			}
		default:
			return nil, p.at("Expected ',' or '}' after property value")
		}
	}
}

func (p *parser) array() (any, error) {
	p.pos++
	out := []any{}
	p.ws()
	if p.peek() == ']' {
		p.pos++
		return out, nil
	}
	for {
		p.ws()
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		p.ws()
		switch p.peek() {
		case ']':
			p.pos++
			return out, nil
		case ',':
			p.pos++
		default:
			return nil, p.at("Expected ',' or ']' after array element")
		}
	}
}

func hexVal(c uint16) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

func (p *parser) str() (string, error) {
	p.pos++
	var out []uint16
	for {
		if p.pos >= len(p.units) {
			return "", p.at("Unterminated string")
		}
		c := p.units[p.pos]
		switch {
		case c == '"':
			p.pos++
			return FromUnits(out), nil
		case c < 0x20:
			return "", p.at("Bad control character in string literal")
		case c == '\\':
			p.pos++
			if p.pos >= len(p.units) {
				return "", p.at("Unterminated string")
			}
			e := p.units[p.pos]
			switch e {
			case '"', '\\', '/':
				out = append(out, e)
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'u':
				v := 0
				for i := 0; i < 4; i++ {
					p.pos++
					if p.pos >= len(p.units) {
						return "", p.at("Bad Unicode escape")
					}
					h := hexVal(p.units[p.pos])
					if h < 0 {
						return "", p.at("Bad Unicode escape")
					}
					v = v*16 + h
				}
				out = append(out, uint16(v))
			default:
				return "", p.at("Bad escaped character")
			}
			p.pos++
		default:
			out = append(out, c)
			p.pos++
		}
	}
}

func isDigit(c int) bool { return c >= '0' && c <= '9' }

func (p *parser) number() (any, error) {
	start := p.pos
	if p.peek() == '-' {
		p.pos++
		if !isDigit(p.peek()) {
			return nil, p.at("No number after minus sign")
		}
	}
	if p.peek() == '0' {
		p.pos++
		if isDigit(p.peek()) {
			return nil, p.at("Unexpected number")
		}
	} else {
		for isDigit(p.peek()) {
			p.pos++
		}
	}
	if p.peek() == '.' {
		p.pos++
		if !isDigit(p.peek()) {
			return nil, p.at("Unterminated fractional number")
		}
		for isDigit(p.peek()) {
			p.pos++
		}
	}
	if c := p.peek(); c == 'e' || c == 'E' {
		p.pos++
		if c := p.peek(); c == '+' || c == '-' {
			p.pos++
		}
		if !isDigit(p.peek()) {
			return nil, p.at("Exponent part is missing a number")
		}
		for isDigit(p.peek()) {
			p.pos++
		}
	}
	var sb strings.Builder
	for _, u := range p.units[start:p.pos] {
		sb.WriteByte(byte(u))
	}
	f, err := strconv.ParseFloat(sb.String(), 64)
	if err != nil { // only range errors remain: JS yields ±Infinity or 0 like ParseFloat
		var ne *strconv.NumError
		if !errors.As(err, &ne) || ne.Err != strconv.ErrRange {
			return nil, p.unexpected()
		}
	}
	return f, nil
}
