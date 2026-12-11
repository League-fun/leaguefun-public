# syntax=docker/dockerfile:1.7
#
# The one image every local service runs. postgres:18.7 is the only other
# container in dev/compose.yaml — anvil, the deploy/config/migrate/seed
# one-shots, api, scheduler, web, admin, and the `tools` service that runs
# `pnpm check`, the e2e suite and the signoff are all THIS image with a
# different command. One image means one copy of a ~4GB toolchain on disk
# instead of eight, and one place where versions are pinned.
#
# VERSIONS ARE READ FROM THE REPO, NOT RETYPED. CI reads .nvmrc and go.mod.
# pnpm and Forge read package.json and foundry.toml. Pins without a repository
# authority use literal values here and are checked at build time.
#
# LAYER ORDER IS COST ORDER. A changed layer rebuilds every layer below it.
# The Solana toolchain (about 28 minutes on arm64) therefore comes first.
# Each later layer reads only the one value it pins.
# dev/lib/container.sh hashes every file this Dockerfile copies or mounts into
# the image tag (LF_IMAGE_INPUTS).

ARG GO_VERSION=1.26.12
# Anchor's pinned release binary requires glibc >= 2.39. Bookworm has 2.36.
FROM golang:${GO_VERSION}-trixie AS base

# PNPM_HOME is where pnpm puts GLOBAL BINARIES; the content-addressable store
# is PNPM_CONFIG_STORE_DIR. pnpm 11 and later read no npm_config_* variable.
# With no store configured, pnpm 12 puts the store in node_modules, which is a
# volume per worktree, so every worktree would download every package again.
# /workspace/.pnpm-store is the shared `pnpm-project-store` volume
# (dev/compose.yaml), where pnpm 11 kept the store. Here node_modules is a
# named volume and the store is another, so they sit on different devices and
# pnpm copies rather than links — slower and larger, but correct, and it keeps
# 10k files out of the bind mount. npm_config_update_notifier is for npm.
ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/usr/local/go/bin:/go/bin:/root/.foundry/bin:/opt/slither/bin:/usr/local/node/bin:$PATH \
    PNPM_HOME=/pnpm-home \
    npm_config_update_notifier=false \
    PNPM_CONFIG_UPDATE_NOTIFIER=false \
    PNPM_CONFIG_STORE_DIR=/workspace/.pnpm-store

# Node 25 and later link libatomic.so.1 (Node 26.13.0 release notes).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg jq openssl unzip xz-utils build-essential socat \
      python3 python3-venv python3-pip postgresql-client procps libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# The docker CLI only — no daemon. dev/compose.yaml mounts the host socket so
