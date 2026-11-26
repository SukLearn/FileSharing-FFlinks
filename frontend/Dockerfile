# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# FFlinks frontend: static React build served by unprivileged nginx, which
# also proxies /api to the backend service on the internal Docker network.
# ---------------------------------------------------------------------------
FROM node:22.23.5-trixie-slim AS build
WORKDIR /app
RUN npm install -g npm@11.6.0 --no-audit --no-fund
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY nginx/real-ip.conf /etc/nginx/snippets/real-ip.conf
COPY --from=build /app/dist /usr/share/nginx/html
USER 101
EXPOSE 8080
