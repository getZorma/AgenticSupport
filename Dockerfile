# syntax=docker/dockerfile:1
# Ein Image für alle AgentHelper-Dienste; der Dienst wird über das Kommando gewählt.
# Node 26 führt TypeScript nativ aus (Type-Stripping) – nur das Dashboard wird gebaut.

FROM node:26-bookworm-slim AS base
RUN npm install -g pnpm@12.30.1
WORKDIR /app

# Nur die package.json-Dateien – damit der Install-Layer im Cache bleibt, solange sich keine Abhängigkeiten ändern
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/channel-sdk/package.json packages/channel-sdk/
COPY apps/server/package.json apps/server/
COPY apps/worker/package.json apps/worker/
COPY apps/gateway/package.json apps/gateway/
COPY apps/adapter-teams/package.json apps/adapter-teams/
COPY apps/adapter-discord/package.json apps/adapter-discord/
COPY apps/adapter-telegram/package.json apps/adapter-telegram/
COPY apps/dashboard/package.json apps/dashboard/

# --- Dashboard (React) bauen ---------------------------------------------------
FROM base AS dashboard
RUN pnpm install --frozen-lockfile --filter @zorma/dashboard
COPY apps/dashboard apps/dashboard
RUN pnpm --filter @zorma/dashboard build

# --- Laufzeit-Abhängigkeiten ---------------------------------------------------------
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter "!@zorma/dashboard"

FROM node:26-bookworm-slim
# npm wird zur Laufzeit nicht gebraucht und bringt eigene Schwachstellen mit (tar)
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app /app
COPY packages packages
COPY apps/server apps/server
COPY apps/worker apps/worker
COPY apps/gateway apps/gateway
COPY apps/adapter-teams apps/adapter-teams
COPY apps/adapter-discord apps/adapter-discord
COPY apps/adapter-telegram apps/adapter-telegram
COPY --from=dashboard /app/apps/dashboard/dist apps/dashboard/dist
COPY deploy/teams-app deploy/teams-app
COPY tools tools
# Ganz am Ende, damit eine neue Version nur diesen Layer ungültig macht
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
USER node
ENTRYPOINT ["node"]
CMD ["apps/server/src/main.ts"]
