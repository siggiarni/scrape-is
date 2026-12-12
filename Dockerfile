# syntax=docker/dockerfile:1.7
# One image, two roles: the API (default CMD) and the worker (override CMD).

# ---- build: compile TypeScript, then drop dev dependencies -------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
 && cp -r src/db/migrations dist/db/migrations \
 && npm prune --omit=dev

# ---- runtime: official Playwright image (Chromium + all system deps) --------
# Keep this tag in lockstep with the exact `playwright` version in package.json.
FROM mcr.microsoft.com/playwright:v1.66.0-noble AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CRAWLEE_STORAGE_DIR=/tmp/crawlee \
    CRAWLEE_LOG_LEVEL=WARNING
WORKDIR /app
COPY --from=build --chown=pwuser:pwuser /app/package.json ./
COPY --from=build --chown=pwuser:pwuser /app/node_modules ./node_modules
COPY --from=build --chown=pwuser:pwuser /app/dist ./dist
USER pwuser
EXPOSE 3000
# API:     node dist/api/index.js
# Worker:  node dist/worker/worker.js
# Migrate: node dist/db/migrate.js
CMD ["node", "dist/api/index.js"]
