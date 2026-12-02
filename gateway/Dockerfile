# syntax=docker/dockerfile:1.7
# gateway image. Build from the repo root:
#   docker build -f gateway/Dockerfile -t insurance/gateway:<sha> .
# Base image is pinned by version here; CI resolves and pins the digest (see .github/workflows/ci.yml).
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS build
ARG SERVICE=gateway
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --ignore-scripts --workspace gateway --include-workspace-root=false

FROM ${NODE_IMAGE}
ARG SERVICE=gateway
ARG PORT=8080
ENV NODE_ENV=production SERVICE_NAME=${SERVICE} PORT=${PORT}
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/libs/platform ./libs/platform
COPY --from=build --chown=node:node /app/${SERVICE} ./${SERVICE}
USER node
WORKDIR /app/${SERVICE}
EXPOSE ${PORT}
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- "http://127.0.0.1:${PORT}/health/live" || exit 1
CMD ["node", "src/server.ts"]
