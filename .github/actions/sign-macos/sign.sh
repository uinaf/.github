#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit 1
}

[[ "$RUNNER_OS" == Linux ]] || fail "This action runs on Linux"
for name in QUILL_SIGN_P12 QUILL_SIGN_PASSWORD QUILL_NOTARY_KEY QUILL_NOTARY_KEY_ID QUILL_NOTARY_ISSUER; do
  [[ -n "${!name:-}" ]] || fail "$name is empty"
done
[[ "$IDENTIFIER" =~ ^[A-Za-z0-9.-]+$ ]] || fail "The identifier is not valid"
[[ -f "$BINARY" && ! -L "$BINARY" ]] || fail "$BINARY is not a regular file"
BINARY="$(realpath "$BINARY")"

quill="$("$(dirname "${BASH_SOURCE[0]}")/../scan/install.sh" quill \
  Linux-X64 anchore/quill@v0.7.1 'quill_{version}_linux_amd64.tar.gz' sha256:e58c6f86378a22507c1123e24412afd4ee2d3bb32ebd94d6059827dc0c1b3fbf \
  Linux-ARM64 anchore/quill@v0.7.1 'quill_{version}_linux_arm64.tar.gz' sha256:b3d5bbc006f1aa0387e06349db1a988597ce348913e6e8d38d4bfb34cc93e78d)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/empty"
isolated_quill() {
  (cd "$work/empty" && HOME="$work/empty" XDG_CONFIG_HOME="$work/empty" XDG_CONFIG_DIRS="$work/empty" "$quill" "$@")
}
isolated_quill describe "$BINARY" -o json -q >"$work/before.json" || fail "$BINARY is not a macOS executable"
jq 'map(.superBlob.entitlements.entitlements // "") | unique' "$work/before.json" >"$work/entitlements.json"
[[ "$(jq length "$work/entitlements.json")" == 1 ]] || fail "The architectures in $BINARY have different entitlements"
options=()
if [[ "$(jq -r '.[0]' "$work/entitlements.json")" != "" ]]; then
  jq -j '.[0]' "$work/entitlements.json" >"$work/entitlements.plist"
  options=(--entitlements "$work/entitlements.plist")
fi

isolated_quill sign-and-notarize "$BINARY" --identity "$IDENTIFIER" ${options[@]+"${options[@]}"} \
  --ad-hoc=false --dry-run=false --wait=true -v

isolated_quill describe "$BINARY" -o json -q >"$work/after.json"
jq -e --arg identifier "identifier \"$IDENTIFIER\" " --slurpfile entitlements "$work/entitlements.json" '
  length > 0 and all(.[].superBlob;
    (.signatures | length > 0)
    and (.entitlements.entitlements // "") == $entitlements[0][0]
    and any(.requirements[]?.requirements[]?.detail;
      startswith($identifier) and contains("certificate 1[field.1.2.840.113635.100.6.2.6]")))
' "$work/after.json" >/dev/null || fail "The signature on $BINARY has the wrong identity, requirement, or entitlements"
echo "Signed and notarized $BINARY as $IDENTIFIER"
