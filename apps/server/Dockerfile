# API + worker image (same image, different command). Build from the repo root:
#   docker build -f apps/server/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @bulkconnect/server --include-workspace-root=false
COPY apps/server apps/server
RUN npm run build --workspace @bulkconnect/server

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @bulkconnect/server --include-workspace-root=false --omit=dev && npm cache clean --force
COPY --from=build /app/apps/server/dist apps/server/dist
COPY apps/server/migrations apps/server/migrations
WORKDIR /app/apps/server
USER node
EXPOSE 4000
CMD ["node", "dist/api.js"]
