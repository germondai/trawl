FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine AS wafmeow
WORKDIR /build
COPY tools/wafmeow/ ./
ARG TARGETARCH
RUN go mod download
RUN --network=none go test ./...
RUN --network=none GOOS=linux GOARCH=$TARGETARCH sh build.sh

# Stage 1: install workspace deps (runs natively on build host)
FROM oven/bun:1.4.5 AS deps
WORKDIR /app

COPY package.json bun.lock* ./
COPY patches/ ./patches/
COPY packages/client/package.json ./packages/client/
COPY packages/types/package.json   ./packages/types/
COPY packages/browser/package.json ./packages/browser/
COPY packages/tiers/package.json   ./packages/tiers/
COPY apps/api/package.json         ./apps/api/
COPY apps/web/package.json         ./apps/web/
COPY apps/docs/package.json        ./apps/docs/

# --production skips devDependencies (vitepress + algolia from docs, typescript, @types)
# --linker=hoisted avoids Bun's default isolated-linker bugs that corrupt
# multi-stage Docker builds: transitive deps not symlinked (oven-sh/bun#23524,
# e.g. @sinclair/typebox via elysia) and a store-population race producing
# EISDIR on freshly-linked packages (oven-sh/bun#29489).
# The `--omit=dev` flag is the modern spelling - `--production` alone leaves workspace
# devDeps installed (bun 1.3.x quirk). Prune unused impit
# platform binaries inside this stage so the subsequent COPY --from=deps in stage 3
# pulls a smaller layer (Docker layers are unions, not diffs - can't shrink post-COPY).
RUN bun install --frozen-lockfile --filter '@trawl/api' --production --omit=dev --linker=hoisted \
 && rm -rf node_modules/typescript node_modules/bun-types node_modules/@types node_modules/@typescript \
 && test -z "$(find node_modules -path '*/@typescript/typescript-*' -print -quit)" \
 && rm -rf node_modules/impit-linux-arm64-musl \
         node_modules/impit-linux-x64-musl \
         node_modules/impit-darwin-* \
         node_modules/impit-win32-*

# Stage 2: fetch the Camoufox Firefox binary (pinned version)
FROM oven/bun:1.4.5 AS camoufox
ENV CAMOUFOX_INSTALL_DIR=/opt/camoufox

