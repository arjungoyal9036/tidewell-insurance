# Builds the SPA and serves it with nginx, proxying /api, /auth and /oidc to the gateway (same origin).
FROM node:24-alpine AS build
WORKDIR /app
COPY . .
RUN npm ci --ignore-scripts --workspace frontend --include-workspace-root=false && npm run build -w frontend

FROM nginx:1.29-alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/frontend/dist /usr/share/nginx/html
EXPOSE 8080
