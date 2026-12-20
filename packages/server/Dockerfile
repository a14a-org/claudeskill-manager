FROM node:24.24.0-alpine AS base

ENV BUN_INSTALL=/usr/local/bun
ENV PATH="${BUN_INSTALL}/bin:${PATH}"

RUN apk add --no-cache bash curl unzip \
  && curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4" \
  && ln -sf "${BUN_INSTALL}/bin/bun" /usr/local/bin/bun

# Build stage
FROM base AS builder

WORKDIR /app

# Copy package files
COPY package.json bun.lock ./
COPY packages/cli/package.json ./packages/cli/
COPY packages/core/package.json ./packages/core/
COPY packages/server/package.json ./packages/server/

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source
COPY packages/core ./packages/core
COPY packages/server ./packages/server
COPY tsconfig.json ./

# Build
RUN bun --filter @claudeskill/core build
RUN bun --filter @claudeskill/server build

# Production dependencies only
FROM base AS prod-deps

WORKDIR /app

COPY package.json bun.lock ./
COPY packages/cli/package.json ./packages/cli/
COPY packages/core/package.json ./packages/core/
COPY packages/server/package.json ./packages/server/

RUN bun install --frozen-lockfile --production

# Production stage: plain Node, without Bun and the build tools
FROM node:24.24.0-alpine

WORKDIR /app

COPY --from=prod-deps /app ./

# Copy built files
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/server/dist ./packages/server/dist

# After the COPY lines, so every change also picks up Alpine's security updates.
# The server starts with node, so npm, yarn and corepack are not needed.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

# Environment
ENV NODE_ENV=production
ENV PORT=3001
ENV ENABLE_TEAM_SHARING=true

EXPOSE 3001

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3001/health || exit 1

CMD ["node", "packages/server/dist/index.js"]
