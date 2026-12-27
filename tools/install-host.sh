#!/usr/bin/env bash
# rinka Generic Linux installer（A2）。sudoとTailscale設定の変更はしない。
#
#   bash tools/install-host.sh           install / 冪等な再install
#   bash tools/install-host.sh --check   install状態の検査だけを行う
#   bash tools/install-host.sh --uninstall hostを外す（token/macro/audit/backupは保持）
#
# 既定の配置:
#   ~/.local/lib/rinka/<version>/native-host/
#   ~/.local/bin/rinka-host -> install済みlauncher
#   ~/.mozilla/native-messaging-hosts/rinka.json -> stable command
#   ~/.config/rinka/token（0600）
#
# RINKA_LAUNCHER=/absolute/path を指定すると、stable commandの向き先を
# Nix wrapper等のlauncherへ上書きできる。override先はtokenとhost起動に対応すること。
# --checkと--uninstallはこのinstallerが処理する。manifestのpathはstable commandのまま。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
LAUNCHER="$ROOT/native-host/install/rinka-host.sh"
MANIFEST_SRC="$ROOT/native-host/install/rinka.json"
EXT_MANIFEST="$ROOT/extension/manifest.json"
LIB_DIR="$HOME/.local/lib/rinka"
BIN_DIR="$HOME/.local/bin"
COMMAND="$BIN_DIR/rinka-host"
DEST_DIR="$HOME/.mozilla/native-messaging-hosts"
DEST="$DEST_DIR/rinka.json"
BACKUP="$DEST_DIR/rinka.json.bak"
TOKEN_PATH="${RINKA_TOKEN_PATH:-$HOME/.config/rinka/token}"

fail() {
  echo "NG: $*" >&2
  exit 1
}

usage() {
  echo "usage: bash tools/install-host.sh [--check|--uninstall]" >&2
  exit 2
}

