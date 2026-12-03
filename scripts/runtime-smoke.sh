#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}

# Test each immutable image as a non-root user on a read-only filesystem.
docker run --rm --interactive --network none --read-only --tmpfs /tmp:rw,size=256m \
  --user=1000:1000 --memory=2g --memory-swap=2g --shm-size=256m --cpus=2 --pids-limit=512 \
  --cap-drop ALL --security-opt no-new-privileges \
  -e SESSION_CACHE_DRIVER=memory -e METRICS_DB_PATH=:memory: \
  -e BROWSER_GEOIP_IP=8.8.8.8 -e BROWSER_POOL_SIZE=1 -e BROWSER_HEADFUL_POOL_SIZE=0 \
  --entrypoint /usr/bin/timeout "$image" 90s /bin/sh -es <<'SMOKE'
bun -e 'Bun.serve({hostname:"127.0.0.1",port:8188,fetch:()=>new Response("<html><body>Owned release fixture</body></html>",{headers:{"content-type":"text/html"}})})' &
fixture_pid=$!
bun run apps/api/src/index.ts > /tmp/api.log 2>&1 &
api_pid=$!
trap 'kill "$api_pid" "$fixture_pid" 2>/dev/null || true' EXIT
ready=0
for attempt in $(seq 1 50); do
  if curl -sf --max-time 2 http://127.0.0.1:8191/health > /tmp/health.json; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" != 1 ]; then cat /tmp/api.log; exit 1; fi
curl -sf --max-time 5 http://127.0.0.1:8191/ > /tmp/root.json
curl -sf --max-time 15 -H 'content-type: application/json' \
  -d '{"cmd":"request.get","url":"http://127.0.0.1:8188/","maxTimeout":10000}' \
  http://127.0.0.1:8191/v1 > /tmp/v1.json
bun -e 'const health=await Bun.file("/tmp/health.json").json(); const root=await Bun.file("/tmp/root.json").json(); const v1=await Bun.file("/tmp/v1.json").json(); const version=(await Bun.file("package.json").json()).version; if(health.status!=="ok"||root.version!==version||v1.status!=="ok"||v1.solution.status!==200||!v1.solution.response.includes("Owned release fixture"))throw Error("Runtime smoke failed"); console.log(JSON.stringify({version,health:health.status,v1:v1.status}));'
TIER1_TRANSPORT=wreq bun -e 'import {verifyTier1Transport} from "./packages/tiers/src/utils/tier1Transport"; await verifyTier1Transport()'
SMOKE
