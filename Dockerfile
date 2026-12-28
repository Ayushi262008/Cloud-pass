FROM node:24-alpine AS runtime

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_PATH=/app/data/cloudpass.sqlite

WORKDIR /app

# Create non-root user and writable data directory
RUN addgroup -S cloudpass && adduser -S cloudpass -G cloudpass \
    && mkdir -p /app/data && chown -R cloudpass:cloudpass /app

COPY --chown=cloudpass:cloudpass package.json ./
COPY --chown=cloudpass:cloudpass src ./src
COPY --chown=cloudpass:cloudpass public ./public

USER cloudpass

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
