FROM node:22-alpine

WORKDIR /srv/app

COPY server.js landing.html package.json ./

RUN addgroup -S app && adduser -S app -G app \
 && chown -R app:app /srv/app \
 && chmod 755 /srv/app

USER app

ENV NODE_ENV=production \
    WORK_DIR=/srv/app/.runtime

EXPOSE 3000

# Readiness, not liveness: /api/ready is 503 until the core is serving.
# The start period covers the first asset download on a slow platform.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/api/ready" >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
