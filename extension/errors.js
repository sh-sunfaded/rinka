/**
 * rinka errors.js（addon側の構造化error。browser APIを使わない純関数集）。
 * manifest の background.scripts で guards.js の次、background.js の前に読み込む。
 * code・利用者向けmessage・短いrawCauseを分け、権限案内はHOST_PERMISSION_DENIEDだけに出す。
 */

var RINKA_ERROR_CODES = [
  "TAB_NOT_LOADED",
  "VIEWER_UNSUPPORTED",
  "HOST_PERMISSION_DENIED",
  "INJECTION_FAILED",
  "FETCH_FAILED",
  "NATIVE_HOST_UNAVAILABLE",
];

var RINKA_ERROR_MESSAGES = {
  TAB_NOT_LOADED: "タブの読み込みが完了していません。読み込み完了後に再実行してください",
  VIEWER_UNSUPPORTED: "このタブはFirefoxの内蔵viewer（JSON/PDFなど）のため、このページ内操作には対応していません",
  HOST_PERMISSION_DENIED: "このサイトへのアクセス権限が未許可です。about:addons → rinka → 「権限」で「すべてのウェブサイトのデータへのアクセス」を許可してください",
  INJECTION_FAILED: "ページ内への注入に失敗しました。タブの状態を確認して再実行してください",
  FETCH_FAILED: "fetchによる取得に失敗しました。ネットワーク・DNS・オフライン・対象URLの到達性を確認してください",
  NATIVE_HOST_UNAVAILABLE: "native hostに接続できません。native hostの登録、Go製host binary、rinkaがONであることを確認してください",
};

function rinkaErrorCode(value) {
  return typeof value === "string" && RINKA_ERROR_CODES.includes(value);
}

function rinkaRawText(cause) {
  if (cause === undefined || cause === null) return "";
  if (typeof cause.message === "string") return cause.message;
  return String(cause);
}

function rinkaClipRawCause(value) {
  if (value === undefined || value === null) return "";
  return Array.from(String(value)).slice(0, 500).join("");
}

function rinkaMakeError(code, rawCause, message) {
  if (!rinkaErrorCode(code)) throw new Error("未知のrinka error code: " + String(code));
  const e = new Error(typeof message === "string" ? message : RINKA_ERROR_MESSAGES[code]);
  e.code = code;
  e.rawCause = rinkaClipRawCause(rawCause);
  return e;
}

function rinkaClassifyError(cause, context) {
  if (cause && rinkaErrorCode(cause.code)) {
    return rinkaMakeError(cause.code, typeof cause.rawCause === "string" ? cause.rawCause : rinkaRawText(cause), cause.message);
  }
  const c = context && typeof context === "object" ? context : {};
  const scriptingRaw = rinkaRawText(cause);
  const fetchRaw = c.fetchCause === undefined || c.fetchCause === null ? "" : rinkaRawText(c.fetchCause);
  const raw = fetchRaw === "" ? scriptingRaw : scriptingRaw + " / fetch: " + fetchRaw;
  const url = typeof c.url === "string" ? c.url.toLowerCase() : "";
  const status = typeof c.status === "string" ? c.status.toLowerCase() : "";
  const haystack = raw.toLowerCase();

  // 優先順位は loading→viewer→permission→fetch。viewerでも権限不足でも、まず操作不能な原因を隠さない。
  if (
    status === "loading" ||
    /still loading|not loaded|session restore|not rendered|non-rendered|invisible tab|no document|document (?:is )?not found|frame (?:was )?not found/.test(haystack)
  ) {
    return rinkaMakeError("TAB_NOT_LOADED", raw);
  }
  const permissionLikely = /host permission|missing host permission|permission[^\n]*denied|access[^\n]*denied|not permitted|unauthorized|forbidden|権限が未許可|権限不足|権限がありません|アクセス権限/.test(haystack);
  const viewerLikely =
    url.startsWith("about:pdfjs") ||
    /json viewer|pdf viewer|pdf\.js|built-in viewer|application\/json|application\/pdf/.test(haystack);
  // 実測ではJSON viewerも「Missing host permission for the tab」を返す。権限が実際に付与済みならviewer側へ倒す。
  // URL末尾だけでは通常のJSON/PDF配信と誤認するので、viewer判定の単独根拠にしない。
  if (viewerLikely || (permissionLikely && c.hostPermissionGranted === true && /^https?:\/\//.test(url))) {
    return rinkaMakeError("VIEWER_UNSUPPORTED", raw);
  }
  if (permissionLikely) {
    return rinkaMakeError("HOST_PERMISSION_DENIED", raw);
  }
  if (fetchRaw !== "" || /failed to fetch|fetch failed|networkerror|network error|dns|offline|econn|enotfound/.test(haystack)) {
    return rinkaMakeError("FETCH_FAILED", raw);
  }
  return rinkaMakeError("INJECTION_FAILED", raw);
}

function rinkaSerializeError(e) {
  const out = { error: rinkaRawText(e) };
  if (e && rinkaErrorCode(e.code) && typeof e.rawCause === "string") {
    out.errorCode = e.code;
    out.rawCause = rinkaClipRawCause(e.rawCause);
  }
  return out;
}

globalThis.rinkaErrors = {
  CODES: RINKA_ERROR_CODES,
  MESSAGES: RINKA_ERROR_MESSAGES,
  isErrorCode: rinkaErrorCode,
  makeError: rinkaMakeError,
  classify: rinkaClassifyError,
  serialize: rinkaSerializeError,
};