# `docker exec leaguefun-dev-db psql` keeps working from the tools container;
# apps/api/tests/src/db.ts shells out to exactly that, by literal name.
# ci-local.sh's schema-drift job also needs `docker run` for its throwaway
# postgres, which the same socket serves.
# buildx is not optional here: without it the docker CLI falls back to the
# CLASSIC builder, which streams the entire build context to the daemon on every
# invocation. dev/e2e.sh and dev/e2e-web.sh run `compose up --build` from inside
# a container, so that happens over the socket, per boot — measured at 188MB and
# climbing, with the boot timing out before a service started. With buildx the
# context is hashed and cached instead.
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
       > /etc/apt/sources.list.d/docker.list \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin gh \
    && rm -rf /var/lib/apt/lists/*

# ---- the repo's pins, reduced to the values the layers read ---------------
# A whole-file COPY or bind mount would rebuild a layer on any edit to the
# file, such as a new script in package.json. This stage writes each value to
# its own file. COPY --from compares content, so a layer below rebuilds only
# when its own value changes.
#
# tr -d '\r': a Windows checkout without .gitattributes yields CRLF, and
# "1.26.6\r" fails a string compare while it prints like "1.26.6".
FROM base AS pins
RUN --mount=type=bind,source=.nvmrc,target=/in/.nvmrc \
    --mount=type=bind,source=package.json,target=/in/package.json \
    --mount=type=bind,source=apps/api/go.mod,target=/in/go.mod \
    --mount=type=bind,source=apps/web/package.json,target=/in/web-package.json \
    --mount=type=bind,source=packages/contracts/foundry.toml,target=/in/foundry.toml \
    set -eu; \
    mkdir /out; \
    tr -d ' \t\r\n' < /in/.nvmrc > /out/node-version; \
    awk '/^go /{print $2; exit}' /in/go.mod | tr -d '\r' > /out/go-version; \
    jq -er '.packageManager' /in/package.json > /out/package-manager; \
    jq -er '.devDependencies["@playwright/test"]' /in/web-package.json > /out/playwright-version; \
    versions="$(tr -d '\r' < /in/foundry.toml | sed -nE 's/^[[:space:]]*solc_version[[:space:]]*=[[:space:]]*"([^"]+)"[[:space:]]*$/\1/p')"; \
    count="$(printf '%s\n' "$versions" | sed '/^$/d' | wc -l | tr -d ' ')"; \
    [ "$count" = 1 ] || { echo "foundry.toml must declare one quoted solc_version; found $count" >&2; exit 1; }; \
    printf '%s\n' "$versions" > /out/solc-version; \
    for f in /out/*; do [ -s "$f" ] || { echo "empty pin: $f" >&2; exit 1; }; done

FROM base

# Solana compiler components install at image build time, never during a gate.
COPY dev/solana-toolchain.json /pins/solana-toolchain.json
COPY dev/install-solana-toolchain.sh /usr/local/bin/install-solana-toolchain
ENV PATH=/root/.cargo/bin:/opt/leaguefun-solana/bin:$PATH
# arm64 builds Anchor and Agave from source; RocksDB's bindgen needs libclang.
# The cache mount keeps compiled dependencies across pin bumps; it is not in the image.
RUN --mount=type=cache,id=leaguefun-solana-build,sharing=locked,target=/var/cache/leaguefun-solana-build \
    set -eu; \
    source_deps=""; \
    [ "$(dpkg --print-architecture)" = arm64 ] && source_deps="libclang-dev zlib1g-dev libprotobuf-dev"; \
    apt-get update && apt-get install -y --no-install-recommends \
      libssl-dev libudev-dev pkg-config clang cmake protobuf-compiler bzip2 $source_deps \
    && rm -rf /var/lib/apt/lists/* \
    && LF_SOLANA_BUILD_CACHE=/var/cache/leaguefun-solana-build \
       bash /usr/local/bin/install-solana-toolchain /pins/solana-toolchain.json

# Go: the base image tag is an ARG, so it can be wrong. go.mod is the file CI
# reads, so assert against it rather than trusting the tag.
COPY --from=pins /out/go-version /pins/go-version
RUN set -eu; \
    want="$(cat /pins/go-version)"; \
    got="$(go env GOVERSION | sed 's/^go//')"; \
    [ "$want" = "$got" ] || { \
      echo "go.mod wants $want, image has $got — update ARG GO_VERSION in dev/Dockerfile" >&2; \
      exit 1; }

# Node, at exactly the version .nvmrc pins (CI reads the same file). Installed
# from the official tarball rather than a distro package so the version is the
# one asked for and nothing floats.
COPY --from=pins /out/node-version /pins/node-version
RUN set -eu; \
    v="$(cat /pins/node-version)"; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) na=x64 ;; arm64) na=arm64 ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac; \
    curl -fsSL "https://nodejs.org/dist/v${v}/node-v${v}-linux-${na}.tar.xz" -o /tmp/node.tar.xz; \
    mkdir -p /usr/local/node; \
    tar -xJf /tmp/node.tar.xz -C /usr/local/node --strip-components=1; \
    rm /tmp/node.tar.xz; \
    node --version

# pnpm at package.json's packageManager version. Node 25 and later ship no
# Corepack (nodejs/node#57617), and pnpm's CI guide advises against it.
# dev/pnpm/package-lock.json pins the bytes of pnpm and of each @pnpm/exe.*
# platform package, and `npm ci` checks every tarball against it before it
# extracts the package or runs a script. So the trust anchor is that reviewed
# file, not the registry's answer at build time (docs/DECISIONS.md,
# 2026-11-30, "pnpm in the image is pinned by a committed npm lockfile").
# dev/check-pins.sh holds its version equal to packageManager and each hash
# equal to pnpm-lock.yaml. `--ignore-scripts` keeps pnpm's install script from
# running: npm 11 runs a script that no policy names, with only a notice. That
# script only hard-links the native binary from the @pnpm/exe.* package into
# the pnpm package directory, so the image does the same. The binary must sit
# there: pnpm finds the node-gyp it bundles in dist/ beside the executable.
# No third-party code runs here.
# The version check fails the build before npm runs.
COPY --from=pins /out/package-manager /pins/package-manager
COPY dev/pnpm/package.json dev/pnpm/package-lock.json /opt/pnpm/
RUN set -eu; \
    pm="$(cat /pins/package-manager)"; \
    lock="$(jq -er '.packages["node_modules/pnpm"].version' /opt/pnpm/package-lock.json)"; \
    [ "$pm" = "pnpm@$lock" ] || { echo "packageManager is $pm, dev/pnpm/package-lock.json has pnpm@$lock" >&2; exit 1; }; \
    cd /opt/pnpm; \
    npm ci --ignore-scripts --no-audit --no-fund; \
    case "$(dpkg --print-architecture)" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "no pnpm binary for $(dpkg --print-architecture)" >&2; exit 1 ;; esac; \
    exe="/opt/pnpm/node_modules/@pnpm/exe.linux-$a/pnpm"; \
    [ -x "$exe" ] || { echo "the pinned pnpm binary is missing: $exe" >&2; exit 1; }; \
    for b in pnpm pnpx pn pnx; do ln -f "$exe" "/opt/pnpm/node_modules/pnpm/$b"; ln -s "/opt/pnpm/node_modules/pnpm/$b" "/usr/local/bin/$b"; done; \
    pnpm --version

# CI pins, .github/workflows/ci.yml. foundry appears three times there (lines
# 57/114/169) and all three say v1.7.1; slither's comment explains why it is
# exact rather than floating — a minor can add detectors and change severities,
# which flips the gate red with no source change. golangci-lint mirrors the
# version dev/ci-local.sh installs itself (line 249).
ARG FOUNDRY_VERSION=v1.7.1
ARG SLITHER_VERSION=0.11.5
ARG GOLANGCI_VERSION=v1.64.8
ARG ABIGEN_VERSION=v1.17.2
# govulncheck is exact for the same reason as slither: a new release can turn
# the gate red with no source change. dev/check-pins.sh holds the three copies
# (here, ci-local.sh, ci.yml) equal.
ARG GOVULNCHECK_VERSION=v1.9.0
ARG GITLEAKS_VERSION=8.24.0
# solhint: the version .github/workflows/ci.yml runs through npx. The image
# carries the pin so the gate does not fetch its own copy through `npx --yes`
# on every signoff — a 9s network round trip for a binary the image already
# has, at a version nothing asserts. ci-local.sh runs it from PATH and refuses
# a mismatch the way it does for slither, and dev/check-pins.sh holds the three
# copies (here, ci-local.sh, ci.yml) equal.
ARG SOLHINT_VERSION=5.0.5

# ---- foundry, go tools, deno, slither, solhint, gitleaks -----------------
RUN curl -L https://foundry.paradigm.xyz | bash \
    && /root/.foundry/bin/foundryup --install "${FOUNDRY_VERSION}" \
    && forge --version && cast --version && anvil --version

# Foundry installs a compiler on demand when its SVM cache is empty. Runtime
# verification has no installation step, so the image must contain the compiler
# that foundry.toml selects. The arm64 artifact is SVM's pinned fallback because
# Solidity does not publish Linux arm64 binaries for this compiler release.
COPY --from=pins /out/solc-version /pins/solc-version
RUN set -eu; \
    version="$(cat /pins/solc-version)"; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch:$version" in \
      amd64:0.8.24) \
        url="https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.24+commit.e11b9ed9"; \
        sha256="fb03a29a517452b9f12bcf459ef37d0a543765bb3bbc911e70a87d6a37c30d5f"; \
        long_version="0.8.24+commit.e11b9ed9" ;; \
      arm64:0.8.24) \
        url="https://raw.githubusercontent.com/nikitastupin/solc/2287d4326237172acf91ce42fd7ec18a67b7f512/linux/aarch64/solc-v0.8.24"; \
        sha256="0cee609d876eef3b1f7785fb9396503965c7d244fe82ddd3079f16bde6f19d1a"; \
        long_version="0.8.24+commit.e11b9ed9" ;; \
      *) echo "no verified solc artifact for $arch:$version" >&2; exit 1 ;; \
    esac; \
    compiler="/root/.svm/$version/solc-$version"; \
    install -d "$(dirname "$compiler")"; \
    curl -fL --retry 5 --retry-all-errors --retry-delay 2 "$url" -o /tmp/solc; \
    printf '%s  %s\n' "$sha256" /tmp/solc | sha256sum -c -; \
    install -m 0755 /tmp/solc "$compiler"; \
    rm /tmp/solc; \
    got="$($compiler --version | sed -nE 's/^Version: ([0-9]+\.[0-9]+\.[0-9]+\+commit\.[0-9a-f]+).*$/\1/p')"; \
    [ "$got" = "$long_version" ] || { echo "solc reports $got, want $long_version" >&2; exit 1; }

RUN export GOMAXPROCS=4 GOFLAGS=-p=4; \
    go install "github.com/ethereum/go-ethereum/cmd/abigen@${ABIGEN_VERSION}" \
    && go install "github.com/golangci/golangci-lint/cmd/golangci-lint@${GOLANGCI_VERSION}" \
    && go install "golang.org/x/vuln/cmd/govulncheck@${GOVULNCHECK_VERSION}"

RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- --yes \
    && deno --version

# slither in its own venv: Debian marks the system python externally-managed
# (PEP 668), and CLAUDE.md's rule is that the version must MATCH, not merely be
# present — ci-local.sh fails on a mismatch because a local verdict CI cannot
# reproduce is worse than no verdict.
RUN python3 -m venv /opt/slither \
    && /opt/slither/bin/pip install --no-cache-dir "slither-analyzer==${SLITHER_VERSION}" \
    && slither --version

RUN npm install -g "solhint@${SOLHINT_VERSION}" \
    && solhint --version 2>/dev/null | grep -qxF "${SOLHINT_VERSION}"

RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) ga=x64 ;; arm64) ga=arm64 ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac; \
    curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${ga}.tar.gz" \
      | tar -xz -C /usr/local/bin gitleaks; \
    gitleaks version

# Playwright's Chromium, for dev/e2e-web.sh — which is part of the signoff.
#
# Baked in so a verification run installs nothing. The version comes from
# apps/web/package.json: e2e-web.sh checks for the build the PINNED Playwright
# wants, so an image built against a different one fails that check.
COPY --from=pins /out/playwright-version /pins/playwright-version
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN set -eu; \
    pw="$(cat /pins/playwright-version)"; \
    npx --yes "playwright@$pw" install --with-deps chromium; \
    ls /ms-playwright

# pg_dump refuses a server newer than itself, and Debian's client lags the
# postgres image. The newest installed client wins through pg_wrapper. A late
# layer, so a major bump does not rebuild the Solana toolchain above.
# dev/check-pins.sh holds this client's version equal to dev/compose.yaml's tag.
RUN set -eu; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /etc/apt/keyrings/pgdg.asc; \
    echo "deb [signed-by=/etc/apt/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client-18; \
    rm -rf /var/lib/apt/lists/*; \
    pg_dump --version | grep -q " 18\."; \
    psql --version | grep -q " 18\."

# Two git locations, both bind-mounted from the host by dev/compose.yaml:
# /workspace is the repo, /gitcommon is a WORKTREE's real git directory. Git
# refuses a repository owned by another uid, which a bind mount from a
# different-uid host always is — Docker Desktop hides that by remapping, native
# Linux does not. Measured: euid 0 against a tree owned by 1000 gives
# `fatal: detected dubious ownership`. ci-local.sh's gitleaks job walks history,
# so this is load-bearing rather than cosmetic.
#
# THE GIT WRAPPER. /usr/local/bin/git shadows git for every process in this
# image and redirects calls about /workspace at the worktree's real git
# directory under /gitcommon. Every rule it applies, and the measurement behind
# each, lives in the file itself.
#
# COPYed rather than written here by `printf`, for one reason: a file can be
# executed by a test. dev/git-wrapper-test.sh drives every invocation shape
# through it against a stub git, dev/ci-local.sh runs that on each signoff, and
# it also asserts the installed copy is byte-identical to the source — so an
# image built before the wrapper last changed fails loudly instead of shipping
# the old one.
COPY dev/git-wrapper.sh /usr/local/bin/git
RUN chmod 0755 /usr/local/bin/git

# THE SOURCE THAT BUILT THIS IMAGE, carried inside it. `docker compose run` does
# not rebuild an image that already exists, so an edited Dockerfile otherwise
# runs the whole gate against the PREVIOUS toolchain and reports green for it.
# lf_preflight_image_fresh compares these copies to the working tree — exact,
# where an mtime comparison would cry stale after every checkout.
COPY packages/contracts/foundry.toml /pins/foundry.toml
COPY dev/Dockerfile /pins/Dockerfile

WORKDIR /workspace
RUN git config --global --add safe.directory /workspace \
 && git config --global --add safe.directory /gitcommon

CMD ["bash"]
