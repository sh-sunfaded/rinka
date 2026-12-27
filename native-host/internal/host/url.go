package host

import (
	"net/netip"
	"strconv"
	"strings"
	"unicode/utf8"
)

// parsedURL is the subset of a WHATWG URL record the host needs.
type parsedURL struct {
	Protocol           string // "https:"
	Username, Password string
	Host               string // serialized host
	Port               string // "" when absent or default
}

var specialPorts = map[string]string{"http": "80", "https": "443", "ws": "80", "wss": "443", "ftp": "21", "file": ""}

// Origin is URL#origin for http(s).
func (u *parsedURL) Origin() string {
	o := u.Protocol + "//" + u.Host
	if u.Port != "" {
		o += ":" + u.Port
	}
	return o
}

func isASCIIAlpha(c byte) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' }

// parseURL approximates `new URL(raw)` (no base). ok=false where it would throw.
// Domains are lower-cased and punycoded; full UTS #46 mapping is not applied.
func parseURL(raw string) (*parsedURL, bool) {
	s := strings.TrimFunc(raw, func(r rune) bool { return r <= 0x20 })
	s = strings.NewReplacer("\t", "", "\n", "", "\r", "").Replace(s)
	i := 0
	if len(s) == 0 || !isASCIIAlpha(s[0]) {
		return nil, false
	}
	for i < len(s) && (isASCIIAlpha(s[i]) || s[i] >= '0' && s[i] <= '9' || s[i] == '+' || s[i] == '-' || s[i] == '.') {
		i++
	}
	if i >= len(s) || s[i] != ':' {
		return nil, false
	}
	scheme := strings.ToLower(s[:i])
	rest := s[i+1:]
	u := &parsedURL{Protocol: scheme + ":"}
	defPort, special := specialPorts[scheme]
	if scheme == "file" {
		return u, true
	}
	if special {
		rest = strings.TrimLeft(rest, "/\\")
	} else if strings.HasPrefix(rest, "//") {
		rest = rest[2:]
	} else {
		return u, true // opaque path
	}
	end := strings.IndexAny(rest, "/?#")
	if special {
		end = strings.IndexAny(rest, "/\\?#")
	}
	if end < 0 {
		end = len(rest)
	}
	authority := rest[:end]
	if at := strings.LastIndexByte(authority, '@'); at >= 0 {
		userinfo := authority[:at]
		authority = authority[at+1:]
		user, pass, _ := strings.Cut(userinfo, ":")
		u.Username, u.Password = user, pass
	}
	hostPart, port := authority, ""
	if strings.HasPrefix(authority, "[") {
		close := strings.IndexByte(authority, ']')
		if close < 0 {
			return nil, false
		}
		hostPart = authority[:close+1]
		after := authority[close+1:]
		if after != "" {
			if after[0] != ':' {
				return nil, false
			}
			port = after[1:]
		}
	} else if c := strings.IndexByte(authority, ':'); c >= 0 {
		hostPart, port = authority[:c], authority[c+1:]
	}
	if port != "" {
		for j := 0; j < len(port); j++ {
			if port[j] < '0' || port[j] > '9' {
				return nil, false
			}
		}
		n, err := strconv.ParseUint(strings.TrimLeft(port, "0")+"0", 10, 64)
		if err != nil || n/10 > 65535 {
			return nil, false
		}
		port = strconv.FormatUint(n/10, 10)
		if special && port == defPort {
			port = ""
		}
	}
	u.Port = port
	if hostPart == "" {
		if special || u.Username != "" || u.Password != "" || port != "" {
			return nil, false
		}
		return u, true
	}
	host, ok := parseHost(hostPart, special)
	if !ok {
		return nil, false
	}
	u.Host = host
	return u, true
}

func parseHost(in string, special bool) (string, bool) {
	if strings.HasPrefix(in, "[") {
		if !strings.HasSuffix(in, "]") {
			return "", false
		}
		inner := in[1 : len(in)-1]
		if strings.ContainsAny(inner, "%") {
			return "", false
		}
		a, err := netip.ParseAddr(inner)
		if err != nil || !a.Is6() {
			return "", false
		}
		return "[" + serializeIPv6(a.As16()) + "]", true
	}
	const forbidden = "\x00\t\n\r #/:<>?@[\\]^|"
	if !special {
		if strings.ContainsAny(in, forbidden) {
			return "", false
		}
		return in, true
	}
	decoded := percentDecode(in)
	if !utf8.ValidString(decoded) {
		return "", false
	}
	ascii, ok := domainToASCII(decoded)
	if !ok || ascii == "" {
		return "", false
	}
	for _, r := range ascii {
		if r < 0x20 || r == 0x7F || r == '%' || strings.ContainsRune(forbidden, r) {
			return "", false
		}
	}
	if endsInNumber(ascii) {
		return parseIPv4(ascii)
	}
	return ascii, true
}

func percentDecode(s string) string {
	var b []byte
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			v, _ := strconv.ParseUint(s[i+1:i+3], 16, 8)
			b = append(b, byte(v))
			i += 2
			continue
		}
		b = append(b, s[i])
	}
	return string(b)
}

