# The BOLT test server, for test builds of the app (README: "Test server and test builds").
# It runs in development mode: a fake network (its eSIM codes don't work on a phone) and no real payments.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
# The database lives on the persistent disk mounted at /data.
ENV HOST=0.0.0.0 PORT=10000 DATABASE_PATH=/data/bolt.db
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /data
EXPOSE 10000
# Render gives the service's own https address as RENDER_EXTERNAL_URL: that's where callbacks and parent links point.
CMD ["sh", "-c", "PUBLIC_BASE_URL=\"${PUBLIC_BASE_URL:-$RENDER_EXTERNAL_URL}\" exec node --disable-warning=ExperimentalWarning dist/server.js"]
