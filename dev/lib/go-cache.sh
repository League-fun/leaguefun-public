#!/usr/bin/env bash
# Copies the Go cache mounts of apps/api/Dockerfile between a directory and a
# BuildKit builder. deploy-api.yml uses it so a new runner reuses the module
# and build caches of an earlier run.
#
#   dev/lib/go-cache.sh inject  <builder> <dir>
#   dev/lib/go-cache.sh extract <builder> <dir>
#
# <dir> holds one subdirectory per mount target, such as <dir>/go/pkg/mod.
# inject copies <dir> into the builder's cache mounts. When a copy fails, it
# empties every mount, so the build runs cold and never on a partial cache.
# extract replaces <dir> with the builder's cache mounts, and leaves no
# partial <dir> when it fails.
#
# GO_CACHE_MOUNTS must equal the cache mount targets of apps/api/Dockerfile,
# with no other mount options: BuildKit finds a cache mount by its target.
# dev/workflow-guards-test.sh fails when the two differ.
set -euo pipefail

GO_CACHE_MOUNTS="/go/pkg/mod /root/.cache/go-build"
# Any image with sh and cp -a works.
GO_CACHE_IMAGE="alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf"

usage() { echo "usage: $0 inject|extract <builder> <dir>" >&2; exit 2; }
[ $# -eq 3 ] || usage
mode="$1" builder="$2" dir="$3"

# A new value on each call makes the copy RUN execute instead of hitting the
# layer cache. --no-cache does not work here: it gives the RUN new, empty
# cache mounts.
stamp="$(date +%s)-$$"

mount_flags=""
for t in $GO_CACHE_MOUNTS; do mount_flags="$mount_flags --mount=type=cache,target=$t"; done

# Go makes module directories read-only, so rm alone fails on them.
remove_dir() {
  if [ -e "$1" ]; then chmod -R u+w "$1"; rm -rf "$1"; fi
}

case "$mode" in
  inject)
    [ -d "$dir" ] || { echo "go-cache: $dir is not a directory" >&2; exit 1; }
    docker buildx build --builder "$builder" --progress=plain \
      --build-arg GO_CACHE_STAMP="$stamp" --output type=cacheonly -f - "$dir" <<EOF
FROM $GO_CACHE_IMAGE
ARG GO_CACHE_STAMP
RUN$mount_flags --mount=type=bind,source=.,target=/seed \\
    for t in $GO_CACHE_MOUNTS; do \\
      if [ -d "/seed\$t" ] && ! cp -a "/seed\$t/." "\$t/"; then \\
        for m in $GO_CACHE_MOUNTS; do chmod -R u+w "\$m"; find "\$m" -mindepth 1 -delete; done; \\
        exit 1; \\
      fi; \\
    done
EOF
    ;;
  extract)
    out="$dir.extract"
    remove_dir "$out"
    mkdir "$out"
    empty="$(mktemp -d)"
    # A tar stream, not the local exporter: Go's module directories are
    # read-only, and tar sets a directory's mode after it writes the contents.
    if ! docker buildx build --builder "$builder" --progress=plain \
      --build-arg GO_CACHE_STAMP="$stamp" --output type=tar,dest=- -f - "$empty" <<EOF | tar -x -f - -C "$out"
FROM $GO_CACHE_IMAGE AS copy
ARG GO_CACHE_STAMP
RUN$mount_flags \\
    set -e; for t in $GO_CACHE_MOUNTS; do mkdir -p "/out\$t"; cp -a "\$t/." "/out\$t/"; done
FROM scratch
COPY --from=copy /out /
EOF
    then
      remove_dir "$out"
      rmdir "$empty"
      exit 1
    fi
    rmdir "$empty"
    remove_dir "$dir"
    mv "$out" "$dir"
    ;;
  *) usage ;;
esac
