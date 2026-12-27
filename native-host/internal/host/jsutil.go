package host

import (
	"errors"
	"io/fs"
	"math"
	"strconv"
	"strings"
	"syscall"

	"github.com/sh-sunfaded/rinka/native-host/internal/jsonv"
)

func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// jsTrim is String.prototype.trim.
func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

// jsNumber is Number(string).
func jsNumber(raw string) float64 {
	s := jsTrim(raw)
	if s == "" {
		return 0
	}
	if len(s) > 2 && s[0] == '0' {
		radix := 0
		switch s[1] {
		case 'x', 'X':
			radix = 16
		case 'o', 'O':
			radix = 8
		case 'b', 'B':
			radix = 2
		}
		if radix != 0 {
			v := 0.0
			for _, c := range s[2:] {
				d, err := strconv.ParseUint(string(c), radix, 8)
				if err != nil {
					return math.NaN()
				}
				v = v*float64(radix) + float64(d)
			}
			return v
		}
	}
	body := strings.TrimLeft(s, "+-")
	if len(s)-len(body) > 1 {
		return math.NaN()
	}
	if body == "Infinity" {
		if s[0] == '-' {
			return math.Inf(-1)
		}
		return math.Inf(1)
	}
	i, digits := 0, 0
	for i < len(body) && body[i] >= '0' && body[i] <= '9' {
		i, digits = i+1, digits+1
	}
	if i < len(body) && body[i] == '.' {
		i++
		for i < len(body) && body[i] >= '0' && body[i] <= '9' {
			i, digits = i+1, digits+1
		}
	}
	if digits == 0 {
		return math.NaN()
	}
	if i < len(body) && (body[i] == 'e' || body[i] == 'E') {
		i++
		if i < len(body) && (body[i] == '+' || body[i] == '-') {
			i++
		}
		start := i
		for i < len(body) && body[i] >= '0' && body[i] <= '9' {
			i++
		}
		if i == start {
			return math.NaN()
		}
	}
	if i != len(body) {
		return math.NaN()
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		var ne *strconv.NumError
		if errors.As(err, &ne) && ne.Err == strconv.ErrRange {
			return f
		}
		return math.NaN()
	}
	return f
}

func fmtNum(f float64) string { return jsonv.FormatNumber(f) }

var errnoText = map[syscall.Errno][2]string{
	syscall.ENOENT:  {"ENOENT", "no such file or directory"},
	syscall.EACCES:  {"EACCES", "permission denied"},
	syscall.EEXIST:  {"EEXIST", "file already exists"},
	syscall.ENOTDIR: {"ENOTDIR", "not a directory"},
	syscall.EISDIR:  {"EISDIR", "illegal operation on a directory"},
	syscall.ELOOP:   {"ELOOP", "too many symbolic links encountered"},
	syscall.EPERM:   {"EPERM", "operation not permitted"},
	syscall.EROFS:   {"EROFS", "read-only file system"},
	syscall.ENOSPC:  {"ENOSPC", "no space left on device"},
}

// nodeFsError formats an fs error like Node: "ENOENT: no such file or directory, open '/x'".
func nodeFsError(err error, syscallName, path string) error {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if t, ok := errnoText[errno]; ok {
			msg := t[0] + ": " + t[1] + ", " + syscallName
			if path != "" {
				msg += " '" + path + "'"
			}
			return &fsError{msg: msg, code: t[0]}
		}
	}
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return &fsError{msg: pe.Err.Error() + ", " + syscallName + " '" + path + "'"}
	}
	return err
}

type fsError struct{ msg, code string }

func (e *fsError) Error() string { return e.msg }

func isNotExist(err error) bool { return errors.Is(err, fs.ErrNotExist) }
