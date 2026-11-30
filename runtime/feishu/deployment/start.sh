#!/bin/sh
set -eu
umask 077
mkdir -p /data/chromium /data/feishu "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
if [ -L /data/chromium/SingletonLock ]; then
  case "$(readlink /data/chromium/SingletonLock)" in
    "$(hostname)"-*) ;;
    *) rm -f /data/chromium/SingletonLock /data/chromium/SingletonSocket /data/chromium/SingletonCookie ;;
  esac
fi
# 关停等待期限（秒）：与方案 8.4 的应用侧 drain 建议一致，超时强制终止并如实留下残余。
SHUTDOWN_GRACE_SECONDS=10
VOICE_PID=''
WATCHER_PID=''
BROWSER_PID=''
XVFB_PID=''
children_alive() {
  for pid in ${WATCHER_PID:+"$WATCHER_PID"} ${VOICE_PID:+"$VOICE_PID"} ${BROWSER_PID:+"$BROWSER_PID"} ${XVFB_PID:+"$XVFB_PID"}; do
    kill -0 "$pid" 2>/dev/null && return 0
  done
  return 1
}
cleanup() {
  kill ${WATCHER_PID:+"$WATCHER_PID"} ${VOICE_PID:+"$VOICE_PID"} ${BROWSER_PID:+"$BROWSER_PID"} ${XVFB_PID:+"$XVFB_PID"} 2>/dev/null || true
  # 有界等待：轮询子进程退出，期限后强制 kill，不再只发信号即返回。
  deadline=$(($(date +%s) + SHUTDOWN_GRACE_SECONDS))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    children_alive || return 0
    sleep 1
  done
  kill -9 ${WATCHER_PID:+"$WATCHER_PID"} ${VOICE_PID:+"$VOICE_PID"} ${BROWSER_PID:+"$BROWSER_PID"} ${XVFB_PID:+"$XVFB_PID"} 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM
Xvfb :99 -screen 0 1440x1000x24 -nolisten tcp &
XVFB_PID=$!
pulseaudio --daemonize=yes --exit-idle-time=-1 --log-target=stderr
pactl load-module module-null-sink sink_name=MeetingAudio sink_properties=device.description=Nexus_Meeting_Receive rate=16000 channels=1
pactl load-module module-null-sink sink_name=NexusMic sink_properties=device.description=Nexus_Microphone rate=16000 channels=1
pactl load-module module-remap-source source_name=NexusMicrophone master=NexusMic.monitor source_properties=device.description=Nexus_Microphone
pactl set-default-sink MeetingAudio
pactl set-default-source NexusMicrophone
pactl set-source-mute NexusMicrophone 1
openbox >/tmp/openbox.log 2>&1 &
x11vnc -display :99 -forever -shared -nopw -listen 127.0.0.1 -rfbport 5900 >/tmp/vnc.log 2>&1 &
websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
# 日志直写容器 stdout/stderr，由 Docker json-file 驱动限界；不再落入 /data 下的无界文件。
node apps/feishu/main.mjs &
VOICE_PID=$!
tries=0
while [ ! -f /data/feishu/autojoin-extension/config.js ]; do
  kill -0 "$VOICE_PID"
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || exit 1
  sleep 1
done
chromium --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir=/data/chromium \
  --no-first-run --no-default-browser-check --disable-dev-shm-usage --disable-session-crashed-bubble \
  --load-extension=/data/feishu/camera-extension,/data/feishu/autojoin-extension \
  --window-size=1440,1000 --start-maximized 'https://vc.feishu.cn/' &
BROWSER_PID=$!
NEXUS_CONTAINER_STARTED_AT=$(date +%s)
export NEXUS_CONTAINER_STARTED_AT
node apps/feishu/watcher.mjs &
WATCHER_PID=$!
while kill -0 "$BROWSER_PID" 2>/dev/null; do
  kill -0 "$VOICE_PID"
  kill -0 "$WATCHER_PID"
  sleep 2
done
wait "$BROWSER_PID"
