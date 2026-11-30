FROM node:24-slim
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --workspaces=false && npm cache clean --force
COPY --chown=node:node server ./server
COPY --chown=node:node client ./client
COPY --chown=node:node feishu-client ./feishu-client
COPY --chown=node:node after-meeting ./after-meeting
USER node
ENV NODE_ENV=production MEETING_HOST=0.0.0.0 MEETING_PORT=4347 MEETING_DATA_DIR=/data
EXPOSE 4347
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:4347/api/access').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/main.mjs"]
