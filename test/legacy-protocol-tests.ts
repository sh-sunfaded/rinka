/**
 * rinka test/legacy-protocol-tests.ts: 既存110件の分割登録module。
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createAudit } from "../native-host/src/audit.ts";
import { isRpcOk, SUPPORTED_PROTOCOL, handleRpcMessage } from "../native-host/src/mcp.ts";
import { startServer, tokenMatches } from "../native-host/src/http.ts";
import type { RunningServer } from "../native-host/src/http.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { tmp, TOKEN, expectString, expectNumber, expectRecord, expectArray, testConfig, createFakeBackend, fixedClock } from "./helpers/legacy-context.ts";

export const registerLegacyProtocolTests = (): void => {
  // ============ 6. mcp ============

  const mcpDeps: ToolDeps = { config: testConfig(), audit: createAudit(join(tmp, "mcp-audit.jsonl"), fixedClock), backend: createFakeBackend(), now: () => 0 };

  test("mcp: initialize protocolVersion一致", async () => {
    const r = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: SUPPORTED_PROTOCOL, capabilities: {}, clientInfo: {} } }, mcpDeps);
    assert.ok(isRpcOk(r), "応答がある");
    assert.ok(r !== null);
    assert.equal(expectString(r.result.protocolVersion, "protocolVersion"), SUPPORTED_PROTOCOL);
    const info = expectRecord(r.result.serverInfo, "serverInfo");
    assert.equal(expectString(info.name, "serverInfo.name"), "rinka");
  });

  test("mcp: ping / tools/list", async () => {
    const p = await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, mcpDeps);
    assert.ok(isRpcOk(p));
    assert.ok(p !== null);
    assert.deepEqual(p.result, {});
    const l = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, mcpDeps);
    assert.ok(isRpcOk(l));
    assert.ok(l !== null);
    assert.equal(expectArray(l.result.tools, "tools").length, 27);
  });

  test("mcp: 通知はnull（HTTP層が202）", async () => {
    const r = await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, mcpDeps);
    assert.equal(r, null);
  });

  test("mcp: 未知メソッド -32601 / 未知ツール -32602 / 無効JSONRPC -32600", async () => {
    const m = await handleRpcMessage({ jsonrpc: "2.0", id: 4, method: "no/such" }, mcpDeps);
    assert.ok(m !== null && "error" in m);
    assert.equal(m.error.code, -32601);
    const t = await handleRpcMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "steal_passwords", arguments: {} } }, mcpDeps);
    assert.ok(t !== null && "error" in t);
    assert.equal(t.error.code, -32602);
    const i = await handleRpcMessage({ id: 6, method: "ping" }, mcpDeps);
    assert.ok(i !== null && "error" in i);
    assert.equal(i.error.code, -32600);
  });

  test("mcp: tools/call実行エラーはisError:true（プロトコルエラーにしない）", async () => {
    const boom = createFakeBackend();
    boom.readTab = async (): Promise<never> => {
      throw new Error("ブーム");
    };
    const deps = { config: testConfig(), audit: createAudit(join(tmp, "boom-audit.jsonl"), fixedClock), backend: boom, now: () => 0 };
    const r = await handleRpcMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_tab", arguments: { tabId: 7 } } }, deps);
    assert.ok(isRpcOk(r));
    assert.ok(r !== null);
    assert.equal(r.result.isError, true);
    const content = expectArray(r.result.content, "content");
    assert.ok(expectString(expectRecord(content[0], "content[0]").text, "content[0].text").includes("ブーム"), "エラー文が乗る");
  });

  test("mcp: resources/prompts は未サポート（-32601・空stubは返さない）", async () => {
    const r1 = await handleRpcMessage({ jsonrpc: "2.0", id: 8, method: "resources/list" }, mcpDeps);
    assert.ok(r1 !== null && "error" in r1);
    assert.equal(r1.error.code, -32601);
    const r2 = await handleRpcMessage({ jsonrpc: "2.0", id: 9, method: "prompts/list" }, mcpDeps);
    assert.ok(r2 !== null && "error" in r2);
    assert.equal(r2.error.code, -32601);
  });

  // ============ 7. http 素（セッションレス） ============

  const auditPathHttp = join(tmp, "http-audit.jsonl");
  let srv: RunningServer | undefined;
  let base = "";
  const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const PING = '{"jsonrpc":"2.0","id":1,"method":"ping"}';

  before(async () => {
    srv = await startServer({ config: testConfig({ auditPath: auditPathHttp }), audit: createAudit(auditPathHttp, fixedClock), backend: createFakeBackend(), now: () => 0 });
    base = `http://127.0.0.1:${srv.port}/mcp`;
  });

  after(async () => {
    if (srv !== undefined) await srv.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("http: tokenMatches 一致・不一致・欠落", () => {
    assert.equal(tokenMatches(TOKEN, TOKEN), true);
    assert.equal(tokenMatches("y".repeat(40), TOKEN), false);
    assert.equal(tokenMatches("xy", TOKEN), false);
    assert.equal(tokenMatches(undefined, TOKEN), false);
  });

  test("http: Bearer無し401 / GETは404", async () => {
    assert.equal((await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await fetch(base, { method: "GET", headers: H })).status, 404);
  });

  test("http: Origin付きは403 / localhost Originは通す", async () => {
    assert.ok(srv !== undefined, "beforeで起動済み");
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://evil.example" }, body: PING })).status, 403);
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: `http://localhost:${srv.port}` }, body: PING })).status, 200);
  });

  test("http: Mistral系Origin（Vibe Work のConnectダイアログ）は通す / 類似偽Originは403", async () => {
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai" }, body: PING })).status, 200);
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://vibe.mistral.ai" }, body: PING })).status, 200);
    // 偽装兄弟: サブドメイン・http・port付き・パス綴りは全て403
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai.evil.example" }, body: PING })).status, 403);
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "http://chat.mistral.ai" }, body: PING })).status, 403); // NOSONAR(S5332): intentional negative test; the request stays on the loopback mock.
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai:8443" }, body: PING })).status, 403);
    assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://evil.example/chat.mistral.ai" }, body: PING })).status, 403);
  });

  test("http: 壊JSONは400 -32700", async () => {
    const r = await fetch(base, { method: "POST", headers: H, body: "{oops" });
    assert.equal(r.status, 400);
    const j = expectRecord(await r.json(), "error json");
    assert.equal(expectNumber(expectRecord(j.error, "error").code, "error.code"), -32700);
  });

  test("http: initialize→tools/call往復→通知202（セッションレス）", async () => {
    const i = await fetch(base, { method: "POST", headers: H, body: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"${SUPPORTED_PROTOCOL}"}}` });
    assert.equal(i.status, 200);
    assert.equal(i.headers.get("mcp-session-id"), null, "セッションは発行しない");

    const c = await fetch(base, { method: "POST", headers: H, body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}' });
    assert.equal(c.status, 200);
    const j = expectRecord(await c.json(), "list_tabs json");
    const sc = expectRecord(j.result, "result").structuredContent;
    const tabs = expectArray(expectRecord(sc, "structuredContent").tabs, "tabs");
    assert.equal(tabs.length, 1);
    assert.equal(expectNumber(expectRecord(tabs[0], "tabs[0]").tabId, "tabId"), 7);

    const n = await fetch(base, { method: "POST", headers: H, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    assert.equal(n.status, 202);
  });


};