[[ "$HOME" == /* ]] || fail "HOMEは絶対pathであること: $HOME"
[[ $# -le 1 ]] || usage
MODE="${1:-install}"
[[ "$MODE" == "install" || "$MODE" == "--check" || "$MODE" == "--uninstall" ]] || usage

[[ -f "$LAUNCHER" && ! -L "$LAUNCHER" ]] || fail "launcherが通常fileとして見当たらない: $LAUNCHER"
[[ -f "$MANIFEST_SRC" ]] || fail "manifest templateが見当たらない: $MANIFEST_SRC"
[[ -f "$EXT_MANIFEST" ]] || fail "extension/manifest.jsonが見当たらない: $EXT_MANIFEST"
command -v node >/dev/null 2>&1 || fail "node 22がPATHに必要（manifestと配布tool用）"

# versionはpath部品なので、manifestから読んだ後も安全な1成分へ限定する。
mapfile -t META < <(node - "$EXT_MANIFEST" <<'NODE'
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const version = m.version;
const id = m.browser_specific_settings?.gecko?.id;
if (typeof version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) || version === "." || version === "..") {
  throw new Error("manifest.versionが安全なversionではありません");
}
if (typeof id !== "string" || id.length === 0 || /[\r\n]/.test(id)) throw new Error("manifestにgecko.idがありません");
console.log(version);
console.log(id);
NODE
)
[[ "${#META[@]}" -eq 2 ]] || fail "manifestのversion/gecko.idを読めません"
VERSION="${META[0]}"
GECKO_ID="${META[1]}"
PREFIX="$LIB_DIR/$VERSION"
INSTALLED_LAUNCHER="$PREFIX/native-host/install/rinka-host.sh"

check_manifest() {
  node - "$DEST" "$COMMAND" "$GECKO_ID" <<'NODE'
const fs = require("fs");
const [path, command, id] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(path, "utf8"));
if (j.name !== "rinka" || j.type !== "stdio") throw new Error("name/typeが不一致");
if (j.path !== command) throw new Error("pathがstable commandを指していません");
if (JSON.stringify(j.allowed_extensions) !== JSON.stringify([id])) throw new Error("allowed_extensionsが不一致");
NODE
}

if [[ "$MODE" == "--check" ]]; then
  [[ -L "$COMMAND" ]] || fail "stable commandがありません: $COMMAND"
  [[ -x "$COMMAND" ]] || fail "stable commandの向き先が実行できません: $COMMAND"
  [[ ! -L "$PREFIX" ]] || fail "install directoryのsymlinkは拒否します: $PREFIX"
  [[ -f "$INSTALLED_LAUNCHER" && ! -L "$INSTALLED_LAUNCHER" ]] || fail "install済みlauncherがありません: $INSTALLED_LAUNCHER"
  [[ -f "$PREFIX/native-host/bin/rinka-host" && -x "$PREFIX/native-host/bin/rinka-host" && ! -L "$PREFIX/native-host/bin/rinka-host" ]] || fail "install済みGo native hostがありません: $PREFIX"
  [[ -f "$DEST" && ! -L "$DEST" ]] || fail "native messaging manifestがありません: $DEST"
  [[ "$(stat -c '%a' "$DEST")" == "600" ]] || fail "manifestは0600であること: $DEST"
  check_manifest
  [[ -f "$TOKEN_PATH" && ! -L "$TOKEN_PATH" ]] || fail "tokenがありません: $TOKEN_PATH"
  [[ "$(stat -c '%a' "$TOKEN_PATH")" == "600" ]] || fail "tokenは0600であること: $TOKEN_PATH"
  echo "OK: rinka $VERSION のinstall状態を確認（$COMMAND）"
  exit 0
fi

if [[ "$MODE" == "--uninstall" ]]; then
  # 拒否する場合は1点も削除しない。検査と削除を分ける。
  if [[ -e "$COMMAND" && ! -L "$COMMAND" ]]; then fail "symlinkではないcommandを削除しません: $COMMAND"; fi
  if [[ -L "$DEST" ]]; then fail "symlinkのmanifestを削除しません: $DEST"; fi
  if [[ -L "$PREFIX" ]]; then fail "symlinkのinstall directoryを削除しません: $PREFIX"; fi
  if [[ -L "$COMMAND" ]]; then rm -- "$COMMAND"; fi
  if [[ -f "$DEST" ]]; then rm -- "$DEST"; fi
  if [[ -d "$PREFIX" ]]; then
    [[ "$PREFIX" == "$LIB_DIR/"* ]] || fail "削除pathが範囲外です: $PREFIX"
    rm -rf -- "$PREFIX"
  fi
  echo "OK: rinka $VERSION のhostを外しました。token/macro/auditとrinka.json.bakは保持しています"
  exit 0
fi

# ---- install ----
HOST_BIN="$ROOT/native-host/bin/rinka-host"
if [[ ! -x "$HOST_BIN" ]]; then
  command -v go >/dev/null 2>&1 || fail "Go 1.23以降がPATHに必要（binary未build時）"
  bash "$ROOT/tools/build-host.sh" || fail "Go native hostをbuildできません"
fi
[[ -f "$HOST_BIN" && -x "$HOST_BIN" && ! -L "$HOST_BIN" ]] || fail "Go native host binaryがありません: $HOST_BIN"
[[ -L "$LIB_DIR" || -L "$BIN_DIR" || -L "$DEST_DIR" ]] && fail "配置directoryのsymlinkは拒否します"
[[ -L "$PREFIX" ]] && fail "install directoryのsymlinkは拒否します: $PREFIX"
[[ -L "$DEST" ]] && fail "symlinkのmanifestは上書きしません: $DEST"
[[ -L "$BACKUP" ]] && fail "symlinkのbackupは上書きしません: $BACKUP"
[[ -L "$COMMAND" && ! -e "$COMMAND" ]] && fail "壊れたcommand symlinkは上書きしません: $COMMAND"
[[ -e "$COMMAND" && ! -L "$COMMAND" ]] && fail "symlinkではないcommandを上書きしません: $COMMAND"
[[ -L "$TOKEN_PATH" ]] && fail "tokenのsymlinkは拒否します: $TOKEN_PATH"

TARGET="$INSTALLED_LAUNCHER"
if [[ -n "${RINKA_LAUNCHER:-}" ]]; then
  [[ "$RINKA_LAUNCHER" == /* ]] || fail "RINKA_LAUNCHERは絶対pathであること"
  [[ -f "$RINKA_LAUNCHER" && -x "$RINKA_LAUNCHER" ]] || fail "RINKA_LAUNCHERが実行できません: $RINKA_LAUNCHER"
  TARGET="$RINKA_LAUNCHER"
fi

mkdir -p "$LIB_DIR" "$BIN_DIR" "$DEST_DIR" "$(dirname "$TOKEN_PATH")"
TMP_PREFIX="$(mktemp -d "$LIB_DIR/.${VERSION}.tmp.XXXXXX")"
TMP_MANIFEST=""
cleanup() {
  [[ -z "$TMP_PREFIX" ]] || rm -rf -- "$TMP_PREFIX"
  [[ -z "$TMP_MANIFEST" ]] || rm -f -- "$TMP_MANIFEST"
}
trap cleanup EXIT
TMP_MANIFEST="$(mktemp "$DEST_DIR/.rinka.json.XXXXXX")"
cp -R "$ROOT/native-host" "$TMP_PREFIX/native-host"
chmod +x "$TMP_PREFIX/native-host/install/rinka-host.sh"
if [[ -d "$PREFIX" ]]; then rm -rf -- "$PREFIX"; fi
mv -- "$TMP_PREFIX" "$PREFIX"
[[ -x "$INSTALLED_LAUNCHER" ]] || fail "install済みlauncherが実行できません"

if [[ -L "$COMMAND" ]]; then
  [[ "$(readlink "$COMMAND")" == "$TARGET" ]] || ln -sfn -- "$TARGET" "$COMMAND"
else
  ln -s -- "$TARGET" "$COMMAND"
fi

node - "$MANIFEST_SRC" "$COMMAND" "$GECKO_ID" "$TMP_MANIFEST" <<'NODE'
const fs = require("fs");
const [templatePath, command, id, outPath] = process.argv.slice(2);
const out = JSON.parse(fs.readFileSync(templatePath, "utf8"));
out.path = command;
out.allowed_extensions = [id];
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
NODE
chmod 600 "$TMP_MANIFEST"
if [[ -f "$DEST" ]] && ! cmp -s "$TMP_MANIFEST" "$DEST"; then
  cp -- "$DEST" "$BACKUP"
  chmod 600 "$BACKUP"
  echo "既存のrinka.jsonをrinka.json.bakへ退避しました"
fi
if [[ -f "$DEST" ]] && cmp -s "$TMP_MANIFEST" "$DEST"; then
  rm -f -- "$TMP_MANIFEST"
else
  mv -- "$TMP_MANIFEST" "$DEST"
fi
chmod 600 "$DEST"
check_manifest

if [[ ! -f "$TOKEN_PATH" ]]; then
  "$COMMAND" token
fi
[[ -f "$TOKEN_PATH" ]] || fail "tokenを生成できませんでした: $TOKEN_PATH"
chmod 600 "$TOKEN_PATH"

echo "OK: rinka $VERSION を $PREFIX へinstallしました"
echo "  command: $COMMAND -> $(readlink "$COMMAND")"
echo "  manifest: $DEST"
echo "  token: $TOKEN_PATH（0600）"
trap - EXIT
cleanup
