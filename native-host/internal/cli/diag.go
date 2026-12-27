package cli

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// Network is the I/O used by check/diagnose; tests replace it.
type Network interface {
	// Post sends one request without following redirects. code is a curl-style
	// exit code (0 on any HTTP response).
	Post(url string, headers [][2]string, body string, timeout time.Duration) (status int, respBody []byte, code int)
	// Tailscale returns combined output of `tailscale funnel status`, or found=false.
	Tailscale() (out string, found bool)
	// CertNotAfter returns the leaf certificate expiry of host:443.
	CertNotAfter(host string) (time.Time, bool)
	Now() time.Time
}

// RealNetwork uses net/http, os/exec and crypto/tls.
type RealNetwork struct{}

func curlCode(err error) int {
	var ne net.Error
	var dnsErr *net.DNSError
	var certErr *tls.CertificateVerificationError
	switch {
	case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &ne) && ne.Timeout():
		return 28
	case errors.As(err, &dnsErr):
		return 6
	case errors.As(err, &certErr):
		return 60
	case strings.Contains(err.Error(), "tls:"):
		return 35
	case strings.Contains(err.Error(), "connection refused"):
		return 7
	}
	return 7
}

func (RealNetwork) Post(url string, headers [][2]string, body string, timeout time.Duration) (int, []byte, int) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", url, strings.NewReader(body))
	if err != nil {
		return 0, nil, 3
	}
	req.Header.Del("User-Agent")
	for _, h := range headers {
		req.Header.Set(h[0], h[1])
	}
	client := &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, curlCode(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, b, curlCode(err)
	}
	return resp.StatusCode, b, 0
}

func (RealNetwork) Tailscale() (string, bool) {
	path, err := exec.LookPath("tailscale")
	if err != nil {
		return "", false
	}
	out, _ := exec.Command(path, "funnel", "status").CombinedOutput()
	return string(out), true
}

func (RealNetwork) CertNotAfter(host string) (time.Time, bool) {
	dialer := &net.Dialer{Timeout: 8 * time.Second}
	// Only the expiry date is read (like `openssl s_client | openssl x509 -enddate`);
	// nothing is sent over this connection, so verification is not required here.
	conn, err := tls.DialWithDialer(dialer, "tcp", net.JoinHostPort(host, "443"), &tls.Config{ServerName: host, InsecureSkipVerify: true}) // NOSONAR
	if err != nil {
		return time.Time{}, false
	}
	defer conn.Close()
	certs := conn.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return time.Time{}, false
	}
	return certs[0].NotAfter, true
}

func (RealNetwork) Now() time.Time { return time.Now() }

// validateDiagnosticURL accepts local HTTP or remote HTTPS without credentials, query or fragment.
func validateDiagnosticURL(url string) string {
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		return "rinka: URLは絶対HTTP(S)で指定してください"
	}
	if strings.ContainsAny(url, "?#") {
		return "rinka: URLのquery・fragmentは拒否します"
	}
	if strings.ContainsFunc(url, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\\' }) {
		return "rinka: URLの空白・制御文字・backslashは拒否します"
	}
	rest := url[strings.Index(url, "://")+3:]
	authority, _, _ := strings.Cut(rest, "/")
	if authority == "" {
		return "rinka: URLのhostが空です"
	}
	if strings.Contains(authority, "@") {
		return "rinka: URLのuserinfoは拒否します"
	}
	host, port := authority, ""
	if strings.HasPrefix(authority, "[") {
		end := strings.Index(authority, "]")
		if end < 0 {
			return "rinka: IPv6 URLのbracketが閉じていません"
		}
		after := authority[end+1:]
		if after != "" && !strings.HasPrefix(after, ":") {
			return "rinka: IPv6 URLのport指定が不正です"
		}
		if strings.HasPrefix(after, ":") {
			port = after[1:]
		}
		host = authority[:end+1]
	} else if i := strings.LastIndex(authority, ":"); i >= 0 {
		host, port = authority[:i], authority[i+1:]
		if host == "" || strings.Contains(host, ":") {
			return "rinka: URLのhost/port指定が不正です"
		}
	}
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || len(port) > 5 || strings.ContainsAny(port, "+-") || n < 1 || n > 65535 {
			return "rinka: URLのportは1〜65535の整数で指定してください"
		}
	}
	if strings.HasPrefix(url, "http://") && host != "localhost" && host != "127.0.0.1" && host != "[::1]" {
		return "rinka: local以外のHTTPは拒否します。遠隔URLはHTTPSを指定してください"
	}
	return ""
}