ARG UBO_VERSION=1.75.0
ARG UBO_AMO_FILE_ID=5034826
ARG UBO_SHA256=5b74415860456370644bd80f16125e865b0e6c356bb5dfcfb84069967eaa5287

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl unzip ca-certificates binutils python3 && rm -rf /var/lib/apt/lists/*

# Official camoufox 0.5.9 supports this browser with Playwright Core < 1.63.
# Verify the pinned architecture-specific asset before extracting it.
ARG TARGETARCH
# Linux-only profiles omit fonts exclusive to macOS and Windows. Set this to 1
# to retain all OS profiles; fingerprint selection follows installed bundles.
ARG CAMOUFOX_KEEP_SPOOFED_OS_FONTS=0
RUN --mount=type=secret,id=GITHUB_TOKEN,env=GITHUB_TOKEN \
    case "$TARGETARCH" in \
      amd64) ZIP="camoufox-159.0-beta.43-lin.x86_64.zip"; SHA256="9315ff337b730b697a17298b37575945036a2607b888759e900bc31f7f910cb2" ;; \
      arm64) ZIP="camoufox-159.0-beta.43-lin.arm64.zip"; SHA256="4b57cba5ae88388c2440200daf2257be240cf1eac2c2b3adff1e2ecda1900c16" ;; \
      *) echo "unsupported arch: $TARGETARCH"; exit 1 ;; \
    esac && \
    curl -fsSL \
      "https://github.com/daijro/camoufox/releases/download/v159.0-beta.43/${ZIP}" \
      -o /tmp/camoufox.zip && \
    echo "${SHA256}  /tmp/camoufox.zip" | sha256sum --check --strict - && \
    unzip -q /tmp/camoufox.zip -d /opt/camoufox && \
    rm /tmp/camoufox.zip && \
    printf '{"version":"159.0","release":"beta.43"}\n' > /opt/camoufox/version.json && \
    chmod -R 755 /opt/camoufox && \
    if [ "$CAMOUFOX_KEEP_SPOOFED_OS_FONTS" != "1" ]; then \
      rm -rf /opt/camoufox/fonts/M /opt/camoufox/fonts/W /opt/camoufox/fonts/MW; \
    fi

# Import the browser's bundled certificate revocations before pooled browser use.
COPY packages/browser/security/ /tmp/camoufox-security/
RUN --network=none python3 /tmp/camoufox-security/prepare-onecrl.py /opt/camoufox

# Strip in the producing stage, before COPY creates a runtime layer.
RUN strip --strip-unneeded /opt/camoufox/camoufox /opt/camoufox/camoufox-bin \
 && find /opt/camoufox -type f \( -name '*.so*' -o -name 'firefox-bin' \) -exec strip --strip-unneeded {} +

# Bundled uBlock 1.75.4 fails application-script/readiness checks; keep the tested
# addon until a newer version passes both direct and proxied browser fixtures.
RUN curl -fsSL \
      "https://addons.mozilla.org/firefox/downloads/file/${UBO_AMO_FILE_ID}/ublock_origin-${UBO_VERSION}.xpi" \
      -o /tmp/ubo.xpi && \
    echo "${UBO_SHA256}  /tmp/ubo.xpi" | sha256sum --check --strict - && \
    rm -rf /opt/camoufox/addons/UBO && mkdir -p /opt/camoufox/addons/UBO && \
    unzip -q /tmp/ubo.xpi -d /opt/camoufox/addons/UBO && \
    test "$(bun -e 'console.log(JSON.parse(await Bun.file("/opt/camoufox/addons/UBO/manifest.json").text()).version)')" = "${UBO_VERSION}" && \
    rm /tmp/ubo.xpi

# Build against the baseline libc and generic CPU target for both image variants.
FROM rust:1.100.0-slim-bookworm AS powsolve
WORKDIR /src
COPY native/powsolve/ ./
RUN cargo fetch --locked
RUN --network=none cargo test --release --locked --offline \
 && cargo build --release --locked --offline \
 && strip target/release/libpowsolve.so

FROM oven/bun:1.4.5 AS bun-runtime
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
 && strip --strip-all /usr/local/bin/bun

# Stage 3: lean runtime (only API-required files)
# Camoufox/Firefox require glibc; Alpine's musl is incompatible.
FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
      libcairo2 libcairo-gobject2 \
      libdbus-1-3 libdbus-glib-1-2 \
      libfontconfig1 \
      libgdk-pixbuf-2.0-0 \
      libglib2.0-0 \
      libgtk-3-0 \
      libnspr4 libnss3 \
      libpango-1.0-0 libpangocairo-1.0-0 \
      libx11-6 libx11-xcb1 libxcb1 libxcb-shm0 \
      libxcomposite1 libxcursor1 libxdamage1 \
      libxext6 libxfixes3 libxi6 libxrandr2 libxrender1 libxss1 libxtst6 \
      libdrm2 libgbm1 \
      libasound2 \
      fonts-liberation \
      ffmpeg \
      xvfb \
      ca-certificates \
      curl \
      tini \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/locale /usr/share/doc /usr/share/man

COPY --from=bun-runtime     /usr/local/bin/bun /usr/local/bin/bun
COPY --from=wafmeow /build/dist/ /opt/trawl-waf/
COPY --from=powsolve /src/target/release/libpowsolve.so /src/ANUBIS-LICENSE /opt/powsolve/
COPY --link --from=camoufox   /opt/camoufox      /opt/camoufox
COPY --from=deps              /app/node_modules  /app/node_modules

COPY packages/types/   /app/packages/types/
COPY packages/browser/ /app/packages/browser/
COPY packages/tiers/   /app/packages/tiers/
COPY apps/api/         /app/apps/api/
COPY package.json      /app/

ENV CAMOUFOX_INSTALL_DIR=/opt/camoufox \
    CAMOUFOX_GEOIP_AUTO_UPDATE=0 \
    CAMOUFOX_FPGEN_DATA=/opt/trawl-fpgen \
    CAMOUFOX_EXECUTABLE_PATH=/opt/camoufox/camoufox \
    TRAWL_CAMOUFOX_CACHE_SEED_DIR=/opt/trawl-browser-cache \
    HOME=/tmp \
    # Safe Bun runtime knobs - all tested runtime-neutral (no behavior change).
    BUN_DISABLE_CJS=1 \
    BUN_DEBUG=0 \
    BUN_DISABLE_SOURCEMAPS=1 \
    BUN_HTTP_KEEPALIVE=0 \
    BUN_AGENT_DISABLE=1 \
    BUN_INSPECT=0 \
    BUN_LOCKFILE_MIGRATION=false \
    MIMALLOC_PURGE_DELAY=0 \
    NODE_NO_WARNINGS=1

WORKDIR /app
# Bake GeoIP, the fingerprint model and generated fontconfig. At runtime the pool
# copies these into a writable cache. Keep the large GeoIP database in the image
# through a symlink so it does not consume tmpfs space on read-only deployments.
RUN --mount=type=tmpfs,target=/tmp bun -e 'import { cp, copyFile, symlink, unlink } from "node:fs/promises"; import { INSTALL_DIR, launchOptions } from "camoufox"; import { downloadMmdb, getMmdbPath } from "camoufox/dist/geolocation.js"; await downloadMmdb(); await copyFile(getMmdbPath(), "/opt/trawl-geoip.mmdb"); await unlink(getMmdbPath()); await symlink("/opt/trawl-geoip.mmdb", getMmdbPath()); await launchOptions({headless:true,os:"linux",geoip:false,i_know_what_im_doing:true}); await cp(INSTALL_DIR, process.env.TRAWL_CAMOUFOX_CACHE_SEED_DIR, {recursive:true})' \
 && chmod -R a+rX /opt/trawl-browser-cache /opt/trawl-fpgen && chmod a+r /opt/trawl-geoip.mmdb
# Fail the build if the library/browser pair or its GeoIP cache needs a download.
RUN --network=none --mount=type=tmpfs,target=/tmp bun -e 'import { cp } from "node:fs/promises"; import { INSTALL_DIR, launchOptions } from "camoufox"; import { getGeolocation } from "camoufox/dist/geolocation.js"; await cp(process.env.TRAWL_CAMOUFOX_CACHE_SEED_DIR, INSTALL_DIR, {recursive:true}); const options = await launchOptions({headless:true,os:"linux",geoip:false,i_know_what_im_doing:true}); if (options.executablePath !== process.env.CAMOUFOX_EXECUTABLE_PATH) throw new Error("Expected the bundled Camoufox executable"); const location = await getGeolocation("8.8.8.8"); if (!location) throw new Error("Expected bundled GeoIP data")'
# Validate the optional binding against this image's architecture and libc offline.
RUN --network=none TIER1_TRANSPORT=wreq bun -e 'import { verifyTier1Transport } from "./packages/tiers/src/utils/tier1Transport"; await verifyTier1Transport()'
# Missing native dependencies or an ABI mismatch must fail both image builds.
RUN --network=none bun -e 'import { verifyNativePow } from "./packages/tiers/src/utils/nativePow"; await verifyNativePow()'
# Keep build-time browser caches out of the runtime image.
RUN --network=none --mount=type=tmpfs,target=/tmp bun packages/browser/security/check-onecrl.ts
EXPOSE 8191
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "run", "apps/api/src/index.ts"]
