#!/usr/bin/env bash
#
# Re-encode the raster art in public/ to WebP.
#
# WHY THIS IS A SCRIPT AND NOT A BUILD STEP
#
# The output is committed. Art lands a few times a year, and re-encoding it on
# every build would mean putting an image codec in the toolchain — which
# `scripts/generate-icons.mjs` deliberately refused to do ("~120 lines here
# beats adding sharp (a native build) or canvas"). That reasoning holds: this
# runs by hand when new art arrives, `cwebp` is the only prerequisite
# (`brew install webp`), and CI never sees it.
#
# It is idempotent and it is not destructive: it writes .webp beside each
# source and leaves the source alone. Deleting the originals is a separate,
# deliberate `git rm` once the new files are verified — a script that removes
# its own inputs is one bad glob away from unrecoverable.
#
# WHY THESE PARTICULAR NUMBERS
#
#   cover/           1920x1080 -> 1200 wide. The hero band renders at most
#                    ~400 CSS px across (three-column grid inside the 1240px
#                    content column) by 240 tall, so 1200 covers a DPR-3
#                    phone with room to spare. Measured: 4,441K -> 1,065K.
#
#   crypto-icons/    NO RESIZE. The largest coin avatar is `captain` at 72 CSS
#   new_crypto/      px, which wants 216px on a DPR-3 screen, and the sources
#                    are 250x250 — so there is nothing safe to cut. The entire
#                    saving here is the format, not downsampling, which is
#                    also why it cannot make a logo look worse. Measured:
#                    5,701K -> 1,503K. Resizing to 224 saved a further 120K
#                    and was not worth spending resolution on.
#
#   onboarding/      NO RESIZE. Already 720x240; same argument.
#
# Quality 80 for photography, 82 for logos — flat-colour marks show ringing
# sooner than photographs do.
set -euo pipefail

cd "$(dirname "$0")/.."
PUBLIC="public"

if ! command -v cwebp >/dev/null 2>&1; then
  echo "cwebp not found. brew install webp (or apt install webp)." >&2
  exit 1
fi

encoded=0
before=0
after=0

# encode <file> <quality> [resize-width]
encode() {
  local src="$1" quality="$2" width="${3:-0}"
  local out="${src%.*}.webp"
  if [ "$width" != "0" ]; then
    cwebp -q "$quality" -resize "$width" 0 -quiet "$src" -o "$out"
  else
    cwebp -q "$quality" -quiet "$src" -o "$out"
  fi
  before=$((before + $(wc -c <"$src")))
  after=$((after + $(wc -c <"$out")))
  encoded=$((encoded + 1))
}

echo "cover/ (photography, 1200w)"
for f in "$PUBLIC"/cover/*.jpg "$PUBLIC"/cover/*.png; do
  [ -e "$f" ] || continue
  encode "$f" 80 1200
done

echo "crypto-icons/ + new_crypto/ (logos, native size)"
for f in "$PUBLIC"/crypto-icons/* "$PUBLIC"/new_crypto/*; do
  case "$f" in *.png | *.jpg | *.jpeg) encode "$f" 82 ;; esac
done

echo "onboarding/ (native size)"
for f in "$PUBLIC"/onboarding/*.png; do
  [ -e "$f" ] || continue
  encode "$f" 82
done

printf '\n%d files: %dK -> %dK (%d%% off)\n' \
  "$encoded" "$((before / 1024))" "$((after / 1024))" \
  "$((100 - 100 * after / before))"
echo "Sources left in place. Verify, then: git rm the originals."