const pingBody = `{"jsonrpc":"2.0","id":1,"method":"ping"}`
const allowedOrigin = "https://chat.mistral.ai"

func check(e *Env, args []string) int {
	if len(args) > 1 {
		fmt.Fprintln(e.Stderr, "使い方: rinka-host check [URL]")
		return 64
	}
	url := localURL(e)
	if len(args) == 1 && args[0] != "" {
		url = args[0]
	}
	if msg := validateDiagnosticURL(url); msg != "" {
		fmt.Fprintln(e.Stderr, msg)
		return 64
	}
	tok, src, ok := resolveToken(e)
	if !ok {
		fmt.Fprintln(e.Stdout, "rinka: check → トークンファイルがありません（"+src+"）。rinka-host token で生成してください")
		return 1
	}
	status, _, code := e.Net.Post(url, [][2]string{{"Authorization", "Bearer " + tok}, {"Origin", allowedOrigin}, {"Content-Type", "application/json"}}, pingBody, 8*time.Second)
	out := func(lines ...string) {
		for _, l := range lines {
			fmt.Fprintln(e.Stdout, l)
		}
	}
	if code != 0 {
		out("rinka: check → "+url+" へ接続できません（curl終了コード "+strconv.Itoa(code)+"）＝ host/上流経路落ち",
			"  トグルがOFFならONに。上流経路を使うならproxy側の状態を確認",
			"  Tailscale固有の検査は diagnose --tailscale [URL] を使う")
		return 1
	}
	s := fmt.Sprintf("%03d", status)
	switch status {
	case 200, 202:
		out("rinka: check → "+s+"（正常）。host・トークン・Originは通っています",
			"  繋がらないならVibe Work側の登録（URL・Bearer）を見直してください")
		return 0
	case 401:
		out("rinka: check → 401。hostは稼働中ですがトークンが違います（" + src + " とhost側の鍵の食い違い。token再生成後にhostをspawnし直していない等）")
	case 403:
		out("rinka: check → 403。Origin/上流経路の問題です（許可Origin・上流proxyのURLとリスナーを確認）")
	case 404:
		out("rinka: check → 404。URLが POST /mcp に届いていません（URL末尾の /mcp を確認）")
	default:
		out("rinka: check → 想定外の応答 " + s + "。~/.config/rinka/audit.jsonl を確認してください")
	}
	return 1
}

