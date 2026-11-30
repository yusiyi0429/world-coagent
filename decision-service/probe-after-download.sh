#!/bin/bash
set -euo pipefail
work=/srv/nexus/apps/nexus-startlux-4b/20261016
weights=/srv/nexus/data/nexus-startlux-4b/StartLux-Decision-v1.1-4B-Instant-Q8_0.gguf
deadline=$((SECONDS+14400))
while ! test -f "$weights"; do
  if ((SECONDS>deadline)); then
    echo 'MODEL_DOWNLOAD_NOT_READY_WITHIN_FOUR_HOURS'
    exit 2
  fi
  sleep 30
done
test "$(sha256sum "$weights" | cut -d ' ' -f 1)" = 176523f7a73459b4bc6a23b708407ec97a63031d406d0f3e0a2caaa38208368a
if sudo docker inspect nexus-startlux-4b >/dev/null 2>&1; then
  echo 'EXISTING_DECISION_CONTAINER_FOUND_PROBE_SKIPPED'
  exit 3
fi
trap 'sudo docker rm -f nexus-startlux-cpu-probe-20261016 >/dev/null 2>&1 || true; sudo docker compose -f "$work/compose.yaml" stop decision >/dev/null 2>&1 || true' EXIT
sudo docker compose -f "$work/compose.yaml" up -d decision
for attempt in $(seq 1 120); do
  if sudo docker exec nexus-startlux-4b /usr/bin/python3 -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:18490/health",timeout=1).read()' >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
timeout 900 sudo docker run --rm --name nexus-startlux-cpu-probe-20261016 \
  --network nexus-feishu-client_default --cpus .25 --memory 256m \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -v "$work:/verification:ro" --entrypoint node \
  nexus-feishu-client:20261016-startlux4b /verification/probe-cpu.mjs \
  > "$work/cpu-smoke.jsonl" 2> "$work/cpu-smoke.stderr"
echo 'CPU_PROBE_COMPLETE_LIVE_DEMO_UNCHANGED'
