#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit 1
}

for name in BINARY IDENTIFIER IDENTITIES TEAM_ID NOTARY_KEY_P8_BASE64 NOTARY_KEY_ID NOTARY_ISSUER_ID; do
  [[ -n "${!name:-}" ]] || fail "$name is empty"
done
[[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || fail "The team ID is not valid"
[[ "$IDENTIFIER" =~ ^[A-Za-z0-9.-]+$ ]] || fail "The identifier is not valid"
[[ -f "$BINARY" && ! -L "$BINARY" ]] || fail "$BINARY is not a regular file"
[[ "$(file -b "$BINARY")" == Mach-O*executable* ]] || fail "$BINARY is not a macOS executable"

identity="$(jq -r --arg team "($TEAM_ID)" '
  map(select((.name | startswith("Developer ID Application: ")) and (.name | endswith($team))) | .hash)
  | unique | if length == 1 then .[0] else empty end
' <<<"$IDENTITIES")"
[[ -n "$identity" ]] || fail "Expected exactly one Developer ID Application identity for team $TEAM_ID"

codesign --force --sign "$identity" --identifier "$IDENTIFIER" --options runtime \
  --preserve-metadata=entitlements --timestamp "$BINARY"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
key="$work/key.p8"
(umask 077 && base64 -D <<<"$NOTARY_KEY_P8_BASE64" >"$key") || fail "The notary key is not valid base64"
credentials=(--key "$key" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID")

ditto -c -k "$BINARY" "$work/submission.zip"
submitted=true
xcrun notarytool submit "$work/submission.zip" "${credentials[@]}" \
  --wait --timeout 30m --output-format json >"$work/result.json" || submitted=false
status="$(jq -r '.status // empty' "$work/result.json" 2>/dev/null || true)"
submission="$(jq -r '.id // empty' "$work/result.json" 2>/dev/null || true)"
if [[ "$submitted" != true || "$status" != Accepted ]]; then
  if [[ -n "$submission" ]]; then
    xcrun notarytool log "$submission" "${credentials[@]}" >&2 || true
  fi
  fail "Notarization ended with status ${status:-unknown}, submission ${submission:-unknown}"
fi

details="$(codesign --display --verbose=4 "$BINARY" 2>&1)"
grep -q "^Identifier=$IDENTIFIER$" <<<"$details" || fail "The signature has the wrong identifier"
grep -Eq '^CodeDirectory .*flags=[^ ]*runtime' <<<"$details" || fail "The signature lacks the hardened runtime"
grep -q '^Timestamp=' <<<"$details" || fail "The signature lacks a trusted timestamp"

requirement="=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$TEAM_ID\" and notarized"
for attempt in {1..6}; do
  if codesign --verify --strict --check-notarization -R "$requirement" "$BINARY"; then
    echo "Notarized $BINARY as $IDENTIFIER, submission $submission"
    exit 0
  fi
  ((attempt == 6)) || sleep 10
done
fail "Apple accepted submission $submission, but its ticket does not verify"