func diagnose(e *Env, args []string) int {
	tailscale := false
	if len(args) > 0 && args[0] == "--tailscale" {
		tailscale = true
		args = args[1:]
	}
	if len(args) > 1 {
		fmt.Fprintln(e.Stderr, "使い方: rinka-host diagnose [--tailscale] [URL]")
		return 64
	}
	local := localURL(e)
	upstream := ""
	if len(args) == 1 {
		upstream = args[0]
	}
	if msg := validateDiagnosticURL(local); msg != "" {
		fmt.Fprintln(e.Stderr, msg)
		return 64
	}
	if upstream != "" {
		if msg := validateDiagnosticURL(upstream); msg != "" {
			fmt.Fprintln(e.Stderr, msg)
			return 64
		}
	}
	tok, src, ok := resolveToken(e)
	if !ok {
		tok, src = "", ""
	}
	out := func(lines ...string) {
		for _, l := range lines {
			fmt.Fprintln(e.Stdout, l)
		}
	}
	auth := [][2]string{}
	if tok != "" {
		auth = append(auth, [2]string{"Authorization", "Bearer " + tok})
	}
	json := [2]string{"Content-Type", "application/json"}
	origin := [2]string{"Origin", allowedOrigin}
	accept := [2]string{"Accept", "application/json, text/event-stream"}
	statusText := func(status, code int) string {
		if code != 0 {
			return "CONNFAIL"
		}
		return fmt.Sprintf("%03d", status)
	}

	out("== rinka diagnose ==")
	s1, _, c1 := e.Net.Post(local, [][2]string{{"Authorization", "Bearer diagnose-dummy"}, json}, pingBody, 5*time.Second)
	if c1 != 0 || s1 == 0 {
		out("L1 host到達: FAIL ("+local+" に接続できません) = hostプロセスがいない",
			"  → FirefoxのrinkaトグルがONか確認（OFFならクリックでON。spawnされていない）")
		return 1
	}
	out("L1 host到達: OK (HTTP " + statusText(s1, 0) + "。401でもhost自体は生きている)")

	if tok == "" {
		out("L2 トークン: SKIP (トークン未解決: " + e.tokenPath() + " が無ければ rinka-host token で生成)")
	} else {
		s2, _, c2 := e.Net.Post(local, append(append([][2]string{}, auth...), origin, json), pingBody, 5*time.Second)
		st := statusText(s2, c2)
		if st == "200" || st == "202" {
			out("L2 トークン: OK (HTTP " + st + "。" + src + " はhost側の鍵と一致)")
		} else {
			out("L2 トークン: FAIL (HTTP "+st+") = "+src+" とhost側の鍵が不一致",
				"  → tokenを再生成したならhostのspawnし直しも必要（起動時に読むため）")
			return 1
		}
		_, initBody, ci := e.Net.Post(local, append(append([][2]string{}, auth...), origin, json, accept),
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rinka-diagnose","version":"0"}}}`, 8*time.Second)
		if ci != 0 {
			initBody = nil
		}
		if hasServerInfo(initBody) {
			out("L3 handshake: OK (initialize応答のserverInfoを確認。応答本文は表示しない)")
		} else {
			out("L3 handshake: FAIL (initialize応答にserverInfoがありません。応答本文は表示しない)")
			return 1
		}
		_, listBody, cl := e.Net.Post(local, append(append([][2]string{}, auth...), origin, json, accept),
			`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, 8*time.Second)
		if cl != 0 {
			listBody = nil
		}
		n := bytes.Count(listBody, []byte(`"name":"`))
		out("L3 tools/list: " + strconv.Itoa(n) + " 本（27本なら正常）")
		if n != 27 {
			out("  → host側のツールカタログが27本と一致しません（コード異常。応答本文は表示しない）")
			return 1
		}
	}

	showStatus := func() {
		out("  tailscale funnel status:")
		text, found := e.Net.Tailscale()
		if !found {
			out("    tailscale commandが見つかりません")
			return
		}
		for _, l := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
			if text != "" {
				out("    " + l)
			}
		}
	}
	switch {
	case upstream != "":
		s4, _, c4 := e.Net.Post(upstream, append(append([][2]string{}, auth...), origin, json), pingBody, 8*time.Second)
		st := statusText(s4, c4)
		legend := "（200/202=OK・401=トークン不一致・403=Origin経路・CONNFAIL=host/上流経路落ち）"
		if tailscale {
			out("L4 Tailscale: " + upstream + " → HTTP " + st + legend)
			showStatus()
			fhost := upstream[strings.Index(upstream, "://")+3:]
			fhost, _, _ = strings.Cut(fhost, "/")
			fhost, _, _ = strings.Cut(fhost, ":")
			if strings.HasSuffix(fhost, ".ts.net") {
				if end, ok := e.Net.CertNotAfter(fhost); ok {
					days := (end.Unix() - e.Net.Now().Unix()) / 86400
					out("L4 Tailscale証明書: " + fhost + " の残り約 " + strconv.FormatInt(days, 10) + " 日（14日未満は更新トラブルの疑い）")
				}
			}
		} else {
			out("L4 上流経路: " + upstream + " → HTTP " + st + legend)
		}
	case tailscale:
		out("L4 Tailscale: URL未指定（statusだけを検査）")
		showStatus()
	default:
		out("L4 上流経路: SKIP (URL未指定。汎用proxy等のURLを引数に指定)")
	}
	out("L5 Vibe Work側登録: 目視で確認してください",
		"  1. 会話ページを再読込してコネクタを再承認（server側セッションが0 toolsになる既知事例=2026-12-10実害）",
		"  2. Vibe Workのコネクタ設定で登録URL・Bearerを再確認",
		"  3. list_connector_tools でツール数を確認（0件なら登録側が原因。L1-L3が緑ならhostは正常）",
		"  4. トグルOFF→ON（設定のReconnectも）でhostをspawnし直す")
	return 0
}

// hasServerInfo mirrors grep -o '"serverInfo":{[^}]*}'.
func hasServerInfo(body []byte) bool {
	i := bytes.Index(body, []byte(`"serverInfo":{`))
	return i >= 0 && bytes.IndexByte(body[i:], '}') >= 0
}
