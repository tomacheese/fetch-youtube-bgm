FROM ghcr.io/pnpm/pnpm:12.26.0-alpine AS pnpm

FROM node:24 AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME/bin:$PATH"

COPY --from=pnpm /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY nuxt.config.ts .
COPY src src

RUN pnpm build

FROM node:24 AS runner

WORKDIR /app

COPY --from=builder /build/.output/ /app/

ENV TRACKS_FILE=/data/tracks.json
ENV WEBHOOK_TRACKS_FILE=/data/webhook-tracks.json
ENV TRACKS_DIR=/data/tracks/

ENV PORT=80
EXPOSE 80

CMD ["node", "server/index.mjs"]
