// Package jsonv models JavaScript JSON values so that the Go host reproduces the
// TypeScript host byte for byte: own-property key order (array-index keys first),
// undefined and function members, JS number formatting and JSON.parse errors.
package jsonv

import (
	"math"
	"sort"
	"strconv"
)

// Undefined is JavaScript undefined. Object members holding it are skipped by Stringify.
type Undefined struct{}

// Function stands for a JavaScript function value (typeof "function").
type Function struct{}

// Object is a JavaScript plain object with own-property order semantics.
type Object struct {
	keys []string
	vals map[string]any
}

// O builds an object from alternating key/value arguments, like a TS object literal.
func O(kv ...any) *Object {
	o := &Object{vals: map[string]any{}}
	for i := 0; i+1 < len(kv); i += 2 {
		o.Set(kv[i].(string), kv[i+1])
	}
	return o
}

// Has reports an own property (also true for members holding undefined).
func (o *Object) Has(k string) bool {
	if o == nil {
		return false
	}
	_, ok := o.vals[k]
	return ok
}

// Get returns the member or Undefined when absent.
func (o *Object) Get(k string) any {
	if o == nil {
		return Undefined{}
	}
	if v, ok := o.vals[k]; ok {
		return v
	}
	return Undefined{}
}

// Set assigns a member, keeping the first insertion position on overwrite.
func (o *Object) Set(k string, v any) *Object {
	if o.vals == nil {
		o.vals = map[string]any{}
	}
	if _, ok := o.vals[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.vals[k] = v
	return o
}

// Delete removes a member.
func (o *Object) Delete(k string) {
	if _, ok := o.vals[k]; !ok {
		return
	}
	delete(o.vals, k)
	for i, key := range o.keys {
		if key == k {
			o.keys = append(o.keys[:i:i], o.keys[i+1:]...)
			return
		}
	}
}

// Len is the number of own properties.
func (o *Object) Len() int {
	if o == nil {
		return 0
	}
	return len(o.keys)
}

func arrayIndex(k string) (uint64, bool) {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= math.MaxUint32 {
		return 0, false
	}
	return n, true
}

// Keys follows Object.keys: array-index keys ascending, then insertion order.
func (o *Object) Keys() []string {
	if o == nil {
		return nil
	}
	var idx, rest []string
	for _, k := range o.keys {
		if _, ok := arrayIndex(k); ok {
			idx = append(idx, k)
		} else {
			rest = append(rest, k)
		}
	}
	sort.Slice(idx, func(i, j int) bool {
		a, _ := arrayIndex(idx[i])
		b, _ := arrayIndex(idx[j])
		return a < b
	})
	return append(idx, rest...)
}

// Clone is a shallow copy ({...o}).
func (o *Object) Clone() *Object {
	c := O()
	for _, k := range o.Keys() {
		c.Set(k, o.vals[k])
	}
	return c
}

// Spread copies every own property of src into o ({...o, ...src}).
func (o *Object) Spread(src *Object) *Object {
	for _, k := range src.Keys() {
		o.Set(k, src.vals[k])
	}
	return o
}

// IsRecord is the TS isRecord guard: a non-array object.
func IsRecord(v any) (*Object, bool) {
	o, ok := v.(*Object)
	return o, ok && o != nil
}

// TypeOf mirrors the JavaScript typeof operator.
func TypeOf(v any) string {
	switch v.(type) {
	case Undefined:
		return "undefined"
	case nil:
		return "object"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	case Function:
		return "function"
	default:
		return "object"
	}
}

// Num returns a JS number value.
func Num(v any) (float64, bool) {
	f, ok := v.(float64)
	return f, ok
}

// Str returns a JS string value.
func Str(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

// IsUndefined reports JS undefined.
func IsUndefined(v any) bool {
	_, ok := v.(Undefined)
	return ok
}

// IsInteger is Number.isInteger.
func IsInteger(v any) bool {
	f, ok := v.(float64)
	return ok && !math.IsInf(f, 0) && !math.IsNaN(f) && math.Trunc(f) == f
}

// IsSafeInteger is Number.isSafeInteger.
func IsSafeInteger(v any) bool {
	f, ok := v.(float64)
	return IsInteger(v) && ok && math.Abs(f) <= 9007199254740991
}

// StrictEqual is === for primitives (objects compare by identity).
func StrictEqual(a, b any) bool {
	switch x := a.(type) {
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case nil:
		return b == nil
	case Undefined:
		return IsUndefined(b)
	case *Object:
		y, ok := b.(*Object)
		return ok && x == y
	}
	return false
}

// ToString is String(v) for primitive values.
func ToString(v any) string {
	switch x := v.(type) {
	case Undefined:
		return "undefined"
	case nil:
		return "null"
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return FormatNumber(x)
	case string:
		return x
	case []any:
		out := ""
		for i, e := range x {
			if i > 0 {
				out += ","
			}
			if e != nil && !IsUndefined(e) {
				out += ToString(e)
			}
		}
		return out
	case Function:
		return "function"
	}
	return "[object Object]"
}
