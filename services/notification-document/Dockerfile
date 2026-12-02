# syntax=docker/dockerfile:1.7
# notification-document service image. Build from the repo root:
#   docker build -f services/notification-document/Dockerfile -t insurance/notification-document:<sha> .
# Base image is pinned by version here; CI resolves and pins the digest (see .github/workflows/ci.yml).
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS build
ARG SERVICE=notification-document
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --ignore-scripts --workspace "services/${SERVICE}" --include-workspace-root=false

FROM ${NODE_IMAGE}
ARG SERVICE=notification-document
ARG PORT=3006
ENV NODE_ENV=production SERVICE_NAME=${SERVICE} PORT=${PORT}
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/libs/platform ./libs/platform
COPY --from=build --chown=node:node /app/contracts ./contracts
COPY --from=build --chown=node:node /app/services/${SERVICE} ./services/${SERVICE}
USER node
WORKDIR /app/services/${SERVICE}
EXPOSE ${PORT}
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- "http://127.0.0.1:${PORT}/health/live" || exit 1
CMD ["node", "src/server.ts"]
