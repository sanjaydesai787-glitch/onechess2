FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN test -f src/main.tsx
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl jq unzip ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && sh ./scripts/install-stockfish.sh || echo "Stockfish install skipped (AI optional)"

ENV CI=false
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/bin ./bin
COPY --from=builder /app/*.js ./
COPY --from=builder /app/*.json ./

CMD ["node", "server.js"]
