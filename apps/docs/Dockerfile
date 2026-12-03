FROM node:26.14.0-alpine AS builder
COPY --from=oven/bun:1.4.5-alpine /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

RUN apk add --no-cache git

COPY package.json bun.lock ./
COPY patches/ ./patches/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY apps/docs/package.json ./apps/docs/
COPY packages/client/package.json ./packages/client/
COPY packages/config/package.json ./packages/config/
COPY packages/types/package.json ./packages/types/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/browser/package.json ./packages/browser/
COPY packages/tiers/package.json ./packages/tiers/
RUN bun install --frozen-lockfile --filter '@trawl/docs' --linker=hoisted

COPY apps/docs/ ./apps/docs/
WORKDIR /app/apps/docs
RUN bun run build

FROM nginx:1.31.10-alpine AS runner

COPY --from=builder /app/apps/docs/.vitepress/dist /usr/share/nginx/html
COPY apps/docs/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
