# syntax=docker/dockerfile:1
FROM node:20-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @postdrop/web
COPY apps/web apps/web
# NEXT_PUBLIC_* vars are inlined at build time — pass through for analytics.
ARG NEXT_PUBLIC_POSTHOG_KEY=
ARG NEXT_PUBLIC_POSTHOG_HOST=
ARG GA_MEASUREMENT_ID=
ENV NEXT_PUBLIC_POSTHOG_KEY=$NEXT_PUBLIC_POSTHOG_KEY \
    NEXT_PUBLIC_POSTHOG_HOST=$NEXT_PUBLIC_POSTHOG_HOST \
    GA_MEASUREMENT_ID=$GA_MEASUREMENT_ID
RUN pnpm --filter @postdrop/web build

# Hono API stage (slice 1): server + compiled deps, no Next runtime.
FROM node:20-alpine AS hono
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @postdrop/web --prod
COPY --from=build /app/apps/web/node_modules ./apps/web/node_modules
COPY apps/web/server ./apps/web/server
COPY apps/web/tsconfig.json ./apps/web/tsconfig.json
COPY tests/shims/server-only.ts ./tests/shims/server-only.ts
COPY apps/web/app ./apps/web/app
COPY apps/web/lib ./apps/web/lib
COPY apps/web/auth.ts apps/web/auth.config.ts ./apps/web/
ENV NODE_ENV=production
EXPOSE 3112
CMD ["apps/web/node_modules/.bin/tsx", "--tsconfig", "apps/web/tsconfig.json", "apps/web/server/main.ts"]

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
