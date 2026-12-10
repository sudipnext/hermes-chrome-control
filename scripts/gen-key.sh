#!/usr/bin/env bash
# Generate the RSA key that pins the extension ID.
#
# Chrome derives an extension's ID from its public key: SHA-256 of the
# DER-encoded SubjectPublicKeyInfo, first 32 hex digits, each digit 0-f mapped to
# a-p. Putting the base64 public key in manifest.json's "key" field makes an
# unpacked extension load with that same ID on every machine, so the native host
# manifest's "allowed_origins" can name it.
#
# Only the public key goes in the repo. The private key (.pem) is needed only to
# pack a .crx with the same ID; it is gitignored and must never be committed.
#
# Usage:
#   scripts/gen-key.sh [PEM_PATH]   generate a new key (refuses to overwrite) and
#                                   print the manifest "key" and the extension ID
#   scripts/gen-key.sh --id         print the ID for the key already in
#                                   extension/manifest.json
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Extension ID from a base64 DER public key on stdin.
id_from_key() {
  base64 -d | sha256sum | head -c 32 | tr '0-9a-f' 'a-p'
  echo
}

if [[ "${1:-}" == "--id" ]]; then
  node -e 'process.stdout.write(require(process.argv[1]).key)' \
    "$repo_root/extension/manifest.json" | id_from_key
  exit 0
fi

pem="${1:-${XDG_CONFIG_HOME:-$HOME/.config}/hermes-chrome-control/extension-key.pem}"
if [[ -e "$pem" ]]; then
  echo "refusing to overwrite $pem" >&2
  exit 1
fi
mkdir -p "$(dirname "$pem")"
(umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$pem" 2>/dev/null)

key="$(openssl pkey -in "$pem" -pubout -outform DER | base64 -w0)"
echo "private key: $pem (keep it out of git)"
echo "manifest key: $key"
echo "extension id: $(printf '%s' "$key" | id_from_key)"
