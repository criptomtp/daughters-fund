# «Daughters Fund» на Hetzner (з 02.12.2026 замість Vercel). Статика + маленький сервер.
# Збирається з кореня репо: docker build -f deploy/hetzner/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npx --yes esbuild deploy/hetzner/server.ts --bundle --platform=node --format=esm --target=node24 \
      --outfile=server-dist/server.mjs --banner:js="import{createRequire}from'module';const require=createRequire(import.meta.url);"

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DIST_DIR=/app/dist TZ=UTC
COPY --from=build /src/dist ./dist
COPY --from=build /src/server-dist/server.mjs ./server.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server.mjs"]
