# syntax=docker/dockerfile:1
# The architecture being built, which BuildKit sets; it selects the Fleet client stage below.
ARG TARGETARCH
# Toolchains copied into the runtime image. Every stage uses Debian trixie, so the copied builds
# link against the same shared libraries the runtime image installs.
FROM python:3.14.8-slim-trixie AS python
FROM ruby:4.0.7-slim-trixie AS ruby
FROM golang:1.27.2-trixie AS go
# Fleet's command-line client, the release Everything runs fleetd from: deployment/helm/values.yaml
# pins its version and SHA-256s (fleet.version and fleet.checksums), and check-stack.sh fails when
# these differ. BuildKit checks each download's digest and builds only the target's stage.
FROM scratch AS fleet-amd64
ADD --checksum=sha256:4aefbbe2f23cce52ca06ed9f1d4420d3c1a1a8bf0f4fdfb6e0f31a57b1e6a20f --chmod=755 \
    https://github.com/BenjaminBenetti/fleet-man/releases/download/v3.2.0-beta/fleet-linux-amd64 /fleet
FROM scratch AS fleet-arm64
ADD --checksum=sha256:2b26debefc56582063c496030d379b2fd330003807ea23083e54ebc220a7db82 --chmod=755 \
    https://github.com/BenjaminBenetti/fleet-man/releases/download/v3.2.0-beta/fleet-linux-arm64 /fleet
FROM fleet-${TARGETARCH} AS fleet

# Node.js 24.22.3 LTS on Debian trixie, pinned by digest, in both Node stages. Node 24.22.1 and later
# fix CVE-2026-111497, an out-of-bounds write in Node's Brotli decoder.
FROM node:24.22.3-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0 AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY lib/errors/package.json ./lib/errors/package.json
COPY lib/workspace-contracts/package.json ./lib/workspace-contracts/package.json
COPY services/teammate/package.json ./services/teammate/package.json
RUN --mount=type=secret,id=proxy_ca \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    pnpm --filter @everything/teammate... install --frozen-lockfile
COPY tsconfig.base.json ./
COPY lib/errors ./lib/errors
COPY lib/workspace-contracts ./lib/workspace-contracts
COPY services/teammate ./services/teammate
RUN pnpm --filter @everything/teammate... build
RUN --mount=type=secret,id=proxy_ca \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    pnpm --filter @everything/teammate deploy --prod /output

# The teammate's development environment, which also runs the workspace API.
FROM node:24.22.3-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0
# DSA-6705-1: both Chromium packages must include the Debian trixie security fix.
RUN apt-get update && apt-get install -y --no-install-recommends \
      # Init that reaps commands' orphaned processes.
      tini \
      # Everyday command-line tools.
      ca-certificates curl git jq openssh-client procps unzip xz-utils zip \
      # C and C++ compilers, make, and the C library headers native packages build against.
      build-essential \
      # Headless browser, with fonts metric-compatible with common web fonts.
      chromium fonts-liberation \
      # Libraries the copied Python and Ruby builds link against that the base image lacks.
      libffi8 libgdbm6t64 libncursesw6 libreadline8t64 libtk8.6 libyaml-0-2 \
    && for package in chromium chromium-common; do \
         status="$(dpkg-query -W -f='${Status}' "$package")" \
           && version="$(dpkg-query -W -f='${Version}' "$package")" \
           && printf '%s: %s %s\n' "$package" "$status" "$version" \
           && [ "$status" = 'install ok installed' ] \
           && dpkg --validate-version "$version" \
           && dpkg --compare-versions "$version" ge '156.0.8078.149-1~deb13u1' || exit 1; \
       done \
    && rm -rf /var/lib/apt/lists/*
COPY --from=python /usr/local/ /usr/local/
COPY --from=ruby /usr/local/ /usr/local/
COPY --from=go /usr/local/go /usr/local/go
# Commands run `fleet` through the wrapper, which points it at Everything's fleetd.
COPY --from=fleet /fleet /usr/local/libexec/fleet/fleet
COPY --chmod=755 services/teammate/container/fleet /usr/local/bin/fleet
# Register the copied shared libraries, and fail the build if any copied program misses a library.
RUN ldconfig \
    && ! find /usr/local -path /usr/local/go -prune -o -type f \( -name '*.so*' -o -perm -u+x \) -print \
      | xargs ldd 2>/dev/null | grep 'not found'
# Pods have no user namespaces or setuid helpers, so Chromium runs without its sandbox. There is no
# display either, so the launcher always runs it headless.
COPY <<'EOF' /etc/chromium.d/teammate
export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox --headless"
EOF
# Commands receive the variables named in src/shell/model/command-environment.ts, which also makes
# the teammate's workspace, /workspace/<agent id>, their HOME: npm, gem, and Go installs land in its
# hidden .local directory and persist with its files, while download and build caches stay in /tmp,
# off the shared volume and out of published artifacts.
ENV NODE_ENV=production \
    LANG=C.UTF-8 \
    TMPDIR=/tmp \
    PATH=/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    XDG_CACHE_HOME=/tmp/cache \
    NPM_CONFIG_CACHE=/tmp/cache/npm \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    BUNDLE_USER_CACHE=/tmp/cache/bundler \
    GOMODCACHE=/tmp/cache/go-mod \
    CHROME_PATH=/usr/bin/chromium \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_MCP_EXECUTABLE_PATH=/usr/bin/chromium
WORKDIR /app
COPY --from=build /output ./
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "build/application/bootstrap/main.js"]
