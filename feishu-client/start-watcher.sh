#!/bin/sh
# Cloud watcher: calendar / direct-message / invite-card auto-join, plus caption and roster relays.
# Runs only when Nexus's own Feishu CLI configuration is present on the data volume.
export HOME=/data/nexus-cli-home NEXUS_FEISHU_CONFIG_DIR=/data/nexus-feishu-config NEXUS_RELAY_LOCAL=1 NEXUS_RELAY_DIR=/opt/nexus/runtime/feishu-client LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1
[ -f "$NEXUS_FEISHU_CONFIG_DIR/config.json" ] || { echo "watcher: no Nexus Feishu config" >> /data/autojoin.log; exit 0; }
export NEXUS_CONTAINER_STARTED_AT=$(date +%s)
sleep 20
while true; do
  node /opt/nexus/runtime/tools/nexus-autojoin.mjs >> /data/autojoin.log 2>&1
  sleep 10
done
