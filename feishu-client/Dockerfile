ARG BASE_IMAGE=meeting-coagent-demo:20261015-2970c8dc85
FROM ${BASE_IMAGE}
USER root
RUN printf 'nameserver 223.5.5.5\nnameserver 1.1.1.1\n' > /etc/resolv.conf \
    && sed -i 's|http://deb.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|;s|http://deb.debian.org/debian|http://mirrors.aliyun.com/debian|' /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=1 -o Acquire::http::Timeout=20 update \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=1 -o Acquire::http::Timeout=20 install -y --no-install-recommends \
    chromium chromium-sandbox xvfb x11vnc novnc websockify openbox \
    pulseaudio pulseaudio-utils fonts-wqy-microhei python3 tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY server /opt/nexus/runtime/server
COPY feishu-client /opt/nexus/runtime/feishu-client
COPY feishu-client/start.sh /opt/nexus/start.sh
RUN chmod 755 /opt/nexus/start.sh && ln -s /app/node_modules /opt/nexus/runtime/node_modules
USER node
ENV DISPLAY=:99 HOME=/data XDG_RUNTIME_DIR=/tmp/nexus-runtime
EXPOSE 6080
HEALTHCHECK --interval=20s --timeout=4s --start-period=20s CMD node -e "fetch('http://127.0.0.1:6080/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini","--","/opt/nexus/start.sh"]
