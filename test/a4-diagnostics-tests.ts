/**
 * A4: 汎用HTTPS診断とTailscale固有診断の分離。
 * distribution-tests.ts からimportし、local mock proxyだけで実行する。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "native-host/install/rinka-host.sh");
const SECRET = "a4-mock-bearer-secret-0123456789abcdef";

const findExecutable = (name: string): string => {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory, name);
    if (!existsSync(candidate)) continue;
    const stat = statSync(candidate);
    if (stat.isFile() && (stat.mode & 0o111) !== 0) return candidate;
  }
  throw new Error(`test command not found: ${name}`);
};

const BASH = findExecutable("bash");
const REAL_CURL = findExecutable("curl");

const cleanPath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "rinka-a4-path-"));
  for (const name of ["bash", "dirname", "readlink", "curl", "grep", "head", "wc", "sed", "date", "cut", "tr"]) {
    symlinkSync(findExecutable(name), join(directory, name));
  }
  return directory;
};

const environment = (path: string, port: number) => ({
  ...process.env,
  HOME: mkdtempSync(join(tmpdir(), "rinka-a4-home-")),
  PATH: path,
  RINKA_HOST: "127.0.0.1",
  RINKA_PORT: String(port),
  RINKA_TOKEN: SECRET,
  RINKA_TOKEN_PATH: join(tmpdir(), "rinka-a4-unused-token"),
});

type RunResult = { status: number | null; output: string };
const run = (args: readonly string[], env: typeof process.env, timeout = 15000): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(BASH, [LAUNCHER, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.stderr.on("data", (chunk: string) => { output += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`launcher timeout: ${args.join(" ")}\n${output}`));
    }, timeout);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
  });

type Seen = {
  method: string;
  url: string;
  authorization: string;
  origin: string;
  contentType: string;
  body: string;
};

type Mock = {
  port: number;
  url: string;
  seen: Seen[];
  close: () => Promise<void>;
};

const startMock = async (initializeVersion = "0", redirectTo = ""): Promise<Mock> => {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const url = req.url ?? "";
      seen.push({
        method: req.method ?? "",
        url,
        authorization: String(req.headers.authorization ?? ""),
        origin: String(req.headers.origin ?? ""),
        contentType: String(req.headers["content-type"] ?? ""),
        body,
      });
      if (url === "/slow") {
        const timer = setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        }, 10000);
        timer.unref();
        return;
      }
      if (url === "/redirect") {
        res.writeHead(302, { Location: redirectTo });
        res.end();
        return;
      }
      const status = /^\/status\/(\d+)$/.exec(url);
      if (status !== null) {
        res.writeHead(Number(status[1]), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mock status", secret: SECRET }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${SECRET}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"unauthorized"}');
        return;
      }
      let rpc: { id?: number; method?: string };
      try {
        rpc = JSON.parse(body) as { id?: number; method?: string };
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (rpc.method === "ping") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
      } else if (rpc.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
          protocolVersion: "2025-06-18", capabilities: {},
          serverInfo: { name: "rinka", version: initializeVersion },
        } }));
      } else if (rpc.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
          tools: Array.from({ length: 27 }, (_, index) => ({ name: `tool${index}`, description: "mock" })),
        } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown" } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
};

const requireTerms = (text: string, terms: readonly string[]): void => {
  for (const term of terms) assert.ok(text.includes(term), `missing: ${term}\n${text}`);
};

const fakeTailscaleCommands = (path: string, log: string, mockUrl: string): Record<string, string> => {
  const tailscale = join(path, "tailscale");
  writeFileSync(tailscale, `#!${BASH}\nprintf 'tailscale %s\\n' "$*" >> "$RINKA_A4_COMMAND_LOG"\nprintf 'mock funnel status\\n'\n`);
  chmodSync(tailscale, 0o755);
  const openssl = join(path, "openssl");
  writeFileSync(openssl, `#!${BASH}\nprintf 'openssl %s\\n' "$*" >> "$RINKA_A4_COMMAND_LOG"\nif [[ "\${1:-}" == "x509" ]]; then\n  printf 'notAfter=Dec 31 23:59:59 2027 GMT\\n'\nfi\n`);
  chmodSync(openssl, 0o755);
  const curl = join(path, "curl");
  rmSync(curl);
  writeFileSync(curl, `#!${BASH}\nargs=("$@")\nfor i in "\${!args[@]}"; do\n  if [[ "\${args[$i]}" == "https://example.ts.net/mcp" ]]; then\n    args[$i]="$RINKA_A4_MOCK_URL"\n  fi\ndone\nexec "${REAL_CURL}" "\${args[@]}"\n`);
  chmodSync(curl, 0o755);
  writeFileSync(log, "");
  return { RINKA_A4_COMMAND_LOG: log, RINKA_A4_MOCK_URL: mockUrl };
};

test("A4: checkはmockへ固定headerとping bodyを送り、Bearerを出さない", async () => {
  const mock = await startMock();
  try {
    const result = await run(["check", mock.url], environment(cleanPath(), mock.port));
    assert.equal(result.status, 0, result.output);
    requireTerms(result.output, ["200", "host・トークン・Origin"]);
    assert.ok(!result.output.includes(SECRET), "Bearerが出力へ漏れた");
    assert.equal(mock.seen.length, 1);
    const seen = mock.seen[0];
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/mcp");
    assert.equal(seen.authorization, `Bearer ${SECRET}`);
    assert.equal(seen.origin, "https://chat.mistral.ai");
    assert.equal(seen.contentType, "application/json");
    assert.deepEqual(JSON.parse(seen.body), { jsonrpc: "2.0", id: 1, method: "ping" });
  } finally {
    await mock.close();
  }
});

test("A4: checkはstatus・redirect・timeoutを汎用文言で分類し、転送先へBearerを送らない", { timeout: 30000 }, async () => {
  const target = await startMock();
  const mock = await startMock("0", target.url);
  try {
    const home = mkdtempSync(join(tmpdir(), "rinka-a4-curl-home-"));
    writeFileSync(join(home, ".curlrc"), "location = true\n");
    const env = { ...environment(cleanPath(), mock.port), HOME: home };
    const cases: ReadonlyArray<readonly [number, string]> = [[401, "トークン"], [403, "Origin/上流経路"], [404, "POST /mcp"], [500, "想定外"]];
    for (const [status, term] of cases) {
      const result = await run(["check", `http://127.0.0.1:${mock.port}/status/${status}`], env);
      assert.notEqual(result.status, 0, `HTTP ${status} が成功扱い`);
      requireTerms(result.output, [term]);
      assert.ok(!result.output.includes(SECRET));
      assert.ok(!result.output.includes("host/funnel"));
    }
    const redirect = await run(["check", `http://127.0.0.1:${mock.port}/redirect`], env);
    assert.notEqual(redirect.status, 0);
    assert.equal(target.seen.length, 0, "redirect転送先へrequestを送った");
    assert.ok(!redirect.output.includes(SECRET));
    const timeout = await run(["check", `http://127.0.0.1:${mock.port}/slow`], env);
    assert.notEqual(timeout.status, 0);
    requireTerms(timeout.output, ["host/上流経路落ち", "curl終了コード 28"]);
    assert.ok(!timeout.output.includes(SECRET));
  } finally {
    await mock.close();
    await target.close();
  }
});

test("A4: diagnoseはTailscale無しで汎用URLまで完走し、応答本文のBearerも出さない", async () => {
  const mock = await startMock(SECRET);
  try {
    const path = cleanPath();
    const env = environment(path, mock.port);
    const remote = await run(["diagnose", mock.url], env);
    assert.equal(remote.status, 0, remote.output);
    requireTerms(remote.output, ["L1 host到達: OK", "L2 トークン: OK", "L3 handshake: OK", "L3 tools/list: 27", "L4 上流経路", "L5 Vibe Work側登録"]);
    assert.ok(!remote.output.includes("funnel"), remote.output);
    assert.ok(!remote.output.includes(SECRET), "initialize応答内のBearerを出力した");
    assert.equal(mock.seen.length, 5);
    assert.ok(mock.seen.every((seen) => seen.authorization === `Bearer ${SECRET}` || seen.authorization === "Bearer diagnose-dummy"));
    const local = await run(["diagnose"], env);
    assert.equal(local.status, 0, local.output);
    requireTerms(local.output, ["L4 上流経路: SKIP", "L5 Vibe Work側登録"]);
    assert.ok(!local.output.includes("tailscale funnel status"));
    assert.ok(!local.output.includes(SECRET));
  } finally {
    await mock.close();
  }
});

test("A4: 汎用diagnoseはts.netでもTailscaleと証明書検査を呼ばない", async () => {
  const mock = await startMock();
  const path = cleanPath();
  const log = join(path, "commands.log");
  try {
    const commandEnv = fakeTailscaleCommands(path, log, mock.url);
    const env = { ...environment(path, mock.port), ...commandEnv };
    const result = await run(["diagnose", "https://example.ts.net/mcp"], env);
    assert.equal(result.status, 0, result.output);
    requireTerms(result.output, ["L4 上流経路"]);
    assert.equal(readFileSync(log, "utf8"), "", "汎用diagnoseがTailscale/opensslを呼んだ");
    assert.ok(!result.output.includes(SECRET));
  } finally {
    await mock.close();
  }
});

test("A4: diagnose --tailscaleだけがstatusとts.net証明書を検査する", async () => {
  const mock = await startMock();
  const path = cleanPath();
  const log = join(path, "commands.log");
  try {
    const commandEnv = fakeTailscaleCommands(path, log, mock.url);
    const env = { ...environment(path, mock.port), ...commandEnv };
    const result = await run(["diagnose", "--tailscale", "https://example.ts.net/mcp"], env);
    assert.equal(result.status, 0, result.output);
    requireTerms(result.output, ["L4 Tailscale", "tailscale funnel status", "証明書"]);
    const commands = readFileSync(log, "utf8");
    requireTerms(commands, ["tailscale funnel status", "openssl s_client", "openssl x509"]);
    assert.ok(!result.output.includes(SECRET));
  } finally {
    await mock.close();
  }
});

test("A4: URL/引数とREADME・field-test・tools.tsの汎用診断契約を固定する", async () => {
  const path = cleanPath();
  const env = environment(path, 1);
  const userinfo = await run(["check", "https://user:pass@127.0.0.1:1/mcp"], env);
  assert.notEqual(userinfo.status, 0);
  requireTerms(userinfo.output, ["userinfo"]);
  const scheme = await run(["check", "file:///etc/passwd"], env);
  assert.notEqual(scheme.status, 0);
  requireTerms(scheme.output, ["HTTP(S)"]);
  const misplaced = await run(["diagnose", "http://127.0.0.1:1/mcp", "--tailscale"], env);
  assert.notEqual(misplaced.status, 0);
  requireTerms(misplaced.output, ["使い方"]);
  const remoteHttp = await run(["check", "http://example.com/mcp"], env);
  assert.notEqual(remoteHttp.status, 0);
  requireTerms(remoteHttp.output, ["HTTPS"]);
  const query = await run(["check", `https://127.0.0.1:1/mcp?token=${SECRET}`], env);
  assert.notEqual(query.status, 0);
  requireTerms(query.output, ["query"]);
  assert.ok(!query.output.includes(SECRET), "URL queryのsecretを出力した");

  const launcher = readFileSync(LAUNCHER, "utf8");
  assert.ok(!launcher.includes("host/funnel落ち"));
  requireTerms(readFileSync(join(ROOT, "README.md"), "utf8"), [
    "check [URL]", "diagnose [URL]", "diagnose --tailscale", "host/上流経路落ち", "31テスト",
  ]);
  requireTerms(readFileSync(join(ROOT, "tools/field-test.sh"), "utf8"), [
    "rinka-host.sh check", "rinka-host.sh diagnose", "diagnose --tailscale", "汎用",
  ]);
  requireTerms(readFileSync(join(ROOT, "native-host/src/tools.ts"), "utf8"), [
    "汎用HTTPS", "diagnose --tailscale",
  ]);
});
