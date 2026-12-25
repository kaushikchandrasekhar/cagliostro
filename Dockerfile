# Cagliostro — multi-stage build. Runtime needs only Node 22 + the built
# client/server and fetched assets (Maia models, Stockfish, ORT wasm).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN node scripts/fetch-assets.mjs && npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_PATH=/data/cagliostro.db
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist-client ./dist-client
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/package.json ./package.json
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
CMD ["node", "dist-server/server/index.js"]
