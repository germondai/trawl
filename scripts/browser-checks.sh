#!/usr/bin/env bash
set -euo pipefail
repo_root=$(cd -- "$(dirname -- "$0")/.." && pwd)
cd "$repo_root"
image=${1:?image required}

docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m --memory=512m --memory-swap=512m --cpus=2 --pids-limit=128 --ulimit nofile=1024:1024 --ulimit fsize=16777216:16777216 --cap-drop ALL --security-opt no-new-privileges -v "$PWD/packages/tiers/tests:/app/packages/tiers/tests:ro" --entrypoint /usr/bin/timeout "$image" 45s /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp CAMOUFOX_INSTALL_DIR=/opt/camoufox bun test packages/tiers/tests/nativePow.test.ts packages/tiers/tests/nativePow.integration.test.ts

docker run --rm --network none --read-only --tmpfs /tmp:rw,size=64m --memory=512m --cpus=2 --pids-limit=128 -v "$PWD/packages/tiers/tests:/app/packages/tiers/tests:ro" --entrypoint bun "$image" test packages/tiers/tests/waf.test.ts

for transport in bun wreq; do
  tests=(apps/api/src/mcpEgress.integration.test.ts)
  if [[ "$transport" == bun ]]; then
    tests+=(packages/tiers/tests/funcaptchaLifecycle.integration.test.ts)
  fi
  docker run --rm --network none --read-only --tmpfs /tmp:rw,size=256m \
    --memory=2g --memory-swap=2g --shm-size=256m --cpus=2 --pids-limit=512 \
    --ulimit nofile=1024:1024 --ulimit fsize=16777216:16777216 \
    --cap-drop ALL --security-opt no-new-privileges \
    -v "$PWD/packages/browser/tests/helpers/publicEgressBrowser.ts:/app/packages/browser/tests/helpers/publicEgressBrowser.ts:ro" \
    -v "$PWD/apps/api/src/mcpEgress.integration.test.ts:/app/apps/api/src/mcpEgress.integration.test.ts:ro" \
    -v "$PWD/packages/tiers/tests/funcaptchaLifecycle.integration.test.ts:/app/packages/tiers/tests/funcaptchaLifecycle.integration.test.ts:ro" \
    --entrypoint /usr/bin/timeout "$image" 100s \
    /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp \
    CAMOUFOX_INSTALL_DIR=/opt/camoufox CAMOUFOX_EXECUTABLE_PATH=/opt/camoufox/camoufox \
    CAMOUFOX_GEOIP_AUTO_UPDATE=0 CAMOUFOX_FPGEN_DATA=/opt/trawl-fpgen \
    METRICS_DB_PATH=:memory: \
    TRAWL_CAMOUFOX_CACHE_SEED_DIR=/opt/trawl-browser-cache \
    TRAWL_MCP_EGRESS_TESTS=1 TRAWL_FUNCAPTCHA_LIFECYCLE_TESTS=1 TIER1_TRANSPORT="$transport" \
    bun test "${tests[@]}"
done

TIER1_TRANSPORT=bun bash scripts/browser-smoke.sh "$image"
TRAWL_POOL_RESOURCE_TESTS=0 TIER1_TRANSPORT=wreq bash scripts/browser-smoke.sh "$image"
