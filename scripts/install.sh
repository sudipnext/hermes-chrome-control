#!/usr/bin/env bash
# Build hermes-chrome-control and register its native messaging host with
# Google Chrome and Chromium for the current user.
#
# Usage: scripts/install.sh [--user-data-dir DIR] [--no-build] [--uninstall] [--print-config]
#
#   --user-data-dir DIR  register only for the browser profile in DIR (writes
#                        DIR/NativeMessagingHosts/); used by tests so the real
#                        browser config is never touched
#   --firefox-hosts-dir DIR  write the Firefox host manifest into DIR (default
#                        ~/.mozilla/native-messaging-hosts; with
#                        --user-data-dir, only when given)
#   --no-build           skip `npm run build` (dist/ must already exist)
#   --uninstall          remove the files this script wrote, then exit
#   --print-config       only print the Hermes MCP config snippet, then exit
#
# Environment: NODE overrides the node binary the host and the MCP server are
# started with (default: `command -v node` at install time; the PATH Chrome and
# Hermes start them with may not have it).
#
# Running it again is safe: it rewrites the same files. It never edits the
# Hermes config: it prints the snippet to add to ~/.hermes/config.yaml.
set -euo pipefail

HOST_NAME="com.sudipnext.hermes_chrome_control"
LAUNCHER_NAME="hermes-chrome-control-host"
GECKO_ID="hermes-chrome-control@sudipnext.github.io"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mcp_entry="$repo_root/mcp-server/dist/main.js"

user_data_dir=""
firefox_dir=""
build=1
uninstall=0
print_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user-data-dir)
      [[ $# -ge 2 ]] || { echo "--user-data-dir needs a directory" >&2; exit 2; }
      user_data_dir="$2"
      shift 2
      ;;
    --user-data-dir=*) user_data_dir="${1#*=}"; shift ;;
    --firefox-hosts-dir)
      [[ $# -ge 2 ]] || { echo "--firefox-hosts-dir needs a directory" >&2; exit 2; }
      firefox_dir="$2"
      shift 2
      ;;
    --no-build) build=0; shift ;;
    --uninstall) uninstall=1; shift ;;
    --print-config) print_only=1; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
if [[ -n "$user_data_dir" ]]; then
  mkdir -p "$user_data_dir"
  targets=("$(cd "$user_data_dir" && pwd)/NativeMessagingHosts")
else
  targets=(
    "$config_home/google-chrome/NativeMessagingHosts"
    "$config_home/chromium/NativeMessagingHosts"
  )
  [[ -n "$firefox_dir" ]] || firefox_dir="$HOME/.mozilla/native-messaging-hosts"
fi

if [[ $uninstall -eq 1 ]]; then
  for dir in "${targets[@]}"; do
    for f in "$dir/$HOST_NAME.json" "$dir/$LAUNCHER_NAME"; do
      if [[ -e "$f" ]]; then rm -f "$f" && echo "removed $f"; fi
    done
    # Drop the directory only if we left it empty.
    rmdir "$dir" 2>/dev/null || true
  done
  if [[ -n "$firefox_dir" && -e "$firefox_dir/$HOST_NAME.json" ]]; then
    rm -f "$firefox_dir/$HOST_NAME.json" "$firefox_dir/$LAUNCHER_NAME" && echo "removed $firefox_dir/$HOST_NAME.json"
    rmdir "$firefox_dir" 2>/dev/null || true
  fi
  exit 0
fi

node_bin="${NODE:-$(command -v node || true)}"
if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
  echo "node not found; put it on PATH or set NODE=/path/to/node" >&2
  exit 1
fi

# Hermes reads mcp_servers from ~/.hermes/config.yaml; tools show up as
# mcp_chrome_<tool>. YAML double-quoted strings need \ and " escaped.
yaml_quote() {
  local s="${1//\\/\\\\}"
  printf '"%s"' "${s//\"/\\\"}"
}

print_hermes_config() {
  cat <<EOF
Hermes MCP config: add this to ~/.hermes/config.yaml (install.sh does not edit it):

mcp_servers:
  chrome:
    command: $(yaml_quote "$node_bin")
    args: [$(yaml_quote "$mcp_entry")]

Then check it with \`hermes mcp test chrome\` and start a new Hermes session (or /reload mcp).
EOF
}

if [[ $print_only -eq 1 ]]; then
  print_hermes_config
  exit 0
fi

if [[ $build -eq 1 ]]; then
  (cd "$repo_root" && npm run build)
fi

host_entry="$repo_root/native-host/dist/main.js"
[[ -f "$host_entry" ]] || { echo "missing $host_entry; run without --no-build" >&2; exit 1; }
[[ -f "$mcp_entry" ]] || { echo "missing $mcp_entry; run without --no-build" >&2; exit 1; }
[[ -f "$repo_root/extension/dist/chrome/manifest.json" ]] || { echo "missing extension/dist/chrome; run without --no-build" >&2; exit 1; }

# The ID Chrome derives from the manifest "key" (see scripts/gen-key.sh).
extension_id="$("$node_bin" -e 'process.stdout.write(require(process.argv[1]).key)' \
  "$repo_root/extension/manifest.json" | base64 -d | sha256sum | head -c 32 | tr '0-9a-f' 'a-p')"

for dir in "${targets[@]}"; do
  mkdir -p "$dir"
  launcher="$dir/$LAUNCHER_NAME"
  # Chrome starts the host with its own environment; pin the node binary.
  cat > "$launcher" <<EOF
#!/bin/sh
# Written by hermes-chrome-control scripts/install.sh
exec "$node_bin" "$host_entry" "\$@"
EOF
  chmod 755 "$launcher"
  cat > "$dir/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Hermes Chrome Control native messaging host",
  "path": "$launcher",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$extension_id/"]
}
EOF
  echo "registered $dir/$HOST_NAME.json"
done

if [[ -n "$firefox_dir" ]]; then
  mkdir -p "$firefox_dir"
  launcher="$firefox_dir/$LAUNCHER_NAME"
  cat > "$launcher" <<EOF
#!/bin/sh
# Written by hermes-chrome-control scripts/install.sh
exec "$node_bin" "$host_entry" "\$@"
EOF
  chmod 755 "$launcher"
  cat > "$firefox_dir/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Hermes Chrome Control native messaging host",
  "path": "$launcher",
  "type": "stdio",
  "allowed_extensions": ["$GECKO_ID"]
}
EOF
  echo "registered $firefox_dir/$HOST_NAME.json"
fi

cat <<EOF

Extension ID: $extension_id
Load the extension: chrome://extensions → Developer mode → Load unpacked →
  $repo_root/extension/dist/chrome
Firefox 139+: about:debugging → This Firefox → Load Temporary Add-on →
  $repo_root/extension/dist/firefox/manifest.json

EOF
print_hermes_config
