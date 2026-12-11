#!/usr/bin/env bash
# Builds the signed release APK for the Solana dApp Store.
#
# The signing key never enters the repository (invariant 8). The script reads
# its location and passwords from a file outside the tree. The dApp Store
# accepts an update only when it carries the same signing certificate, so a
# lost key ends the listing. docs/SOLANA-MOBILE.md § "The signing key" says
# where the key lives.
#
# Usage: apps/android/scripts/build-apk.sh [path/to/keystore.env]
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
env_file="${1:-$HOME/.leaguefun/android/keystore.env}"

if [[ ! -f "$env_file" ]]; then
  echo "error: no keystore file at $env_file" >&2
  echo "It must set LF_ANDROID_KEYSTORE, LF_ANDROID_KEY_ALIAS," >&2
  echo "LF_ANDROID_KEYSTORE_PASSWORD and LF_ANDROID_KEY_PASSWORD." >&2
  exit 1
fi
# apksigner reads the passwords from the environment, so export them.
set -a
# shellcheck disable=SC1090
source "$env_file"
set +a
: "${LF_ANDROID_KEYSTORE:?}" "${LF_ANDROID_KEY_ALIAS:?}"
: "${LF_ANDROID_KEYSTORE_PASSWORD:?}" "${LF_ANDROID_KEY_PASSWORD:?}"

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
build_tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"

cd "$here"
./gradlew --no-daemon -q assembleRelease

unsigned="app/build/outputs/apk/release/app-release-unsigned.apk"
aligned="app/build/outputs/apk/release/app-release-aligned.apk"
# Sign outside dist/, so that a rejected APK never sits at the upload path.
unverified="app/build/outputs/apk/release/app-release-signed.apk"
version="$(sed -n 's/.*"appVersionName": "\(.*\)".*/\1/p' twa-manifest.json)"
mkdir -p dist
signed="dist/leaguefun-${version}.apk"

"$build_tools/zipalign" -f -p 4 "$unsigned" "$aligned"
"$build_tools/apksigner" sign \
  --ks "$LF_ANDROID_KEYSTORE" \
  --ks-key-alias "$LF_ANDROID_KEY_ALIAS" \
  --ks-pass env:LF_ANDROID_KEYSTORE_PASSWORD \
  --key-pass env:LF_ANDROID_KEY_PASSWORD \
  --out "$unverified" "$aligned"

# The certificate must match the one that league.fun publishes, or Android
# shows the browser address bar over the app.
expected="$(grep -oE '([0-9A-F]{2}:){31}[0-9A-F]{2}' \
  ../web/public/.well-known/assetlinks.json | tr -d ':' | tr 'A-F' 'a-f')"
actual="$("$build_tools/apksigner" verify --print-certs "$unverified" \
  | sed -n 's/.*SHA-256 digest: //p' | head -1)"
if [[ "$expected" != "$actual" ]]; then
  echo "error: APK certificate $actual is not in assetlinks.json ($expected)" >&2
  exit 1
fi
mv -f "$unverified" "$signed"
echo "OK: $here/$signed (certificate SHA-256 $actual)"
