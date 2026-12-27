#!/usr/bin/env bash
# rinka Generic Linux installer（A2）。sudoとTailscale設定の変更はしない。
#
#   bash tools/install-host.sh           install / 冪等な再install
#   bash tools/install-host.sh --check   install状態の検査だけを行う
#   bash tools/install-host.sh --uninstall hostを外す（token/macro/audit/backupは保持）
#
# 既定の配置:
#   ~/.local/lib/rinka/<version>/bin/rinka-host（Go製の単一binary。Node不要）
#   ~/.local/bin/rinka-host -> install済みbinary
#   ~/.mozilla/native-messaging-hosts/rinka.json -> stable command
#   ~/.config/rinka/token（0600）
#
# binaryは native-host/bin/rinka-host（配布tarの同梱品）があればそれを使い、
# 無ければ go で native-host/cmd/rinka-host を CGO_ENABLED=0 でbuildする。
# RINKA_LAUNCHER=/absolute/path を指定すると、stable commandの向き先を
# Nix package等のbinaryへ上書きできる。override先はtokenとhost起動に対応すること。
# --checkと--uninstallはこのinstallerが処理する。manifestのpathはstable commandのまま。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
HOST_SRC="$ROOT/native-host"
PREBUILT="$HOST_SRC/bin/rinka-host"
MANIFEST_SRC="$HOST_SRC/install/rinka.json"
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

[[ -f "$MANIFEST_SRC" ]] || fail "manifest templateが見当たらない: $MANIFEST_SRC"
[[ -f "$EXT_MANIFEST" ]] || fail "extension/manifest.jsonが見当たらない: $EXT_MANIFEST"

# JSONの文字列欄を1つだけ読む。escapeを含む値は扱わず拒否する。
json_field() {
  local key="$1" file="$2" found
  found="$(grep -oE "\"$key\"[[:space:]]*:[[:space:]]*\"[^\"\\]*\"" "$file" || true)"
  [[ -n "$found" && "$found" != *$'\n'* ]] || fail "$file の $key を1つに特定できません"
  found="${found#*:}"
  found="${found#"${found%%[![:space:]]*}"}"
  printf '%s' "${found:1:${#found}-2}"
}

# versionはpath部品なので、manifestから読んだ後も安全な1成分へ限定する。
VERSION="$(json_field version "$EXT_MANIFEST")"
GECKO_ID="$(json_field id "$EXT_MANIFEST")"
DESCRIPTION="$(json_field description "$MANIFEST_SRC")"
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ && "$VERSION" != "." && "$VERSION" != ".." ]] \
  || fail "manifest.versionが安全なversionではありません"
[[ -n "$GECKO_ID" ]] || fail "manifestにgecko.idがありません"
PREFIX="$LIB_DIR/$VERSION"
INSTALLED_BIN="$PREFIX/bin/rinka-host"

# Firefoxが読むmanifest。JSON.stringify(…, null, 2)と同じ整形で書く。
render_manifest() {
  [[ "$COMMAND" != *[\"\\]* && "$COMMAND" != *[[:cntrl:]]* ]] || fail "commandのpathにJSONで扱えない文字があります: $COMMAND"
  printf '{\n  "name": "rinka",\n  "description": "%s",\n  "path": "%s",\n  "type": "stdio",\n  "allowed_extensions": [\n    "%s"\n  ]\n}\n' \
    "$DESCRIPTION" "$COMMAND" "$GECKO_ID"
}

check_manifest() {
  cmp -s "$DEST" <(render_manifest) || fail "native messaging manifestの内容が不一致です: $DEST"
}

if [[ "$MODE" == "--check" ]]; then
  [[ -L "$COMMAND" ]] || fail "stable commandがありません: $COMMAND"
  [[ -x "$COMMAND" ]] || fail "stable commandの向き先が実行できません: $COMMAND"
  [[ ! -L "$PREFIX" ]] || fail "install directoryのsymlinkは拒否します: $PREFIX"
  [[ ! -L "$PREFIX/bin" ]] || fail "install directoryのsymlinkは拒否します: $PREFIX/bin"
  [[ -f "$INSTALLED_BIN" && ! -L "$INSTALLED_BIN" && -x "$INSTALLED_BIN" ]] || fail "install済みbinaryがありません: $INSTALLED_BIN"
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
[[ -L "$LIB_DIR" || -L "$BIN_DIR" || -L "$DEST_DIR" ]] && fail "配置directoryのsymlinkは拒否します"
[[ -L "$PREFIX" ]] && fail "install directoryのsymlinkは拒否します: $PREFIX"
[[ -L "$DEST" ]] && fail "symlinkのmanifestは上書きしません: $DEST"
[[ -L "$BACKUP" ]] && fail "symlinkのbackupは上書きしません: $BACKUP"
[[ -L "$COMMAND" && ! -e "$COMMAND" ]] && fail "壊れたcommand symlinkは上書きしません: $COMMAND"
[[ -e "$COMMAND" && ! -L "$COMMAND" ]] && fail "symlinkではないcommandを上書きしません: $COMMAND"
[[ -L "$TOKEN_PATH" ]] && fail "tokenのsymlinkは拒否します: $TOKEN_PATH"

TARGET="$INSTALLED_BIN"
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
mkdir -p "$TMP_PREFIX/bin"
if [[ -f "$PREBUILT" && ! -L "$PREBUILT" ]]; then
  cp -- "$PREBUILT" "$TMP_PREFIX/bin/rinka-host"
else
  command -v go >/dev/null 2>&1 || fail "native-host/bin/rinka-hostが無く、buildに使うgoもPATHにありません"
  (cd "$HOST_SRC" && CGO_ENABLED=0 go build -trimpath -buildvcs=false -o "$TMP_PREFIX/bin/rinka-host" ./cmd/rinka-host) \
    || fail "rinka-hostのbuildに失敗しました"
fi
chmod 755 "$TMP_PREFIX/bin/rinka-host"
if [[ -d "$PREFIX" ]]; then rm -rf -- "$PREFIX"; fi
mv -- "$TMP_PREFIX" "$PREFIX"
[[ -x "$INSTALLED_BIN" ]] || fail "install済みbinaryが実行できません"

if [[ -L "$COMMAND" ]]; then
  [[ "$(readlink "$COMMAND")" == "$TARGET" ]] || ln -sfn -- "$TARGET" "$COMMAND"
else
  ln -s -- "$TARGET" "$COMMAND"
fi

render_manifest > "$TMP_MANIFEST"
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
