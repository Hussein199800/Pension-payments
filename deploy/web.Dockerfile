FROM node:22-bookworm-slim AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY design /app/design
COPY api/engine/calc.cjs /app/api/engine/calc.cjs
COPY api/src/legal.ts /app/api/src/legal.ts
COPY web ./
RUN npm run build
FROM caddy:2
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/web/dist /srv
