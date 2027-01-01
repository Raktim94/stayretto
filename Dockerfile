FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
COPY packs ./packs
ENV NODE_ENV=production PORT=1996 HOST=0.0.0.0 DB_PATH=/data/hotel.db BACKUP_DIR=/data/backups
RUN addgroup -S hotel && adduser -S hotel -G hotel && mkdir -p /data/backups && chown -R hotel:hotel /data
USER hotel
VOLUME /data
EXPOSE 1996
LABEL app.site=nodedr-hotel
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:1996/readyz >/dev/null || exit 1
CMD ["node", "src/server.js"]
