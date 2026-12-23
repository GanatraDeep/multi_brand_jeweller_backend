# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS base
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
# prisma generate only needs a syntactically valid URL; nothing connects at build time.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm build && pnpm prune --prod

FROM base AS runtime
ENV NODE_ENV=production PORT=3000
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
# Uploaded images (converted to WebP). Mount a volume here so they survive redeploys.
ENV UPLOAD_DIR=/app/uploads
# Backups made in the admin. Private: never served, unlike uploads. Mount a volume here too.
ENV BACKUP_DIR=/app/backups
RUN mkdir -p /app/uploads /app/backups && chown node:node /app/uploads /app/backups
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/main.js"]