func isHex(c byte) bool { return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' }

func domainToASCII(d string) (string, bool) {
	d = strings.ToLower(d)
	labels := strings.Split(strings.NewReplacer("\u3002", ".", "\uff0e", ".", "\uff61", ".").Replace(d), ".")
	for i, l := range labels {
		ascii := true
		for j := 0; j < len(l); j++ {
			if l[j] >= 0x80 {
				ascii = false
				break
			}
		}
		if ascii {
			continue
		}
		p, ok := punycodeEncode(l)
		if !ok {
			return "", false
		}
		labels[i] = "xn--" + p
	}
	return strings.Join(labels, "."), true
}

func punycodeEncode(input string) (string, bool) {
	const base, tmin, tmax, skew, damp = 36, 1, 26, 38, 700
	runes := []rune(input)
	var out []byte
	for _, r := range runes {
		if r < 0x80 {
			out = append(out, byte(r))
		}
	}
	b := len(out)
	h := b
	if b > 0 {
		out = append(out, '-')
	}
	n, delta, bias := rune(128), 0, 72
	digit := func(d int) byte {
		if d < 26 {
			return byte('a' + d)
		}
		return byte('0' + d - 26)
	}
	adapt := func(delta, numPoints int, first bool) int {
		if first {
			delta /= damp
		} else {
			delta /= 2
		}
		delta += delta / numPoints
		k := 0
		for delta > ((base-tmin)*tmax)/2 {
			delta /= base - tmin
			k += base
		}
		return k + (base-tmin+1)*delta/(delta+skew)
	}
	for h < len(runes) {
		m := rune(0x7FFFFFFF)
		for _, r := range runes {
			if r >= n && r < m {
				m = r
			}
		}
		delta += int(m-n) * (h + 1)
		n = m
		for _, r := range runes {
			if r < n {
				delta++
			}
			if r == n {
				q := delta
				for k := base; ; k += base {
					t := k - bias
					if t < tmin {
						t = tmin
					} else if t > tmax {
						t = tmax
					}
					if q < t {
						break
					}
					out = append(out, digit(t+(q-t)%(base-t)))
					q = (q - t) / (base - t)
				}
				out = append(out, digit(q))
				bias = adapt(delta, h+1, h == b)
				delta = 0
				h++
			}
		}
		delta++
		n++
	}
	return string(out), true
}

func endsInNumber(s string) bool {
	parts := strings.Split(s, ".")
	if parts[len(parts)-1] == "" {
		if len(parts) == 1 {
			return false
		}
		parts = parts[:len(parts)-1]
	}
	last := parts[len(parts)-1]
	if last != "" && strings.Trim(last, "0123456789") == "" {
		return true
	}
	if l := strings.ToLower(last); strings.HasPrefix(l, "0x") && strings.Trim(l[2:], "0123456789abcdef") == "" {
		return true
	}
	return false
}

func parseIPv4Number(p string) (uint64, bool) {
	if p == "" {
		return 0, false
	}
	radix := 10
	if len(p) >= 2 && (p[:2] == "0x" || p[:2] == "0X") {
		p, radix = p[2:], 16
	} else if len(p) >= 2 && p[0] == '0' {
		p, radix = p[1:], 8
	}
	if p == "" {
		return 0, true
	}
	n, err := strconv.ParseUint(p, radix, 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return 1 << 40, true
		}
		return 0, false
	}
	return n, true
}

func parseIPv4(s string) (string, bool) {
	parts := strings.Split(s, ".")
	if parts[len(parts)-1] == "" && len(parts) > 1 {
		parts = parts[:len(parts)-1]
	}
	if len(parts) > 4 {
		return "", false
	}
	nums := make([]uint64, len(parts))
	for i, p := range parts {
		n, ok := parseIPv4Number(p)
		if !ok {
			return "", false
		}
		nums[i] = n
	}
	for _, n := range nums[:len(nums)-1] {
		if n > 255 {
			return "", false
		}
	}
	last := nums[len(nums)-1]
	if last >= uint64(1)<<(8*(5-len(nums))) {
		return "", false
	}
	v := last
	for i, n := range nums[:len(nums)-1] {
		v += n << (8 * (3 - i))
	}
	return strconv.FormatUint(v>>24&255, 10) + "." + strconv.FormatUint(v>>16&255, 10) + "." +
		strconv.FormatUint(v>>8&255, 10) + "." + strconv.FormatUint(v&255, 10), true
}

func serializeIPv6(b [16]byte) string {
	var pieces [8]uint16
	for i := range pieces {
		pieces[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
	}
	bestStart, bestLen := -1, 1
	for i := 0; i < 8; {
		if pieces[i] != 0 {
			i++
			continue
		}
		j := i
		for j < 8 && pieces[j] == 0 {
			j++
		}
		if j-i > bestLen {
			bestStart, bestLen = i, j-i
		}
		i = j
	}
	var sb strings.Builder
	for i := 0; i < 8; i++ {
		if i == bestStart {
			sb.WriteString("::")
			i += bestLen - 1
			continue
		}
		if sb.Len() > 0 && !strings.HasSuffix(sb.String(), ":") {
			sb.WriteByte(':')
		}
		sb.WriteString(strconv.FormatUint(uint64(pieces[i]), 16))
	}
	return sb.String()
}
