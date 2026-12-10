#!/usr/bin/env bash
# hermes-chrome-control uninstaller for Linux and macOS.
#
#   curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/uninstall.sh | bash
#   ~/.local/share/hermes-chrome-control/current/uninstall.sh
#
# Removes what install.sh set up: the native host manifests (every supported
# browser), the install directory, the hermes-chrome-control command, and the
# Hermes MCP entry (`hermes mcp remove chrome-control`). The extension itself
# is removed in Chrome: chrome://extensions -> Hermes Chrome Control -> Remove.
#
# Options:
#   --no-hermes  leave the Hermes MCP entry alone
#   -y, --yes    don't ask first
#   -h, --help   show this help
set -euo pipefail

HOST_NAME="com.sudipnext.hermes_chrome_control"
HERMES_SERVER_NAME="chrome-control"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

os_name() { printf '%s' "${HCC_TEST_OS:-$(uname -s)}"; }

# User data directories of the supported browsers. Keep in sync with install.sh.
browser_dirs() {
  local base
  case "$(os_name)" in
    Darwin)
      base="$HOME/Library/Application Support"
      printf '%s\n' "$base/Google/Chrome" "$base/Chromium" "$base/BraveSoftware/Brave-Browser" "$base/Microsoft Edge"
      ;;
    *)
      base="${XDG_CONFIG_HOME:-$HOME/.config}"
      printf '%s\n' "$base/google-chrome" "$base/chromium" "$base/BraveSoftware/Brave-Browser" "$base/microsoft-edge"
      ;;
  esac
}

no_hermes=0
assume_yes=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-hermes) no_hermes=1; shift ;;
    -y | --yes) assume_yes=1; shift ;;
    -h | --help) sed -n '2,15p' "${BASH_SOURCE[0]:-}" 2>/dev/null | sed 's/^# \{0,1\}//' || true; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ -n "${HOME:-}" ]] || die "HOME is not set"
root="${XDG_DATA_HOME:-$HOME/.local/share}/hermes-chrome-control"

if [[ $assume_yes -eq 0 ]] && (exec </dev/tty) 2>/dev/null; then
  printf 'Uninstall hermes-chrome-control from %s? [Y/n] ' "$root" >/dev/tty
  read -r answer </dev/tty || answer=""
  case "$answer" in [nN]*) die "cancelled" ;; esac
fi

# Manifests: the ones install.sh recorded plus every default location
# (Firefox's: keep in sync with firefox_hosts_dir in install.sh).
case "$(os_name)" in
  Darwin) firefox_manifest="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts/$HOST_NAME.json" ;;
  *) firefox_manifest="$HOME/.mozilla/native-messaging-hosts/$HOST_NAME.json" ;;
esac
manifests="$(browser_dirs | sed "s|\$|/NativeMessagingHosts/$HOST_NAME.json|")"$'\n'"$firefox_manifest"
if [[ -f "$root/manifests.txt" ]]; then
  manifests="$manifests"$'\n'"$(cat "$root/manifests.txt")"
fi
while IFS= read -r manifest; do
  [[ -n "$manifest" && -f "$manifest" ]] || continue
  rm -f "$manifest"
  say "Removed $manifest"
  dir="$(dirname "$manifest")"
  # The launcher a development install (scripts/install.sh) wrote next to it.
  if [[ -f "$dir/hermes-chrome-control-host" ]] && grep -q "hermes-chrome-control" "$dir/hermes-chrome-control-host"; then
    rm -f "$dir/hermes-chrome-control-host"
  fi
  rmdir "$dir" 2>/dev/null || true
done < <(printf '%s\n' "$manifests" | awk 'NF && !seen[$0]++')

if [[ $no_hermes -eq 0 ]]; then
  if command -v hermes >/dev/null 2>&1; then
    if { yes y 2>/dev/null || true; } | hermes mcp remove "$HERMES_SERVER_NAME" >/dev/null 2>&1; then
      say "Removed '$HERMES_SERVER_NAME' from Hermes"
    else
      warn "hermes mcp remove $HERMES_SERVER_NAME failed (maybe it wasn't registered)"
    fi
  else
    say "hermes is not on PATH: remove the '$HERMES_SERVER_NAME' entry under mcp_servers in ~/.hermes/config.yaml yourself."
  fi
fi

link="$HOME/.local/bin/hermes-chrome-control"
if [[ -L "$link" ]]; then
  case "$(readlink "$link")" in
    "$root"/*) rm -f "$link" && say "Removed $link" ;;
  esac
fi

if [[ -d "$root" ]]; then
  rm -rf "$root"
  say "Removed $root"
fi

cat <<EOF

hermes-chrome-control is uninstalled. Two things are left for you:
  - In Chrome: chrome://extensions -> Hermes Chrome Control -> Remove.
    In Firefox: about:addons -> Browser Control for Hermes Agent -> Remove (if you added it).
  - Optional: the host log in ${XDG_STATE_HOME:-$HOME/.local/state}/hermes-chrome-control/.
EOF
