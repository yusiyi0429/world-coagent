#!/bin/sh
set -eu
umask 077
mkdir -p /data/chromium "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
# A recreated container has a new hostname; the previous instance is already stopped.
# Remove only Chromium's transient single-instance links, never its account data.
if [ -L /data/chromium/SingletonLock ]; then
  case "$(readlink /data/chromium/SingletonLock)" in
    "$(hostname)"-*) ;;
    *) rm -f /data/chromium/SingletonLock /data/chromium/SingletonSocket /data/chromium/SingletonCookie ;;
  esac
fi
Xvfb :99 -screen 0 1440x1000x24 -nolisten tcp &
XVFB_PID=$!
VOICE_PID=''
BROWSER_PID=''
cleanup(){ kill "$XVFB_PID" ${VOICE_PID:+"$VOICE_PID"} ${BROWSER_PID:+"$BROWSER_PID"} 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 0' INT TERM
pulseaudio --daemonize=yes --exit-idle-time=-1 --log-target=stderr
# Meeting receive and Agent send have separate loopback buses. Neither uses the host sound card.
pactl load-module module-null-sink sink_name=MeetingAudio sink_properties=device.description=Nexus_Meeting_Receive rate=16000 channels=1
pactl load-module module-null-sink sink_name=NexusMic sink_properties=device.description=Nexus_Microphone rate=16000 channels=1
pactl load-module module-remap-source source_name=NexusMicrophone master=NexusMic.monitor source_properties=device.description=Nexus_Microphone
pactl set-default-sink MeetingAudio
pactl set-default-source NexusMicrophone
pactl set-source-mute NexusMicrophone 1
openbox >/tmp/openbox.log 2>&1 &
x11vnc -display :99 -forever -shared -nopw -listen 127.0.0.1 -rfbport 5900 >/tmp/vnc.log 2>&1 &
websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
node /opt/nexus/runtime/feishu-client/prepare-camera.mjs
if [ -f /data/providers.json ]; then
  node /opt/nexus/runtime/feishu-client/main.mjs >>/data/voice.log 2>&1 &
  VOICE_PID=$!
  printf '%s\n' "$VOICE_PID" > /data/voice.pid
fi
chromium --user-data-dir=/data/chromium --no-first-run --no-default-browser-check \
    --disable-dev-shm-usage --disable-session-crashed-bubble \
    --load-extension=/data/camera-extension \
    --window-size=1440,1000 --start-maximized 'https://vc.feishu.cn/' &
BROWSER_PID=$!
while kill -0 "$BROWSER_PID" 2>/dev/null; do
  if [ -n "$VOICE_PID" ] && ! kill -0 "$VOICE_PID" 2>/dev/null; then exit 1; fi
  sleep 2
done
wait "$BROWSER_PID"
