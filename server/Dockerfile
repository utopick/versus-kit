# versus-kit server. node:sqlite works without flags from Node 22.13; 24 is the current long-term release.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force && mkdir /data && chown node:node /data
COPY server.js db.js schema.js words.js ./
COPY games ./games
ENV NODE_ENV=production PORT=8787 DB_FILE=/data/versus.db NODE_NO_WARNINGS=1
VOLUME /data
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
CMD ["node", "server.js"]
