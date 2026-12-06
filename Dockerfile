# syntax=docker/dockerfile:1

# ---- deps: all dependencies (dev included), with the native SQLite driver built -----------------
FROM node:24-bookworm-slim AS deps
WORKDIR /app
# Toolchain only in case better-sqlite3 has no prebuilt binary for this Node version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Optional extra CA for building behind a TLS-inspecting proxy or antivirus. Supplied as a build
# secret (never stored in an image layer); builds without it are unaffected. See README.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci

# ---- test: the whole suite on Linux (`npm run test:docker`) -------------------------------------
FROM deps AS test
COPY tsconfig.json tsconfig.test.json vitest.config.ts ./
COPY src ./src
COPY test ./test
RUN npm run build
CMD ["npx", "vitest", "run", "--coverage"]

# ---- build: compile, then drop dev dependencies -------------------------------------------------
FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ------------------------------------------------------------------------------------
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    DB_PATH=/data/scheduler.db \
    BIND_HOST=0.0.0.0 \
    PORT=8080
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# /data holds the database. A new named volume copies this ownership, so the non-root user can write.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "dist/main.js"]
