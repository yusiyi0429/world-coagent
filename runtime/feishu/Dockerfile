# 发布构建必须显式传入已批准的不可变镜像摘要；禁止默认回退到本机浮动 tag。
ARG NEXUS_BASE_IMAGE
FROM ${NEXUS_BASE_IMAGE}
USER root
WORKDIR /opt/nexus-demo
COPY package.json package-lock.json ./
COPY apps ./apps
COPY after-meeting ./after-meeting
COPY packages ./packages
COPY config ./config
COPY deployment ./deployment
COPY scripts/healthcheck.mjs scripts/storage.mjs ./scripts/
COPY db/migrations ./db/migrations
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && chown -R node:node /opt/nexus-demo
ARG SOURCE_REVISION=uncommitted
LABEL org.opencontainers.image.source="https://github.com/yusiyi0429/world-coagent" \
      org.opencontainers.image.revision="${SOURCE_REVISION}"
ENV NEXUS_BUILD_REVISION=${SOURCE_REVISION} NEXUS_DATA_DIR=/data NEXUS_TARGET_ID=demo-fastslow
USER node
# HEALTHCHECK 总 deadline 为 5s：scripts/healthcheck.mjs 内两个子检查并发执行，共享 4s 总预算。
HEALTHCHECK --interval=20s --timeout=5s --start-period=40s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "/opt/nexus-demo/deployment/start.sh"]
