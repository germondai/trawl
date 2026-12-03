#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "$0")/.." && pwd)
image=${1:-trawl-smoke}

# Separate processes keep each suite's browser and Bun memory independent.
suites=(
  apps/api/src/shutdown.integration.test.ts
  apps/api/src/browserSessions.integration.test.ts
  apps/api/src/proxySessions.integration.test.ts
  apps/api/src/httpReplay.integration.test.ts
  apps/api/src/turnstile.integration.test.ts
  apps/api/src/shumei.integration.test.ts
  apps/api/src/datadome.integration.test.ts
  apps/api/src/baxia.integration.test.ts
  apps/api/src/cloudflareFallback.integration.test.ts
  apps/api/src/terminalResponses.integration.test.ts
  apps/api/src/externalCaptcha.integration.test.ts
  packages/tiers/tests/hcaptcha.integration.test.ts
  packages/browser/tests/metaRefresh.integration.test.ts
  packages/browser/tests/rawText.integration.test.ts
  packages/browser/tests/readiness.integration.test.ts
)
if [[ "${TRAWL_POOL_RESOURCE_TESTS:-0}" == "1" ]]; then
  suites+=(apps/api/src/poolResources.integration.test.ts)
fi

for suite in "${suites[@]}"
do
  memory_limit=1g
  runtime_user=0:0
  if [[ "$suite" == packages/tiers/tests/hcaptcha.integration.test.ts ]]; then
    # This isolated suite never loads Tier 1; the transport rerun adds no coverage.
    if [[ "${TIER1_TRANSPORT:-bun}" == wreq ]]; then continue; fi
    docker run --rm --network none --read-only --tmpfs /tmp:rw,size=256m \
      --user=1000:1000 --memory=2g --memory-swap=2g --shm-size=256m --cpus=2 --pids-limit=512 \
      --ulimit nofile=1024:1024 --ulimit fsize=16777216:16777216 \
      --cap-drop ALL --security-opt no-new-privileges \
      -v "$repo_root/packages/browser/tests:/app/packages/browser/tests:ro" \
      -v "$repo_root/packages/tiers/tests/hcaptcha.integration.test.ts:/app/packages/tiers/tests/hcaptcha.integration.test.ts:ro" \
      --entrypoint /usr/bin/timeout "$image" 120s \
      /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp \
      CAMOUFOX_INSTALL_DIR=/opt/camoufox CAMOUFOX_EXECUTABLE_PATH=/opt/camoufox/camoufox \
      CAMOUFOX_GEOIP_AUTO_UPDATE=0 CAMOUFOX_FPGEN_DATA=/opt/trawl-fpgen \
      TRAWL_CAMOUFOX_CACHE_SEED_DIR=/opt/trawl-browser-cache TRAWL_HCAPTCHA_TESTS=1 \
      SESSION_CACHE_DRIVER=memory METRICS_DB_PATH=:memory: \
      bun test "$suite"
    continue
  fi
  # Persistent contexts need headroom; the runtime memory guard may retire them.
  if [[ "$suite" == apps/api/src/browserSessions.integration.test.ts || "$suite" == apps/api/src/shutdown.integration.test.ts || "$suite" == apps/api/src/terminalResponses.integration.test.ts ]]; then
    memory_limit=2g
  fi
  # Ad-blocked readiness runs need headroom; also catch root-owned browser caches.
  if [[ "$suite" == packages/browser/tests/readiness.integration.test.ts ]]; then
    memory_limit=2g
    runtime_user=1000:1000
  fi
  docker run --rm --user="$runtime_user" --memory="$memory_limit" --memory-swap="$memory_limit" --shm-size=256m \
    -e SESSION_CACHE_DRIVER=memory -e METRICS_DB_PATH=:memory: \
    -e TIER1_TRANSPORT="${TIER1_TRANSPORT:-bun}" \
    -e BROWSER_POOL_SIZE=1 -e BROWSER_HEADFUL_POOL_SIZE=0 \
    -e BROWSER_HARDWARE_CONCURRENCY=4 -e BROWSER_MAX_CONTENT_PROCESSES=2 \
    -e BROWSER_BLOCK_ADS=false \
    -e TRAWL_BROWSER_SESSION_TESTS=1 -e TRAWL_BROWSER_TESTS=1 \
    -e TRAWL_RAW_TEXT_TESTS=1 -e TRAWL_READINESS_TESTS=1 \
    -e TRAWL_PROXY_SESSION_TESTS=1 \
    -e TRAWL_HTTP_REPLAY_TESTS=1 \
    -e TRAWL_TURNSTILE_TESTS=1 \
    -e TRAWL_SHUMEI_TESTS=1 \
    -e TRAWL_DATADOME_TESTS=1 \
    -e TRAWL_BAXIA_TESTS=1 \
    -e TRAWL_CLOUDFLARE_FALLBACK_TESTS=1 \
    -e TRAWL_TERMINAL_RESPONSE_TESTS=1 \
    -e TRAWL_EXTERNAL_CAPTCHA_TESTS=1 \
    -e TRAWL_SHUTDOWN_TESTS=1 \
    -e TRAWL_POOL_RESOURCE_TESTS="${TRAWL_POOL_RESOURCE_TESTS:-0}" \
    -v "$repo_root/packages/browser/tests:/app/packages/browser/tests:ro" \
    -v "$repo_root/apps/api/src/browserSessions.integration.test.ts:/app/apps/api/src/browserSessions.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/shutdown.integration.test.ts:/app/apps/api/src/shutdown.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/proxySessions.integration.test.ts:/app/apps/api/src/proxySessions.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/httpReplay.integration.test.ts:/app/apps/api/src/httpReplay.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/turnstile.integration.test.ts:/app/apps/api/src/turnstile.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/shumei.integration.test.ts:/app/apps/api/src/shumei.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/datadome.integration.test.ts:/app/apps/api/src/datadome.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/baxia.integration.test.ts:/app/apps/api/src/baxia.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/cloudflareFallback.integration.test.ts:/app/apps/api/src/cloudflareFallback.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/terminalResponses.integration.test.ts:/app/apps/api/src/terminalResponses.integration.test.ts:ro" \
    -v "$repo_root/packages/tiers/tests/fixtures:/app/packages/tiers/tests/fixtures:ro" \
    -v "$repo_root/apps/api/src/externalCaptcha.integration.test.ts:/app/apps/api/src/externalCaptcha.integration.test.ts:ro" \
    -v "$repo_root/apps/api/src/poolResources.integration.test.ts:/app/apps/api/src/poolResources.integration.test.ts:ro" \
    --entrypoint bun "$image" test "$suite"
done
