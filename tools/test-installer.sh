#!/usr/bin/env bash
# A2 Generic Linux installer の往復検査。実HOMEと実Firefoxには触らない。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/rinka-a2-installer.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "NG: $*" >&2
  exit 1
}

assert_file() {
  [[ -f "$1" ]] || fail "fileがありません: $1"
}

assert_absent() {
  [[ ! -e "$1" && ! -L "$1" ]] || fail "削除されていません: $1"
}

assert_mode() {
  local actual
  actual="$(stat -c '%a' "$1")"
  [[ "$actual" == "$2" ]] || fail "modeが $2 ではありません: $1 ($actual)"
}

run_or_fail() {
  local log="$1"
  shift
  if ! "$@" >"$log" 2>&1; then
    cat "$log" >&2
    fail "commandが失敗しました: $*"
  fi
}

unset RINKA_TOKEN RINKA_TOKEN_PATH RINKA_LAUNCHER RINKA_MACROS_PATH RINKA_MACRO_ADMIN RINKA_HOST RINKA_PORT
HOME_DIR="$TMP/home"
SOURCE="$TMP/source tree with spaces"
mkdir -p "$HOME_DIR" "$SOURCE/tools" "$SOURCE/extension"
# Go sourceだけを写す。最初のinstallはgoでbuildし、以降は同梱binary経路を使う。
mkdir -p "$SOURCE/native-host"
cp -R "$ROOT/native-host/go.mod" "$ROOT/native-host/cmd" "$ROOT/native-host/internal" "$ROOT/native-host/install" "$SOURCE/native-host/"
rm -rf "$SOURCE/native-host/bin"
cp "$ROOT/extension/manifest.json" "$SOURCE/extension/manifest.json"
cp "$ROOT/tools/install-host.sh" "$SOURCE/tools/install-host.sh"
VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$SOURCE/extension/manifest.json" | sed -E 's/.*"([^"]*)"$/\1/')"
[[ -n "$VERSION" ]] || fail "extension manifestのversionを読めません"
GECKO_ID="$(grep -oE '"id"[[:space:]]*:[[:space:]]*"[^"]*"' "$SOURCE/extension/manifest.json" | sed -E 's/.*"([^"]*)"$/\1/')"
PREFIX="$HOME_DIR/.local/lib/rinka/$VERSION"
COMMAND="$HOME_DIR/.local/bin/rinka-host"
MANIFEST_DIR="$HOME_DIR/.mozilla/native-messaging-hosts"
MANIFEST="$MANIFEST_DIR/rinka.json"
BACKUP="$MANIFEST_DIR/rinka.json.bak"
TOKEN="$HOME_DIR/.config/rinka/token"

# 既存manifestは1世代backupし、同じ内容の再installではbackupを上書きしない。
mkdir -p "$MANIFEST_DIR"
printf '{"old":true}\n' > "$MANIFEST"
chmod 600 "$MANIFEST"
cp "$MANIFEST" "$TMP/old-manifest.json"
run_or_fail "$TMP/install-1.log" env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh"
assert_file "$PREFIX/bin/rinka-host"
[[ -x "$PREFIX/bin/rinka-host" ]] || fail "install済みbinaryに実行bitがありません"
[[ ! -e "$PREFIX/native-host" ]] || fail "旧TS hostのtreeをinstallしました"
# 以降のinstallは配布tarと同じ同梱binary経路で検査する。
mkdir -p "$SOURCE/native-host/bin"
cp "$PREFIX/bin/rinka-host" "$SOURCE/native-host/bin/rinka-host"
[[ -L "$COMMAND" ]] || fail "commandがstable symlinkではありません: $COMMAND"
[[ -x "$COMMAND" ]] || fail "commandが実行できません: $COMMAND"
assert_file "$MANIFEST"
assert_mode "$MANIFEST" 600
assert_file "$BACKUP"
cmp -s "$TMP/old-manifest.json" "$BACKUP" || fail "既存manifestのbackupが一致しません"
assert_file "$TOKEN"
assert_mode "$TOKEN" 600
[[ -s "$TOKEN" ]] || fail "tokenが空です"
grep -qF '"name": "rinka",' "$MANIFEST" || fail "manifestのnameが不一致"
grep -qF '"type": "stdio",' "$MANIFEST" || fail "manifestのtypeが不一致"
grep -qF "\"path\": \"$COMMAND\"," "$MANIFEST" || fail "manifest.pathがstable commandを指していません"
grep -qF "    \"$GECKO_ID\"" "$MANIFEST" || fail "allowed_extensionsがextension manifestと不一致"
[[ "$(grep -c '"' "$MANIFEST")" == "6" ]] || fail "manifestに想定外の欄があります"

MANIFEST_BEFORE="$(sha256sum "$MANIFEST" | cut -d' ' -f1)"
BACKUP_BEFORE="$(sha256sum "$BACKUP" | cut -d' ' -f1)"
run_or_fail "$TMP/install-2.log" env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh"
[[ "$MANIFEST_BEFORE" == "$(sha256sum "$MANIFEST" | cut -d' ' -f1)" ]] || fail "冪等な再installでmanifestが変わりました"
[[ "$BACKUP_BEFORE" == "$(sha256sum "$BACKUP" | cut -d' ' -f1)" ]] || fail "冪等な再installでbackupを上書きしました"
run_or_fail "$TMP/check.log" env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh" --check

# 既存commandがある再installでも、manifest/backupのsymlinkを追従せず拒否する。
MANIFEST_LINK_HOME="$TMP/manifest-link-home"
mkdir -p "$MANIFEST_LINK_HOME/.local/bin" "$MANIFEST_LINK_HOME/.mozilla/native-messaging-hosts"
ln -s "$SOURCE/native-host/bin/rinka-host" "$MANIFEST_LINK_HOME/.local/bin/rinka-host"
printf 'manifest-link-target\n' > "$TMP/manifest-link-target"
cp "$TMP/manifest-link-target" "$TMP/manifest-link-expected"
ln -s "$TMP/manifest-link-target" "$MANIFEST_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json"
if env HOME="$MANIFEST_LINK_HOME" bash "$SOURCE/tools/install-host.sh" >"$TMP/manifest-link.log" 2>&1; then
  fail "symlinkのmanifestを受理しました"
fi
[[ -L "$MANIFEST_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json" ]] || fail "symlinkのmanifestを置き換えました"
cmp -s "$TMP/manifest-link-expected" "$TMP/manifest-link-target" || fail "manifestのsymlink先を変更しました"

BACKUP_LINK_HOME="$TMP/backup-link-home"
mkdir -p "$BACKUP_LINK_HOME"
run_or_fail "$TMP/backup-link-install.log" env HOME="$BACKUP_LINK_HOME" bash "$SOURCE/tools/install-host.sh"
printf 'backup-link-target\n' > "$TMP/backup-link-target"
cp "$TMP/backup-link-target" "$TMP/backup-link-expected"
rm -f "$BACKUP_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json.bak"
ln -s "$TMP/backup-link-target" "$BACKUP_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json.bak"
printf '{"changed":true}\n' > "$BACKUP_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json"
chmod 600 "$BACKUP_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json"
if env HOME="$BACKUP_LINK_HOME" bash "$SOURCE/tools/install-host.sh" >"$TMP/backup-link.log" 2>&1; then
  fail "symlinkのbackupを受理しました"
fi
[[ -L "$BACKUP_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json.bak" ]] || fail "symlinkのbackupを置き換えました"
cmp -s "$TMP/backup-link-expected" "$TMP/backup-link-target" || fail "backupのsymlink先を変更しました"

# checkはinstall treeのsymlink置換を受理しない。
CHECK_LINK_HOME="$TMP/check-link-home"
mkdir -p "$CHECK_LINK_HOME"
run_or_fail "$TMP/check-link-install.log" env HOME="$CHECK_LINK_HOME" bash "$SOURCE/tools/install-host.sh"
CHECK_PREFIX="$CHECK_LINK_HOME/.local/lib/rinka/$VERSION"
mv "$CHECK_PREFIX" "$TMP/check-link-actual"
ln -s "$TMP/check-link-actual" "$CHECK_PREFIX"
if env HOME="$CHECK_LINK_HOME" bash "$SOURCE/tools/install-host.sh" --check >"$TMP/check-link.log" 2>&1; then
  fail "symlinkへ置き換えたinstall treeをcheckが受理しました"
fi

# 拒否するuninstallは、commandを先に外さない。
UNINSTALL_LINK_HOME="$TMP/uninstall-link-home"
mkdir -p "$UNINSTALL_LINK_HOME"
run_or_fail "$TMP/uninstall-link-install.log" env HOME="$UNINSTALL_LINK_HOME" bash "$SOURCE/tools/install-host.sh"
UNINSTALL_PREFIX="$UNINSTALL_LINK_HOME/.local/lib/rinka/$VERSION"
UNINSTALL_COMMAND="$UNINSTALL_LINK_HOME/.local/bin/rinka-host"
UNINSTALL_MANIFEST="$UNINSTALL_LINK_HOME/.mozilla/native-messaging-hosts/rinka.json"
mv "$UNINSTALL_MANIFEST" "$TMP/uninstall-link-target"
ln -s "$TMP/uninstall-link-target" "$UNINSTALL_MANIFEST"
if env HOME="$UNINSTALL_LINK_HOME" bash "$SOURCE/tools/install-host.sh" --uninstall >"$TMP/uninstall-link.log" 2>&1; then
  fail "symlinkのmanifestをuninstallが受理しました"
fi
[[ -L "$UNINSTALL_COMMAND" ]] || fail "拒否したuninstallがcommandを先に削除しました"
[[ -d "$UNINSTALL_PREFIX" ]] || fail "拒否したuninstallがinstall treeを先に削除しました"
[[ -L "$UNINSTALL_MANIFEST" ]] || fail "拒否したuninstallがmanifestを置き換えました"

# PIDから予測できる一時manifestがあっても、そのsymlink先へ書かない。
TEMP_NAME_HOME="$TMP/temp-name-home"
mkdir -p "$TEMP_NAME_HOME/.local/lib/rinka" "$TEMP_NAME_HOME/.mozilla/native-messaging-hosts"
printf 'temp-name-target\n' > "$TMP/temp-name-target"
cp "$TMP/temp-name-target" "$TMP/temp-name-expected"
run_or_fail "$TMP/temp-name.log" env HOME="$TEMP_NAME_HOME" bash -c '
  ln -s "$1" "$2/.mozilla/native-messaging-hosts/.rinka.json.$$"
  exec bash "$3"
' _ "$TMP/temp-name-target" "$TEMP_NAME_HOME" "$SOURCE/tools/install-host.sh"
cmp -s "$TMP/temp-name-expected" "$TMP/temp-name-target" || fail "予測した一時manifestのsymlink先を変更しました"

# RINKA_LAUNCHERはNix wrapper等へのstable commandの向き先を上書きする。
OVERRIDE_HOME="$TMP/override-home"
OVERRIDE_LAUNCHER="$TMP/override launcher"
mkdir -p "$OVERRIDE_HOME/.config/rinka"
printf 'override-token\n' > "$OVERRIDE_HOME/.config/rinka/token"
chmod 600 "$OVERRIDE_HOME/.config/rinka/token"
printf '#!/usr/bin/env bash\nexit 0\n' > "$OVERRIDE_LAUNCHER"
chmod +x "$OVERRIDE_LAUNCHER"
run_or_fail "$TMP/override-install.log" env HOME="$OVERRIDE_HOME" RINKA_LAUNCHER="$OVERRIDE_LAUNCHER" bash "$SOURCE/tools/install-host.sh"
OVERRIDE_COMMAND="$OVERRIDE_HOME/.local/bin/rinka-host"
[[ "$(readlink "$OVERRIDE_COMMAND")" == "$OVERRIDE_LAUNCHER" ]] || fail "RINKA_LAUNCHERがcommandへ反映されていません"
run_or_fail "$TMP/override-check.log" env HOME="$OVERRIDE_HOME" bash "$SOURCE/tools/install-host.sh" --check
run_or_fail "$TMP/override-uninstall.log" env HOME="$OVERRIDE_HOME" bash "$SOURCE/tools/install-host.sh" --uninstall
assert_absent "$OVERRIDE_COMMAND"
assert_file "$OVERRIDE_HOME/.config/rinka/token"

# uninstallはhostだけを外し、token・macro・audit・backupを消さない。
printf '{"version":1,"macros":[]}\n' > "$HOME_DIR/.config/rinka/macros.json"
chmod 600 "$HOME_DIR/.config/rinka/macros.json"
: > "$HOME_DIR/.config/rinka/audit.jsonl"
chmod 600 "$HOME_DIR/.config/rinka/audit.jsonl"
run_or_fail "$TMP/uninstall.log" env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh" --uninstall
assert_absent "$COMMAND"
assert_absent "$MANIFEST"
assert_absent "$PREFIX"
assert_file "$TOKEN"
assert_file "$HOME_DIR/.config/rinka/macros.json"
assert_file "$HOME_DIR/.config/rinka/audit.jsonl"
assert_file "$BACKUP"
if env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh" --check >"$TMP/check-after-uninstall.log" 2>&1; then
  fail "uninstall後の--checkが成功しました"
fi

# 再install後、source treeを削除してもrepo外のPATHだけでinstalled commandが動く。
run_or_fail "$TMP/reinstall.log" env HOME="$HOME_DIR" bash "$SOURCE/tools/install-host.sh"
rm -rf "$SOURCE"
# Node・go・repoを含まないPATHだけでinstall済みcommandが動く。
CLEAN_PATH="$TMP/empty-path"
mkdir -p "$CLEAN_PATH"
run_or_fail "$TMP/installed-macro-list.log" env -i HOME="$HOME_DIR" PATH="$CLEAN_PATH" "$COMMAND" macro list
grep -q '\[\]' "$TMP/installed-macro-list.log" || fail "install済みcommandのmacro list応答が異常です"

# 未知optionとinstall前checkはfail-closed。
FRESH_HOME="$TMP/fresh-home"
mkdir -p "$FRESH_HOME"
if env HOME="$FRESH_HOME" bash "$ROOT/tools/install-host.sh" --check >"$TMP/fresh-check.log" 2>&1; then
  fail "install前の--checkが成功しました"
fi
if env HOME="$FRESH_HOME" bash "$ROOT/tools/install-host.sh" --unknown >"$TMP/unknown.log" 2>&1; then
  fail "未知optionを受理しました"
fi

echo "OK: A2 installer install/reinstall/check/uninstall/RINKA_LAUNCHER/PATH独立（Node不要）を確認"
