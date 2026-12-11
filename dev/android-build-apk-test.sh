#!/usr/bin/env bash
# apps/android/scripts/build-apk.sh, asserted on a fake tree with stub Gradle,
# zipalign and apksigner: an APK reaches dist/ only when its certificate is the
# one in assetlinks.json.
#
#   ./dev/android-build-apk-test.sh
#
# docs/SOLANA-MOBILE.md tells the operator to upload the file in dist/. A
# rejected APK there can bind the store listing to the wrong key. Runs on
# every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-android-build-apk-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

app="$TMP/apps/android"
tools="$TMP/sdk/build-tools/36.0.0"
mkdir -p "$app/scripts" "$TMP/apps/web/public/.well-known" "$tools"
cp "$ROOT/apps/android/scripts/build-apk.sh" "$app/scripts/"
cp "$ROOT/apps/android/twa-manifest.json" "$app/"
cp "$ROOT/apps/web/public/.well-known/assetlinks.json" \
  "$TMP/apps/web/public/.well-known/"
version="$(sed -n 's/.*"appVersionName": "\(.*\)".*/\1/p' "$app/twa-manifest.json")"
good="$(grep -oE '([0-9A-F]{2}:){31}[0-9A-F]{2}' \
  "$ROOT/apps/web/public/.well-known/assetlinks.json" | tr -d ':' | tr 'A-F' 'a-f')"

cat > "$app/gradlew" <<'EOF'
#!/usr/bin/env bash
mkdir -p app/build/outputs/apk/release
echo unsigned > app/build/outputs/apk/release/app-release-unsigned.apk
EOF
cat > "$tools/zipalign" <<'EOF'
#!/usr/bin/env bash
cp "${@: -2:1}" "${@: -1}"
EOF
# The stub signs by writing STUB_BUILD and STUB_DIGEST into --out. verify
# reads the digest back from the APK it is given, so verifying any other file
# than the new APK fails the test.
cat > "$tools/apksigner" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  sign) out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done
        printf '%s\n%s\n' "$STUB_BUILD" "$STUB_DIGEST" > "$out" ;;
  verify) echo "Signer #1 certificate SHA-256 digest: $(sed -n 2p "${@: -1}")" ;;
esac
EOF
chmod +x "$app/gradlew" "$tools/zipalign" "$tools/apksigner"
cat > "$TMP/keystore.env" <<'EOF'
LF_ANDROID_KEYSTORE=/nonexistent.keystore
LF_ANDROID_KEY_ALIAS=stub
LF_ANDROID_KEYSTORE_PASSWORD=stub
LF_ANDROID_KEY_PASSWORD=stub
EOF

# build <build label> <digest>; sets rc
build() {
  rc=0
  STUB_BUILD="$1" STUB_DIGEST="$2" ANDROID_HOME="$TMP/sdk" \
    "$app/scripts/build-apk.sh" "$TMP/keystore.env" >/dev/null 2>&1 || rc=$?
}
apk="$app/dist/leaguefun-${version}.apk"

echo "android build-apk:"
build first "$good"
if [ "$rc" = 0 ] && [ "$(head -1 "$apk" 2>/dev/null)" = first ]; then
  ok "the matching certificate reaches dist/"
else bad "the matching certificate: exit $rc, dist/ has '$(head -1 "$apk" 2>/dev/null)'"; fi

build rejected "0000000000000000000000000000000000000000000000000000000000000000"
if [ "$rc" != 0 ]; then ok "the wrong certificate fails the build"
else bad "the wrong certificate passed"; fi
if [ "$(head -1 "$apk" 2>/dev/null)" = first ]; then ok "the verified APK in dist/ stays"
else bad "dist/ now has '$(head -1 "$apk" 2>/dev/null)'"; fi

rm -f "$apk"
build rejected "0000000000000000000000000000000000000000000000000000000000000000"
if [ ! -e "$apk" ]; then ok "a rejected APK never reaches dist/"
else bad "a rejected APK is at $apk"; fi

exit "$FAIL"
