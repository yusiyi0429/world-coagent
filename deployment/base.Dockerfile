# 会中基础镜像：Chromium、虚拟显示、PulseAudio、noVNC、lark-cli。
# 只依赖公共镜像。构建：docker build -f deployment/base.Dockerfile -t nexus-base:<tag> deployment
# 发布镜像（../Dockerfile）以这里产出镜像的 @sha256 摘要作为 NEXUS_BASE_IMAGE。
FROM node:24.18.0-bookworm-slim
# 国内主机可传 --build-arg APT_MIRROR=mirrors.aliyun.com；默认用 Debian 官方源。
ARG APT_MIRROR=
# 下载和安装分开：网络中断时只重试下载，已下好的包保留在本层的缓存里。
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s|deb.debian.org|$APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && PACKAGES="chromium chromium-sandbox xvfb x11vnc novnc websockify openbox \
       pulseaudio pulseaudio-utils fonts-wqy-microhei tini ca-certificates curl" \
    && apt-get -o Acquire::Retries=3 update \
    && for attempt in 1 2 3 4 5; do \
         apt-get -o Acquire::Retries=3 install -y --no-install-recommends --download-only $PACKAGES && break; \
         [ "$attempt" -lt 5 ] || exit 1; sleep 5; \
       done \
    && apt-get install -y --no-install-recommends $PACKAGES \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
RUN npm_config_cache=/tmp/npmc npm install -g @larksuite/cli@1.0.92 && rm -rf /tmp/npmc && command -v lark-cli
USER node
ENV DISPLAY=:99 HOME=/data XDG_RUNTIME_DIR=/tmp/nexus-runtime
