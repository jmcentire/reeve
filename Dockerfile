# Multi-stage build. Final image is small.

FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --only=production

FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# `npm run build` tails with ops/scripts/copy-build-assets.mjs (copies agent
# prompt .md files into dist/), so the build stage needs ops/ present.
COPY ops ./ops
RUN npm run build
# The built Zen-Garden stylesheet (plan 05) is a committed non-TS asset that
# tsc does not emit; copy it into dist so server.ts can serve /assets/design.css
# same-origin from the compiled image (assetRoot = ./dist/web/public in prod).
RUN mkdir -p dist/web/public/assets \
  && cp src/web/public/assets/design.css dist/web/public/assets/design.css

FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S reeve && adduser -S reeve -G reeve
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# First-party plugins are JSON-manifest packages bootstrapped at
# server start. Without this, server.ts crashes on
# bootstrapFirstPartyPlugins → ENOENT for /app/plugins.
COPY plugins ./plugins
# Factory identity reads /app/ops/factory/humans.json at runtime
# (src/factory/identity.ts, ../../ops/factory relative to dist/factory) — tsc
# doesn't carry it into dist, so ship it explicitly or the factory ENOENTs.
COPY ops/factory ./ops/factory
USER reeve
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:8080/health || exit 1
CMD ["node", "dist/web/server.js"]
